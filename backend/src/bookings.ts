import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ApiApp } from './auth.js';
import { Prisma } from './generated/prisma/client.js';
import { membershipTransaction } from './organizations/transaction.js';

const scope = { tags: ['Bookings'], security: [{ bearerAuth: [] }] };
const path = '/organizations/{organizationId}/bookings';
const params = z.object({ organizationId: z.uuid().transform(value => value.toLowerCase()) });
const instant = z.iso.datetime({ offset: true });
const integerId = z.number().int().positive().max(2_147_483_647);
const ref = z.object({ id: integerId, name: z.string() });
const resourceSchema = ref.extend({
  description: z.string().nullable(), location: z.string().nullable(),
  category: z.enum(['room', 'equipment', 'specialist', 'zone']), requiresApproval: z.boolean(),
});
const status = z.enum(['confirmed', 'pending', 'cancelled', 'completed']);
const bookingSchema = z.object({
  id: integerId, name: z.string(), description: z.string().nullable(), startAt: instant, endAt: instant,
  status, author: z.object({ id: z.uuid(), name: z.string() }), assignedUserId: z.uuid(),
  resourceIds: z.array(integerId), resources: z.array(ref), canCancel: z.boolean(),
  cancellationReason: z.string().nullable(), cancelledAt: instant.nullable(), cancelledById: z.uuid().nullable(),
});
const creation = z.strictObject({
  name: z.string().trim().min(1).max(255), description: z.string().trim().max(4000).optional(),
  startAt: instant, endAt: instant, requestId: z.uuid(),
  resourceIds: z.array(integerId).min(1).max(256).refine(ids => new Set(ids).size === ids.length, 'Ресурс указан дважды'),
}).refine(input => Date.parse(input.startAt) < Date.parse(input.endAt), 'Окончание должно быть позже начала');
const dates = z.object({ from: instant.optional(), to: instant.optional() }).refine(
  ({ from, to }) => !from || !to || Date.parse(from) < Date.parse(to), 'Окончание должно быть позже начала',
);
const content = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });
const error = content(z.object({ error: z.string() }));
const errors = {
  400: { description: 'Некорректные данные', content: error }, 401: { description: 'Требуется вход', content: error },
  403: { description: 'Недостаточно прав', content: error }, 404: { description: 'Объект недоступен', content: error },
  409: { description: 'Конфликт с текущим состоянием', content: error },
};
const approvalWindow = 24 * 60 * 60 * 1000;
const stateFields = {
  time_start: true, time_end: true, created_at: true, cancelledAt: true, membershipCancelledAt: true,
  booking_approve: { orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 1, select: { is_aprove: true } },
} satisfies Prisma.bookingSelect;
const bookingFields = {
  ...stateFields, id: true, name: true, description: true, organizationId: true,
  assignedUserId: true, cancelledById: true, cancellationReason: true,
  users: { select: { id: true, name: true } },
  booking_resource: { orderBy: { resource_id: 'asc' }, select: { resource: { select: { id: true, name: true, organizationId: true } } } },
} satisfies Prisma.bookingSelect;
type Row = Prisma.bookingGetPayload<{ select: typeof bookingFields }>;
type StateRow = Prisma.bookingGetPayload<{ select: typeof stateFields }>;
type Input = z.infer<typeof creation>;
type Tx = Prisma.TransactionClient;

async function requireMember(tx: Tx, organizationId: string, userId: string) {
  const member = await tx.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { userId: true, role: true, user: { select: { legacyId: true } } },
  });
  if (!member) throw new HTTPException(404, { message: 'Организация недоступна' });
  return member;
}
type Member = Awaited<ReturnType<typeof requireMember>>;

function bookingState(row: StateRow, now: Date): { status: z.infer<typeof status>; cancelledAt: Date | null } {
  const cancelledAt = row.cancelledAt ?? row.membershipCancelledAt;
  if (cancelledAt) return { status: 'cancelled', cancelledAt };
  if (row.booking_approve[0]?.is_aprove === true) {
    return { status: row.time_end <= now ? 'completed' : 'confirmed', cancelledAt: null };
  }
  const deadline = new Date(Math.min(row.time_start.getTime(), row.created_at.getTime() + approvalWindow));
  return deadline <= now ? { status: 'cancelled', cancelledAt: deadline } : { status: 'pending', cancelledAt: null };
}

function mayCancel(row: Row, member: Member) {
  return member.role === 'OWNER' || member.role === 'ADMIN' || row.users.id === member.userId || row.assignedUserId === member.userId;
}

function present(row: Row, member: Member, now: Date): z.infer<typeof bookingSchema> {
  const state = bookingState(row, now);
  const resources = row.booking_resource.map(link => link.resource)
    .filter(resource => resource.organizationId === row.organizationId).map(({ id, name }) => ({ id, name }));
  let reason = row.cancellationReason;
  if (row.membershipCancelledAt && !row.cancelledAt) reason = 'Участник исключён из организации';
  else if (state.cancelledAt && !row.cancelledAt) reason = 'Истёк срок согласования';
  return {
    id: row.id, name: row.name, description: row.description, startAt: row.time_start.toISOString(), endAt: row.time_end.toISOString(),
    status: state.status, author: row.users, assignedUserId: row.assignedUserId ?? row.users.id,
    resources, resourceIds: resources.map(resource => resource.id),
    canCancel: (state.status === 'pending' || state.status === 'confirmed') && mayCancel(row, member),
    cancelledAt: state.cancelledAt?.toISOString() ?? null, cancelledById: row.cancelledById, cancellationReason: reason,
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

async function createBooking(organizationId: string, userId: string, input: Input) {
  const where = { requestId: input.requestId };
  try {
    return await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const existing = await tx.booking.findUnique({ where, select: bookingFields });
      if (existing) return replay(existing, organizationId, member, input);

      // Every writer locks the same resources in ascending order. The serializable transaction
      // also protects the interval read against reservations inserted after its snapshot.
      const resources = await tx.$queryRaw<{ id: number; name: string; requiresApproval: boolean }[]>`
        SELECT id, name, "requiresApproval" FROM resource
        WHERE "organizationId" = ${organizationId}::uuid AND id IN (${Prisma.join(input.resourceIds)})
        ORDER BY id FOR UPDATE`;
      if (resources.length !== input.resourceIds.length) throw new HTTPException(404, { message: 'Один или несколько ресурсов недоступны' });
      const now = new Date();
      const start = new Date(input.startAt);
      const end = new Date(input.endAt);
      if (start <= now) throw new HTTPException(400, { message: 'Начало бронирования должно быть в будущем' });
      const overlaps = await tx.booking.findMany({
        where: {
          cancelledAt: null, membershipCancelledAt: null, time_start: { lt: end }, time_end: { gt: start },
          booking_resource: { some: { resource_id: { in: input.resourceIds } } },
        },
        select: {
          ...stateFields, booking_resource: { where: { resource_id: { in: input.resourceIds } }, select: { resource_id: true } },
        },
      });
      for (const overlap of overlaps) {
        const { status } = bookingState(overlap, now);
        if (status === 'confirmed' || status === 'pending') {
          const blocked = new Set(overlap.booking_resource.map(link => link.resource_id));
          const names = resources.filter(resource => blocked.has(resource.id)).map(resource => resource.name);
          throw new HTTPException(409, { message: 'Ресурс занят в выбранное время: ' + names.join(', ') });
        }
      }
      const manual = resources.some(resource => resource.requiresApproval);
      const row = await tx.booking.create({
        data: {
          organizationId, assignedUserId: userId, user_id: member.user.legacyId, requestId: input.requestId,
          name: input.name, description: input.description || null, time_start: start, time_end: end,
          booking_resource: { create: resources.map(resource => ({ resource_id: resource.id })) },
          booking_approve: { create: { is_aprove: manual ? null : true } },
        }, select: bookingFields,
      });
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
    ...scope, method: 'get', path: '/organizations/{organizationId}/resources', summary: 'Ресурсы организации',
    request: { params }, responses: { ...errors, 200: { description: 'Ресурсы', content: content(z.array(resourceSchema)) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const resources = await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, c.get('userId'));
      return tx.resource.findMany({
        where: { organizationId }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true, description: true, location: true, category: true, requiresApproval: true },
      });
    });
    return c.json(resources, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path, summary: 'Бронирования организации с фильтром по интервалу',
    request: { params, query: dates }, responses: { ...errors, 200: { description: 'Бронирования', content: content(z.array(bookingSchema)) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const { from, to } = c.req.valid('query');
    const bookings = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      const rows = await tx.booking.findMany({
        where: { organizationId, time_start: to ? { lt: new Date(to) } : undefined, time_end: from ? { gt: new Date(from) } : undefined },
        orderBy: [{ time_start: 'asc' }, { id: 'asc' }], select: bookingFields,
      });
      const now = new Date();
      return rows.map(row => present(row, member, now));
    });
    return c.json(bookings, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path, summary: 'Забронировать набор ресурсов',
    request: { params, body: { required: true, content: content(creation) } },
    responses: { ...errors, 201: { description: 'Созданное бронирование', content: content(bookingSchema) } },
  }), async c => {
    const booking = await createBooking(c.req.valid('param').organizationId, c.get('userId'), c.req.valid('json'));
    return c.json(booking, 201);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: `${path}/{id}/cancel`, summary: 'Отменить бронирование',
    request: {
      params: params.extend({ id: z.coerce.number().pipe(integerId) }),
      body: { required: true, content: content(z.strictObject({ reason: z.string().trim().max(1000).optional() })) },
    },
    responses: { ...errors, 200: { description: 'Отменённое бронирование', content: content(bookingSchema) } },
  }), async c => {
    const { organizationId, id } = c.req.valid('param');
    const userId = c.get('userId');
    const { reason } = c.req.valid('json');
    const result = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const row = await tx.booking.findFirst({ where: { id, organizationId }, select: bookingFields });
      if (!row) throw new HTTPException(404, { message: 'Бронирование недоступно' });
      if (!mayCancel(row, member)) throw new HTTPException(403, { message: 'Нет прав на отмену бронирования' });
      const now = new Date();
      const current = present(row, member, now);
      if (current.status === 'cancelled') return current;
      if (current.status === 'completed') throw new HTTPException(409, { message: 'Бронирование уже завершено' });
      const updated = await tx.booking.update({
        where: { id }, data: { cancelledAt: now, cancelledById: userId, cancellationReason: reason || null }, select: bookingFields,
      });
      return present(updated, member, now);
    });
    return c.json(result, 200);
  });
}
