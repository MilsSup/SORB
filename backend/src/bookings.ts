import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ApiApp } from './auth.js';
import { Prisma } from './generated/prisma/client.js';
import {
  apiErrors, bookingState, bookingStatusSchema, isOrgManager, jsonContent, requireMember, stateFields,
  type Member, type Tx,
} from './lib/org-access.js';
import { isWithinSchedule, resolveSchedule } from './lib/schedule.js';
import { findResourceApproverIds, notifyUsers } from './notifications.js';
import { membershipTransaction } from './organizations/transaction.js';

const scope = { tags: ['Bookings'], security: [{ bearerAuth: [] }] };
const path = '/organizations/{organizationId}/bookings';
const params = z.object({ organizationId: z.uuid().transform(value => value.toLowerCase()) });
const bookingParams = params.extend({ id: z.coerce.number().pipe(z.number().int().positive().max(2_147_483_647)) });
const decisionParams = bookingParams.extend({ resourceId: z.coerce.number().pipe(z.number().int().positive().max(2_147_483_647)) });
const instant = z.iso.datetime({ offset: true });
const integerId = z.number().int().positive().max(2_147_483_647);
const approvalStatusEnum = z.enum(['pending', 'approved', 'rejected']);
const personSchema = z.object({ id: z.uuid(), name: z.string() });

const bookingResourceSchema = z.object({
  id: integerId,
  name: z.string(),
  approvalStatus: approvalStatusEnum,
  isAutomatic: z.boolean(),
  decidedBy: personSchema.nullable(),
  decidedAt: instant.nullable(),
  decisionComment: z.string().nullable(),
});

const decisionLogSchema = z.object({
  id: integerId,
  bookingId: integerId,
  bookingName: z.string(),
  version: z.number().int(),
  resourceId: integerId,
  resourceName: z.string(),
  timeStart: instant,
  timeEnd: instant,
  decision: approvalStatusEnum,
  isAutomatic: z.boolean(),
  actor: personSchema.nullable(),
  comment: z.string().nullable(),
  createdAt: instant,
});

const bookingSchema = z.object({
  id: integerId,
  name: z.string(),
  description: z.string().nullable(),
  startAt: instant,
  endAt: instant,
  status: bookingStatusSchema,
  version: z.number().int(),
  targetBookingId: integerId.nullable(),
  activeEditId: integerId.nullable(),
  approvalDeadlineAt: instant.nullable(),
  revisionDeadlineAt: instant.nullable(),
  author: personSchema,
  assignedUserId: z.uuid(),
  resourceIds: z.array(integerId),
  resources: z.array(bookingResourceSchema),
  canCancel: z.boolean(),
  canEdit: z.boolean(),
  cancellationReason: z.string().nullable(),
  cancelledAt: instant.nullable(),
  cancelledById: z.uuid().nullable(),
});

const bookingDetailsSchema = bookingSchema.extend({
  decisions: z.array(decisionLogSchema),
});

const resourceIdsSchema = z.array(integerId).min(1).max(256).refine(
  ids => new Set(ids).size === ids.length,
  'Ресурс указан дважды',
);

const creation = z.strictObject({
  name: z.string().trim().min(1).max(255),
  description: z.string().trim().max(4000).optional(),
  startAt: instant,
  endAt: instant,
  requestId: z.uuid(),
  resourceIds: resourceIdsSchema,
}).refine(input => Date.parse(input.startAt) < Date.parse(input.endAt), 'Окончание должно быть позже начала');

const editInput = z.strictObject({
  name: z.string().trim().min(1).max(255).optional(),
  description: z.string().trim().max(4000).nullable().optional(),
  startAt: instant.optional(),
  endAt: instant.optional(),
  resourceIds: resourceIdsSchema.optional(),
}).refine(value => Object.keys(value).length > 0, 'Укажите изменения для заявки');

const decisionInput = z.strictObject({
  decision: z.enum(['APPROVED', 'REJECTED']),
  comment: z.string().trim().max(1000).optional(),
});

const dates = z.object({ from: instant.optional(), to: instant.optional() }).refine(
  ({ from, to }) => !from || !to || Date.parse(from) < Date.parse(to), 'Окончание должно быть позже начала',
);

const bookingFields = {
  ...stateFields,
  id: true,
  name: true,
  description: true,
  organizationId: true,
  assignedUserId: true,
  cancelledById: true,
  cancellationReason: true,
  version: true,
  users: { select: { id: true, name: true } },
  pendingEdits: {
    where: { cancelledAt: null, membershipCancelledAt: null, appliedAt: null },
    take: 1,
    select: { id: true },
  },
  booking_resource: {
    orderBy: { resource_id: 'asc' },
    select: {
      approvalStatus: true,
      isAutomatic: true,
      decidedAt: true,
      decisionComment: true,
      decidedBy: { select: { id: true, name: true } },
      resource: { select: { id: true, name: true, organizationId: true, requiresApproval: true } },
    },
  },
} satisfies Prisma.bookingSelect;

type Row = {
  id: number;
  name: string;
  description: string | null;
  organizationId: string | null;
  assignedUserId: string | null;
  cancelledById: string | null;
  cancellationReason: string | null;
  time_start: Date;
  time_end: Date;
  created_at: Date;
  cancelledAt: Date | null;
  membershipCancelledAt: Date | null;
  needsRevision?: boolean;
  approvalDeadlineAt?: Date | null;
  revisionDeadlineAt?: Date | null;
  appliedAt?: Date | null;
  targetBookingId?: number | null;
  version?: number;
  booking_approve: { is_aprove: boolean | null }[];
  users: { id: string; name: string };
  pendingEdits?: { id: number }[];
  booking_resource: {
    approvalStatus?: 'pending' | 'approved' | 'rejected';
    isAutomatic?: boolean;
    decidedAt?: Date | null;
    decisionComment?: string | null;
    decidedBy?: { id: string; name: string } | null;
    resource: { id: number; name: string; organizationId: string | null; requiresApproval?: boolean };
  }[];
};

type Input = z.infer<typeof creation>;
type LockedResource = { id: number; name: string; requiresApproval: boolean; useOrganizationSchedule?: boolean };

function mayModify(row: Pick<Row, 'users' | 'assignedUserId'>, member: Member) {
  return isOrgManager(member) || row.users.id === member.userId || row.assignedUserId === member.userId;
}

function present(row: Row, member: Member, now: Date): z.infer<typeof bookingSchema> {
  const state = bookingState(row, now);
  const defaultApproval = state.status === 'confirmed' || state.status === 'completed' ? 'approved' : 'pending';
  const resources = row.booking_resource
    .filter(link => link.resource.organizationId === row.organizationId)
    .map(link => ({
      id: link.resource.id,
      name: link.resource.name,
      approvalStatus: link.approvalStatus ?? defaultApproval,
      isAutomatic: link.isAutomatic ?? false,
      decidedBy: link.decidedBy ?? null,
      decidedAt: link.decidedAt?.toISOString() ?? null,
      decisionComment: link.decisionComment ?? null,
    }));

  let reason = row.cancellationReason;
  if (row.membershipCancelledAt && !row.cancelledAt) reason = 'Участник исключён из организации';
  else if (state.cancelledAt && !row.cancelledAt) {
    reason = row.needsRevision ? 'Истёк срок исправления' : 'Истёк срок согласования';
  }
  const activeEditId = row.pendingEdits?.[0]?.id ?? null;
  const editableState = state.status === 'pending' || state.status === 'revision' || state.status === 'confirmed';

  return {
    id: row.id,
    name: row.name,
    description: row.description,
    startAt: row.time_start.toISOString(),
    endAt: row.time_end.toISOString(),
    status: state.status,
    version: row.version ?? 1,
    targetBookingId: row.targetBookingId ?? null,
    activeEditId,
    approvalDeadlineAt: row.approvalDeadlineAt?.toISOString() ?? null,
    revisionDeadlineAt: row.revisionDeadlineAt?.toISOString() ?? null,
    author: row.users,
    assignedUserId: row.assignedUserId ?? row.users.id,
    resources,
    resourceIds: resources.map(resource => resource.id),
    canCancel: (state.status === 'pending' || state.status === 'revision' || state.status === 'confirmed') && mayModify(row, member),
    canEdit: editableState && !activeEditId && mayModify(row, member),
    cancelledAt: state.cancelledAt?.toISOString() ?? null,
    cancelledById: row.cancelledById,
    cancellationReason: reason,
  };
}

function replay(row: Row, organizationId: string, member: Member, input: Input) {
  const originalIds = row.booking_resource.map(link => link.resource.id);
  const requestedIds = [...input.resourceIds].sort((left, right) => left - right);
  if (row.organizationId !== organizationId || row.users.id !== member.userId || row.name !== input.name
    || row.description !== (input.description || null) || row.time_start.getTime() !== Date.parse(input.startAt)
    || row.time_end.getTime() !== Date.parse(input.endAt) || originalIds.length !== requestedIds.length
    || originalIds.some((id, index) => id !== requestedIds[index])) {
    throw new HTTPException(409, { message: 'Этот идентификатор запроса уже использован' });
  }
  return present(row, member, new Date());
}

async function lockResources(tx: Tx, organizationId: string, resourceIds: number[]): Promise<LockedResource[]> {
  const uniqueIds = [...new Set(resourceIds)].sort((a, b) => a - b);
  const resources = await tx.$queryRaw<LockedResource[]>`
    SELECT id, name, "requiresApproval", "useOrganizationSchedule" FROM resource
    WHERE "organizationId" = ${organizationId}::uuid AND id IN (${Prisma.join(uniqueIds)})
    ORDER BY id FOR UPDATE`;
  if (resources.length !== uniqueIds.length) {
    throw new HTTPException(404, { message: 'Один или несколько ресурсов недоступны' });
  }
  return resources;
}

async function checkAvailability(
  tx: Tx,
  organizationId: string,
  resources: LockedResource[],
  start: Date,
  end: Date,
  now: Date,
  ignoreBookingIds: number[] = [],
) {
  const resourceIds = resources.map(r => r.id);
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: {
      timezone: true,
      hasCustomSchedule: true,
      approvalDeadlineHours: true,
      revisionDeadlineHours: true,
      schedules: { where: { resourceId: null }, select: { dayOfWeek: true, startMinute: true, endMinute: true } },
    },
  });

  if (org) {
    const orgSchedule = resolveSchedule(org.hasCustomSchedule, org.schedules);
    const customIds = resources.filter(r => r.useOrganizationSchedule === false).map(r => r.id);
    const customIntervals = customIds.length
      ? await tx.scheduleInterval.findMany({
          where: { organizationId, resourceId: { in: customIds } },
          select: { resourceId: true, dayOfWeek: true, startMinute: true, endMinute: true },
        })
      : [];
    const outsideSchedule = resources.filter(resource => {
      const schedule = resource.useOrganizationSchedule === false
        ? customIntervals.filter(slot => slot.resourceId === resource.id)
        : orgSchedule;
      return !isWithinSchedule(start, end, org.timezone, schedule);
    });
    if (outsideSchedule.length) {
      throw new HTTPException(409, {
        message: 'Время выходит за рабочий график ресурсов: ' + outsideSchedule.map(r => r.name).join(', '),
      });
    }
  }

  const exceptionOverlaps = await tx.resourceException.findMany({
    where: { organizationId, resourceId: { in: resourceIds }, startAt: { lt: end }, endAt: { gt: start } },
    select: { resourceId: true },
  });
  if (exceptionOverlaps.length) {
    const blocked = new Set(exceptionOverlaps.map(item => item.resourceId));
    const names = resources.filter(resource => blocked.has(resource.id)).map(resource => resource.name);
    throw new HTTPException(409, { message: 'Ресурс недоступен в выбранное время: ' + names.join(', ') });
  }

  const overlaps = await tx.booking.findMany({
    where: {
      cancelledAt: null,
      membershipCancelledAt: null,
      appliedAt: null,
      ...(ignoreBookingIds.length ? { id: { notIn: ignoreBookingIds } } : {}),
      time_start: { lt: end },
      time_end: { gt: start },
      booking_resource: { some: { resource_id: { in: resourceIds }, approvalStatus: { not: 'rejected' } } },
    },
    select: {
      ...stateFields,
      booking_resource: {
        where: { resource_id: { in: resourceIds }, approvalStatus: { not: 'rejected' } },
        select: { resource_id: true },
      },
    },
  });
  for (const overlap of overlaps) {
    const { status } = bookingState(overlap, now);
    if (status === 'confirmed' || status === 'pending' || status === 'revision') {
      const blocked = new Set(overlap.booking_resource.map(link => link.resource_id));
      const names = resources.filter(resource => blocked.has(resource.id)).map(resource => resource.name);
      throw new HTTPException(409, { message: 'Ресурс занят в выбранное время: ' + names.join(', ') });
    }
  }

  return {
    approvalWindowMs: (org?.approvalDeadlineHours ?? 24) * 3_600_000,
    revisionWindowMs: (org?.revisionDeadlineHours ?? 24) * 3_600_000,
  };
}

async function applyDraftToTarget(tx: Tx, draftId: number, targetId: number, now: Date) {
  const [draft, target] = await Promise.all([
    tx.booking.findUniqueOrThrow({ where: { id: draftId }, select: bookingFields }),
    tx.booking.findUniqueOrThrow({
      where: { id: targetId },
      select: { version: true, time_end: true, cancelledAt: true, membershipCancelledAt: true, appliedAt: true },
    }),
  ]);
  if (target.cancelledAt || target.membershipCancelledAt || target.appliedAt || target.time_end <= now) {
    throw new HTTPException(409, { message: 'Исходное бронирование уже отменено или завершено' });
  }
  const nextVersion = (target.version ?? 1) + 1;
  await tx.booking_resource.deleteMany({ where: { booking_id: targetId } });
  await tx.booking_resource.createMany({
    data: draft.booking_resource.map(link => ({
      booking_id: targetId,
      resource_id: link.resource.id,
      approvalStatus: 'approved',
      isAutomatic: link.isAutomatic ?? false,
      decidedById: link.decidedBy?.id ?? null,
      decidedAt: link.decidedAt ?? now,
      decisionComment: link.decisionComment ?? null,
    })),
  });
  await tx.bookingDecision.createMany({
    data: draft.booking_resource.map(link => ({
      bookingId: targetId,
      version: nextVersion,
      resourceId: link.resource.id,
      timeStart: draft.time_start,
      timeEnd: draft.time_end,
      decision: 'approved',
      isAutomatic: link.isAutomatic ?? false,
      actorId: link.decidedBy?.id ?? null,
      comment: link.decisionComment ?? null,
    })),
  });
  await tx.booking.update({
    where: { id: draftId },
    data: { appliedAt: now },
  });
  const updatedTarget = await tx.booking.update({
    where: { id: targetId },
    data: {
      name: draft.name,
      description: draft.description,
      time_start: draft.time_start,
      time_end: draft.time_end,
      version: nextVersion,
      needsRevision: false,
      approvalDeadlineAt: null,
      revisionDeadlineAt: null,
      booking_approve: { create: { is_aprove: true } },
    },
    select: bookingFields,
  });
  return updatedTarget;
}

async function notifyPendingResources(
  tx: Tx,
  organizationId: string,
  bookingId: number,
  bookingName: string,
  pendingResourceIds: number[],
  actorUserId: string,
) {
  if (!pendingResourceIds.length) return;
  const approvers = await findResourceApproverIds(tx, organizationId, pendingResourceIds);
  const recipients = approvers.filter(id => id !== actorUserId);
  if (!recipients.length) return;
  await notifyUsers(tx, {
    organizationId,
    userIds: recipients,
    type: 'booking_approval_needed',
    title: `Требуется согласование: «${bookingName}»`,
    body: 'Новая или обновлённая заявка ожидает решения по закреплённому ресурсу.',
    bookingId,
  });
}

async function createBooking(organizationId: string, userId: string, input: Input) {
  const where = { requestId: input.requestId };
  try {
    return await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const existing = await tx.booking.findUnique({ where, select: bookingFields });
      if (existing) return replay(existing, organizationId, member, input);

      const resources = await lockResources(tx, organizationId, input.resourceIds);
      const now = new Date();
      const start = new Date(input.startAt);
      const end = new Date(input.endAt);
      if (start <= now) throw new HTTPException(400, { message: 'Начало бронирования должно быть в будущем' });

      const { approvalWindowMs } = await checkAvailability(tx, organizationId, resources, start, end, now);
      const manual = resources.some(resource => resource.requiresApproval);
      const approvalDeadlineAt = manual ? new Date(Math.min(start.getTime(), now.getTime() + approvalWindowMs)) : null;

      const row = await tx.booking.create({
        data: {
          organizationId,
          assignedUserId: userId,
          user_id: member.user.legacyId,
          requestId: input.requestId,
          name: input.name,
          description: input.description || null,
          time_start: start,
          time_end: end,
          approvalDeadlineAt,
          booking_resource: {
            create: resources.map(resource => ({
              resource_id: resource.id,
              approvalStatus: resource.requiresApproval ? 'pending' : 'approved',
              isAutomatic: !resource.requiresApproval,
              decidedAt: resource.requiresApproval ? null : now,
            })),
          },
          booking_approve: { create: { is_aprove: manual ? null : true } },
        },
        select: bookingFields,
      });

      const autoResources = resources.filter(r => !r.requiresApproval);
      if (autoResources.length) {
        await tx.bookingDecision.createMany({
          data: autoResources.map(resource => ({
            bookingId: row.id,
            version: 1,
            resourceId: resource.id,
            timeStart: start,
            timeEnd: end,
            decision: 'approved',
            isAutomatic: true,
          })),
        });
      }

      const pendingIds = resources.filter(r => r.requiresApproval).map(r => r.id);
      if (pendingIds.length) {
        await notifyPendingResources(tx, organizationId, row.id, row.name, pendingIds, userId);
      }

      return present(row, member, now);
    });
  } catch (error) {
    // An identical request can commit while the transaction is acquiring its locks.
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    return membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const row = await tx.booking.findUnique({ where, select: bookingFields });
      if (!row) throw error;
      return replay(row, organizationId, member, input);
    });
  }
}

export function registerBookings(app: ApiApp) {
  app.openapi(createRoute({
    ...scope, method: 'get', path, summary: 'Бронирования организации с фильтром по интервалу',
    request: { params, query: dates },
    responses: { ...apiErrors, 200: { description: 'Бронирования', content: jsonContent(z.array(bookingSchema)) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const { from, to } = c.req.valid('query');
    const bookings = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      const rows = await tx.booking.findMany({
        where: {
          organizationId,
          appliedAt: null,
          time_start: to ? { lt: new Date(to) } : undefined,
          time_end: from ? { gt: new Date(from) } : undefined,
        },
        orderBy: [{ time_start: 'asc' }, { id: 'asc' }],
        select: bookingFields,
      });
      const now = new Date();
      return rows.map(row => present(row, member, now));
    });
    return c.json(bookings, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: `${path}/{id}`, summary: 'Подробности бронирования и история решений',
    request: { params: bookingParams },
    responses: { ...apiErrors, 200: { description: 'Бронирование', content: jsonContent(bookingDetailsSchema) } },
  }), async c => {
    const { organizationId, id } = c.req.valid('param');
    const details = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      const row = await tx.booking.findFirst({ where: { id, organizationId }, select: bookingFields });
      if (!row) throw new HTTPException(404, { message: 'Бронирование недоступно' });
      const decisions = await tx.bookingDecision.findMany({
        where: { bookingId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          bookingId: true,
          version: true,
          resourceId: true,
          timeStart: true,
          timeEnd: true,
          decision: true,
          isAutomatic: true,
          comment: true,
          createdAt: true,
          resource: { select: { name: true } },
          actor: { select: { id: true, name: true } },
        },
      });
      return {
        ...present(row, member, new Date()),
        decisions: decisions.map(d => ({
          id: d.id,
          bookingId: d.bookingId,
          bookingName: row.name,
          version: d.version,
          resourceId: d.resourceId,
          resourceName: d.resource.name,
          timeStart: d.timeStart.toISOString(),
          timeEnd: d.timeEnd.toISOString(),
          decision: d.decision,
          isAutomatic: d.isAutomatic,
          actor: d.actor,
          comment: d.comment,
          createdAt: d.createdAt.toISOString(),
        })),
      };
    });
    return c.json(details, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path, summary: 'Забронировать набор ресурсов',
    request: { params, body: { required: true, content: jsonContent(creation) } },
    responses: { ...apiErrors, 201: { description: 'Созданное бронирование', content: jsonContent(bookingSchema) } },
  }), async c => {
    const booking = await createBooking(c.req.valid('param').organizationId, c.get('userId'), c.req.valid('json'));
    return c.json(booking, 201);
  });

  app.openapi(createRoute({
    ...scope, method: 'patch', path: `${path}/{id}`, summary: 'Изменить заявку или подтверждённое бронирование',
    request: { params: bookingParams, body: { required: true, content: jsonContent(editInput) } },
    responses: { ...apiErrors, 200: { description: 'Обновлённое бронирование или заявка на изменение', content: jsonContent(bookingSchema) } },
  }), async c => {
    const { organizationId, id } = c.req.valid('param');
    const userId = c.get('userId');
    const input = c.req.valid('json');
    const result = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const row = await tx.booking.findFirst({ where: { id, organizationId, appliedAt: null }, select: bookingFields });
      if (!row) throw new HTTPException(404, { message: 'Бронирование недоступно' });
      if (!mayModify(row, member)) throw new HTTPException(403, { message: 'Нет прав на изменение бронирования' });

      const now = new Date();
      const current = present(row, member, now);
      if (current.status === 'cancelled' || current.status === 'completed') {
        throw new HTTPException(409, { message: 'Нельзя изменить отменённое или завершённое бронирование' });
      }
      if (current.activeEditId) {
        throw new HTTPException(409, { message: 'По этому бронированию уже есть активная заявка на изменение' });
      }

      const nextName = input.name ?? row.name;
      const nextDescription = input.description === undefined ? row.description : (input.description || null);
      const nextStart = input.startAt ? new Date(input.startAt) : row.time_start;
      const nextEnd = input.endAt ? new Date(input.endAt) : row.time_end;
      if (nextStart >= nextEnd) throw new HTTPException(400, { message: 'Окончание должно быть позже начала' });

      const timeChanged = nextStart.getTime() !== row.time_start.getTime() || nextEnd.getTime() !== row.time_end.getTime();
      const currentIds = row.booking_resource.map(link => link.resource.id).sort((a, b) => a - b);
      const nextResourceIds = input.resourceIds ? [...input.resourceIds].sort((a, b) => a - b) : currentIds;
      const resourcesChanged = nextResourceIds.length !== currentIds.length
        || nextResourceIds.some((rid, index) => rid !== currentIds[index]);

      if (!timeChanged && !resourcesChanged) {
        const updated = await tx.booking.update({
          where: { id },
          data: { name: nextName, description: nextDescription },
          select: bookingFields,
        });
        return present(updated, member, now);
      }

      if (nextStart <= now) throw new HTTPException(400, { message: 'Начало бронирования должно быть в будущем' });

      const allLockedIds = [...new Set([...currentIds, ...nextResourceIds])];
      const lockedAll = await lockResources(tx, organizationId, allLockedIds);
      const nextLocked = lockedAll.filter(r => nextResourceIds.includes(r.id));
      const ignoreIds = [id, ...(row.targetBookingId ? [row.targetBookingId] : [])];
      const { approvalWindowMs, revisionWindowMs } = await checkAvailability(
        tx, organizationId, nextLocked, nextStart, nextEnd, now, ignoreIds,
      );

      const previousLinks = new Map(row.booking_resource.map(link => [link.resource.id, link]));
      const nextLinks = nextLocked.map(resource => {
        const prev = !timeChanged ? previousLinks.get(resource.id) : undefined;
        if (prev) {
          const prevStatus = prev.approvalStatus ?? (current.status === 'confirmed' ? 'approved' : 'pending');
          return {
            resource_id: resource.id,
            approvalStatus: prevStatus,
            isAutomatic: prev.isAutomatic ?? false,
            decidedById: prev.decidedBy?.id ?? null,
            decidedAt: prev.decidedAt ?? null,
            decisionComment: prev.decisionComment ?? null,
            isNewAuto: false,
          };
        }
        return {
          resource_id: resource.id,
          approvalStatus: resource.requiresApproval ? ('pending' as const) : ('approved' as const),
          isAutomatic: !resource.requiresApproval,
          decidedById: null,
          decidedAt: resource.requiresApproval ? null : now,
          decisionComment: null,
          isNewAuto: !resource.requiresApproval,
        };
      });

      const hasRejected = nextLinks.some(link => link.approvalStatus === 'rejected');
      const hasPending = nextLinks.some(link => link.approvalStatus === 'pending');

      if (current.status === 'confirmed' && (hasPending || hasRejected)) {
        const deadlineCap = Math.min(row.time_start.getTime(), nextStart.getTime());
        const approvalDeadlineAt = new Date(Math.min(deadlineCap, now.getTime() + approvalWindowMs));
        const draft = await tx.booking.create({
          data: {
            organizationId,
            assignedUserId: row.assignedUserId ?? userId,
            user_id: member.user.legacyId,
            targetBookingId: id,
            version: (row.version ?? 1) + 1,
            name: nextName,
            description: nextDescription,
            time_start: nextStart,
            time_end: nextEnd,
            approvalDeadlineAt,
            booking_resource: {
              create: nextLinks.map(({ isNewAuto: _, ...data }) => data),
            },
            booking_approve: { create: { is_aprove: null } },
          },
          select: bookingFields,
        });
        const newAutos = nextLinks.filter(link => link.isNewAuto);
        if (newAutos.length) {
          await tx.bookingDecision.createMany({
            data: newAutos.map(link => ({
              bookingId: draft.id,
              version: draft.version ?? 1,
              resourceId: link.resource_id,
              timeStart: nextStart,
              timeEnd: nextEnd,
              decision: 'approved',
              isAutomatic: true,
            })),
          });
        }
        const pendingIds = nextLinks.filter(link => link.approvalStatus === 'pending').map(link => link.resource_id);
        await notifyPendingResources(tx, organizationId, draft.id, nextName, pendingIds, userId);
        return present(draft, member, now);
      }

      const nextVersion = current.status === 'confirmed' ? (row.version ?? 1) + 1 : (row.version ?? 1);
      await tx.booking_resource.deleteMany({ where: { booking_id: id } });
      await tx.booking_resource.createMany({
        data: nextLinks.map(({ isNewAuto: _, ...data }) => ({ booking_id: id, ...data })),
      });
      const newAutos = nextLinks.filter(link => link.isNewAuto);
      if (newAutos.length) {
        await tx.bookingDecision.createMany({
          data: newAutos.map(link => ({
            bookingId: id,
            version: nextVersion,
            resourceId: link.resource_id,
            timeStart: nextStart,
            timeEnd: nextEnd,
            decision: 'approved',
            isAutomatic: true,
          })),
        });
      }

      const allApproved = !hasRejected && !hasPending;
      if (allApproved && row.targetBookingId) {
        await tx.booking.update({
          where: { id },
          data: { name: nextName, description: nextDescription, time_start: nextStart, time_end: nextEnd },
        });
        const appliedTarget = await applyDraftToTarget(tx, id, row.targetBookingId, now);
        await notifyUsers(tx, {
          organizationId,
          userIds: [appliedTarget.users.id, ...(appliedTarget.assignedUserId ? [appliedTarget.assignedUserId] : [])],
          type: 'booking_approved',
          title: `Изменения в «${appliedTarget.name}» подтверждены`,
          body: 'Все ресурсы новой версии согласованы, бронирование обновлено.',
          bookingId: appliedTarget.id,
        });
        return present(appliedTarget, member, now);
      }

      const nextApprovalDeadline = hasPending && !hasRejected
        ? new Date(Math.min(nextStart.getTime(), now.getTime() + approvalWindowMs))
        : null;
      const nextRevisionDeadline = hasRejected
        ? (row.revisionDeadlineAt ?? new Date(Math.min(nextStart.getTime(), now.getTime() + revisionWindowMs)))
        : null;

      const updated = await tx.booking.update({
        where: { id },
        data: {
          name: nextName,
          description: nextDescription,
          time_start: nextStart,
          time_end: nextEnd,
          version: nextVersion,
          needsRevision: hasRejected,
          approvalDeadlineAt: nextApprovalDeadline,
          revisionDeadlineAt: nextRevisionDeadline,
          ...(allApproved ? { booking_approve: { create: { is_aprove: true } } } : {}),
        },
        select: bookingFields,
      });

      if (hasPending) {
        const pendingIds = nextLinks.filter(link => link.approvalStatus === 'pending').map(link => link.resource_id);
        await notifyPendingResources(tx, organizationId, updated.id, updated.name, pendingIds, userId);
      } else if (allApproved) {
        await notifyUsers(tx, {
          organizationId,
          userIds: [updated.users.id, ...(updated.assignedUserId ? [updated.assignedUserId] : [])],
          type: 'booking_approved',
          title: `Бронирование «${updated.name}» подтверждено`,
          body: 'Оставшиеся ресурсы в заявке согласованы.',
          bookingId: updated.id,
        });
      }

      return present(updated, member, now);
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: `${path}/{id}/resources/{resourceId}/decision`, summary: 'Согласовать или отклонить ресурс в заявке',
    request: { params: decisionParams, body: { required: true, content: jsonContent(decisionInput) } },
    responses: { ...apiErrors, 200: { description: 'Обновлённое бронирование', content: jsonContent(bookingSchema) } },
  }), async c => {
    const { organizationId, id, resourceId } = c.req.valid('param');
    const userId = c.get('userId');
    const { decision, comment } = c.req.valid('json');
    const result = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const row = await tx.booking.findFirst({ where: { id, organizationId, appliedAt: null }, select: bookingFields });
      if (!row) throw new HTTPException(404, { message: 'Бронирование недоступно' });

      const now = new Date();
      const current = present(row, member, now);
      if (current.status === 'cancelled' || current.status === 'completed') {
        throw new HTTPException(409, { message: 'Решение по завершённой или отменённой заявке невозможно' });
      }
      if (current.status === 'confirmed') {
        throw new HTTPException(409, { message: 'Бронирование уже подтверждено' });
      }

      const link = row.booking_resource.find(item => item.resource.id === resourceId);
      if (!link) throw new HTTPException(404, { message: 'Ресурс не входит в эту заявку' });
      if ((link.approvalStatus ?? 'pending') !== 'pending') {
        throw new HTTPException(409, {
          message: link.approvalStatus === 'approved'
            ? 'Решение по этому ресурсу уже принято'
            : 'По ресурсу уже вынесен отказ — замените или удалите его в заявке',
        });
      }

      if (!isOrgManager(member)) {
        const ownership = await tx.resource_owner.findFirst({
          where: { resource_id: resourceId, user_id: member.user.legacyId },
          select: { id: true },
        });
        if (!ownership) {
          throw new HTTPException(403, { message: 'Согласовать ресурс может его ответственный или администратор' });
        }
      }

      const nextStatus = decision === 'APPROVED' ? 'approved' : 'rejected';
      await tx.booking_resource.updateMany({
        where: { booking_id: id, resource_id: resourceId },
        data: {
          approvalStatus: nextStatus,
          isAutomatic: false,
          decidedById: userId,
          decidedAt: now,
          decisionComment: comment || null,
        },
      });
      await tx.bookingDecision.create({
        data: {
          bookingId: id,
          version: row.version ?? 1,
          resourceId,
          timeStart: row.time_start,
          timeEnd: row.time_end,
          decision: nextStatus,
          isAutomatic: false,
          actorId: userId,
          comment: comment || null,
        },
      });

      const org = await tx.organization.findUnique({
        where: { id: organizationId },
        select: { revisionDeadlineHours: true },
      });
      const revisionWindowMs = (org?.revisionDeadlineHours ?? 24) * 3_600_000;

      const updatedLinks = row.booking_resource.map(item =>
        item.resource.id === resourceId ? nextStatus : (item.approvalStatus ?? 'pending'));
      const hasRejected = updatedLinks.some(s => s === 'rejected');
      const hasPending = updatedLinks.some(s => s === 'pending');

      if (decision === 'REJECTED') {
        const revisionDeadlineAt = new Date(Math.min(row.time_start.getTime(), now.getTime() + revisionWindowMs));
        const updated = await tx.booking.update({
          where: { id },
          data: { needsRevision: true, revisionDeadlineAt },
          select: bookingFields,
        });
        await notifyUsers(tx, {
          organizationId,
          userIds: [row.users.id, ...(row.assignedUserId ? [row.assignedUserId] : [])],
          type: 'booking_revision_required',
          title: `Отказ по ресурсу в «${row.name}»`,
          body: `Ресурс «${link.resource.name}» отклонён${comment ? `: ${comment}` : '.'} Вы можете заменить или удалить его.`,
          bookingId: id,
        });
        return present(updated, member, now);
      }

      if (!hasRejected && !hasPending) {
        if (row.targetBookingId) {
          const appliedTarget = await applyDraftToTarget(tx, id, row.targetBookingId, now);
          await notifyUsers(tx, {
            organizationId,
            userIds: [appliedTarget.users.id, ...(appliedTarget.assignedUserId ? [appliedTarget.assignedUserId] : [])],
            type: 'booking_approved',
            title: `Изменения в «${appliedTarget.name}» согласованы`,
            body: 'Все ресурсы новой версии одобрены, бронирование обновлено.',
            bookingId: appliedTarget.id,
          });
          return present(appliedTarget, member, now);
        }
        const confirmed = await tx.booking.update({
          where: { id },
          data: { needsRevision: false, revisionDeadlineAt: null, booking_approve: { create: { is_aprove: true } } },
          select: bookingFields,
        });
        await notifyUsers(tx, {
          organizationId,
          userIds: [row.users.id, ...(row.assignedUserId ? [row.assignedUserId] : [])],
          type: 'booking_approved',
          title: `Бронирование «${row.name}» подтверждено`,
          body: 'Все выбранные ресурсы согласованы.',
          bookingId: id,
        });
        return present(confirmed, member, now);
      }

      const refreshed = await tx.booking.findUniqueOrThrow({ where: { id }, select: bookingFields });
      return present(refreshed, member, now);
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: '/organizations/{organizationId}/approvals', summary: 'Очередь согласования и история решений',
    request: { params },
    responses: {
      ...apiErrors,
      200: {
        description: 'Заявки на согласование и история решений',
        content: jsonContent(z.object({
          responsibleResourceIds: z.array(integerId),
          pendingBookings: z.array(bookingSchema),
          history: z.array(decisionLogSchema),
        })),
      },
    },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const result = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      const manager = isOrgManager(member);
      const ownedLinks = await tx.resource_owner.findMany({
        where: { user_id: member.user.legacyId, resource: { organizationId } },
        select: { resource_id: true },
      });
      const responsibleResourceIds = ownedLinks.map(item => item.resource_id);
      if (!manager && !responsibleResourceIds.length) {
        return { responsibleResourceIds: [], pendingBookings: [], history: [] };
      }

      const bookingRows = await tx.booking.findMany({
        where: {
          organizationId,
          cancelledAt: null,
          membershipCancelledAt: null,
          appliedAt: null,
          OR: [{ needsRevision: true }, { booking_approve: { none: { is_aprove: true } } }],
          ...(!manager ? { booking_resource: { some: { resource_id: { in: responsibleResourceIds } } } } : {}),
        },
        orderBy: [{ time_start: 'asc' }, { id: 'asc' }],
        select: bookingFields,
      });
      const now = new Date();
      const pendingBookings = bookingRows
        .map(row => present(row, member, now))
        .filter(item => item.status === 'pending' || item.status === 'revision');

      const decisionRows = await tx.bookingDecision.findMany({
        where: {
          booking: { organizationId },
          ...(!manager ? { resourceId: { in: responsibleResourceIds } } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
        select: {
          id: true,
          bookingId: true,
          version: true,
          resourceId: true,
          timeStart: true,
          timeEnd: true,
          decision: true,
          isAutomatic: true,
          comment: true,
          createdAt: true,
          booking: { select: { name: true } },
          resource: { select: { name: true } },
          actor: { select: { id: true, name: true } },
        },
      });

      return {
        responsibleResourceIds,
        pendingBookings,
        history: decisionRows.map(d => ({
          id: d.id,
          bookingId: d.bookingId,
          bookingName: d.booking.name,
          version: d.version,
          resourceId: d.resourceId,
          resourceName: d.resource.name,
          timeStart: d.timeStart.toISOString(),
          timeEnd: d.timeEnd.toISOString(),
          decision: d.decision,
          isAutomatic: d.isAutomatic,
          actor: d.actor,
          comment: d.comment,
          createdAt: d.createdAt.toISOString(),
        })),
      };
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: `${path}/{id}/cancel`, summary: 'Отменить бронирование',
    request: {
      params: bookingParams,
      body: { required: true, content: jsonContent(z.strictObject({ reason: z.string().trim().max(1000).optional() })) },
    },
    responses: { ...apiErrors, 200: { description: 'Отменённое бронирование', content: jsonContent(bookingSchema) } },
  }), async c => {
    const { organizationId, id } = c.req.valid('param');
    const userId = c.get('userId');
    const { reason } = c.req.valid('json');
    const result = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const row = await tx.booking.findFirst({ where: { id, organizationId, appliedAt: null }, select: bookingFields });
      if (!row) throw new HTTPException(404, { message: 'Бронирование недоступно' });
      if (!mayModify(row, member)) throw new HTTPException(403, { message: 'Нет прав на отмену бронирования' });
      const now = new Date();
      const current = present(row, member, now);
      if (current.status === 'cancelled') return current;
      if (current.status === 'completed') throw new HTTPException(409, { message: 'Бронирование уже завершено' });
      const updated = await tx.booking.update({
        where: { id },
        data: { cancelledAt: now, cancelledById: userId, cancellationReason: reason || null },
        select: bookingFields,
      });
      await tx.booking.updateMany({
        where: {
          organizationId,
          targetBookingId: id,
          cancelledAt: null,
          membershipCancelledAt: null,
          appliedAt: null,
        },
        data: { cancelledAt: now, cancelledById: userId, cancellationReason: 'Исходное бронирование отменено' },
      });
      const notifyTargets = [row.users.id, ...(row.assignedUserId ? [row.assignedUserId] : [])].filter(uid => uid !== userId);
      if (notifyTargets.length) {
        await notifyUsers(tx, {
          organizationId,
          userIds: notifyTargets,
          type: 'booking_cancelled',
          title: `Бронирование «${row.name}» отменено`,
          body: reason ? `Причина отмены: ${reason}` : 'Бронирование отменено администратором или участником.',
          bookingId: id,
        });
      }
      return present(updated, member, now);
    });
    return c.json(result, 200);
  });
}
