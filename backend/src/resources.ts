import path from 'node:path';
import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ApiApp } from './auth.js';
import type { Prisma } from './generated/prisma/client.js';
import {
  ALLOWED_IMAGE_MIMES, MAX_MEDIA_FILE_BYTES, MAX_MEDIA_PER_RESOURCE, deleteMediaFiles, detectImageFormat,
  readMediaFile, writeMediaFile,
} from './lib/media-storage.js';
import {
  apiErrors, bookingState, isOrgManager, jsonContent, requireManager, requireMember, stateFields, type Member, type Tx,
} from './lib/org-access.js';
import {
  fromScheduleDto, resolveSchedule, scheduleInputSchema, scheduleSlotInputSchema, toScheduleDto, type ScheduleSlot,
} from './lib/schedule.js';
import { notifyUsers } from './notifications.js';
import { membershipTransaction } from './organizations/transaction.js';

const scope = { tags: ['Resources'], security: [{ bearerAuth: [] }] };
const basePath = '/organizations/{organizationId}/resources';
const groupsPath = '/organizations/{organizationId}/groups';
const orgParams = z.object({ organizationId: z.uuid().transform(value => value.toLowerCase()) });
const integerId = z.number().int().positive().max(2_147_483_647);
const resourceParams = orgParams.extend({ resourceId: z.coerce.number().pipe(integerId) });
const groupParams = orgParams.extend({ groupId: z.coerce.number().pipe(integerId) });
const exceptionParams = resourceParams.extend({ exceptionId: z.coerce.number().pipe(integerId) });
const mediaParams = resourceParams.extend({ mediaId: z.uuid().transform(value => value.toLowerCase()) });
const instant = z.iso.datetime({ offset: true });

const categoryEnum = z.enum(['room', 'equipment', 'specialist', 'zone']);
const mobilityEnum = z.enum(['stationary', 'portable']);
const serviceModeEnum = z.enum(['office', 'remote', 'hybrid']);
const exceptionKindEnum = z.enum(['holiday', 'maintenance', 'repair', 'absence']);

const groupSchema = z.object({ id: integerId, name: z.string() });
const responsibleSchema = z.object({ userId: z.uuid(), name: z.string(), email: z.string() });
const exceptionSchema = z.object({
  id: integerId,
  resourceId: integerId,
  kind: exceptionKindEnum,
  reason: z.string().nullable(),
  startAt: instant,
  endAt: instant,
  createdById: z.uuid(),
  createdAt: instant,
});

const mediaSchema = z.object({
  id: z.uuid(),
  resourceId: integerId,
  fileName: z.string(),
  mimeType: z.enum(ALLOWED_IMAGE_MIMES),
  sizeBytes: z.number().int().positive(),
  sortOrder: z.number().int().min(0),
  createdAt: instant,
});

const resourceSchema = z.object({
  id: integerId,
  name: z.string(),
  description: z.string().nullable(),
  characteristic: z.string().nullable(),
  location: z.string().nullable(),
  category: categoryEnum,
  requiresApproval: z.boolean(),
  roomId: integerId.nullable(),
  mobility: mobilityEnum.nullable(),
  serviceMode: serviceModeEnum.nullable(),
  useOrganizationSchedule: z.boolean(),
  schedule: z.array(scheduleSlotInputSchema),
  groups: z.array(groupSchema),
  responsibleUsers: z.array(responsibleSchema),
  exceptions: z.array(exceptionSchema),
  media: z.array(mediaSchema),
});

const createResourceInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  category: categoryEnum,
  description: z.string().trim().max(4000).nullable().optional(),
  characteristic: z.string().trim().max(4000).nullable().optional(),
  location: z.string().trim().max(255).nullable().optional(),
  requiresApproval: z.boolean().optional(),
  roomId: integerId.nullable().optional(),
  mobility: mobilityEnum.nullable().optional(),
  serviceMode: serviceModeEnum.nullable().optional(),
  groupIds: z.array(integerId).max(50).optional(),
  responsibleUserIds: z.array(z.uuid()).max(50).optional(),
  useOrganizationSchedule: z.boolean().optional(),
  schedule: scheduleInputSchema.optional(),
});

const updateResourceInput = createResourceInput.partial().refine(
  value => Object.keys(value).length > 0,
  'Передайте хотя бы одно поле для обновления',
);

const createExceptionInput = z.strictObject({
  kind: exceptionKindEnum.default('maintenance'),
  reason: z.string().trim().max(500).nullable().optional(),
  startAt: instant,
  endAt: instant,
  confirmAffected: z.boolean().optional(),
}).refine(input => Date.parse(input.startAt) < Date.parse(input.endAt), 'Окончание должно быть позже начала');

const resourceSelect = {
  id: true,
  name: true,
  description: true,
  characteristic: true,
  location: true,
  category: true,
  requiresApproval: true,
  roomId: true,
  mobility: true,
  serviceMode: true,
  useOrganizationSchedule: true,
  resource_group: {
    orderBy: { group_id: 'asc' },
    select: { groups: { select: { id: true, name: true, organizationId: true } } },
  },
  resource_owner: {
    orderBy: { id: 'asc' },
    select: { users: { select: { id: true, name: true, email: true } } },
  },
  schedules: {
    orderBy: [{ dayOfWeek: 'asc' }, { startMinute: 'asc' }],
    select: { dayOfWeek: true, startMinute: true, endMinute: true },
  },
  exceptions: {
    orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
    select: { id: true, resourceId: true, kind: true, reason: true, startAt: true, endAt: true, createdById: true, createdAt: true },
  },
  media: {
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, resourceId: true, fileName: true, mimeType: true, sizeBytes: true, sortOrder: true, createdAt: true },
  },
} satisfies Prisma.resourceSelect;

type ResourceRow = {
  id: number;
  name: string;
  description: string | null;
  characteristic?: string | null;
  location: string | null;
  category: 'room' | 'equipment' | 'specialist' | 'zone';
  requiresApproval: boolean;
  roomId?: number | null;
  mobility?: 'stationary' | 'portable' | null;
  serviceMode?: 'office' | 'remote' | 'hybrid' | null;
  useOrganizationSchedule?: boolean;
  resource_group?: { groups: { id: number; name: string; organizationId: string | null } }[];
  resource_owner?: { users: { id: string; name: string; email: string } }[];
  schedules?: ScheduleSlot[];
  exceptions?: {
    id: number;
    resourceId: number;
    kind: 'holiday' | 'maintenance' | 'repair' | 'absence';
    reason: string | null;
    startAt: Date;
    endAt: Date;
    createdById: string;
    createdAt: Date;
  }[];
  media?: {
    id: string;
    resourceId: number;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    sortOrder: number;
    createdAt: Date;
  }[];
};

function presentMedia(row: NonNullable<ResourceRow['media']>[number]) {
  return {
    id: row.id,
    resourceId: row.resourceId,
    fileName: row.fileName,
    mimeType: row.mimeType as (typeof ALLOWED_IMAGE_MIMES)[number],
    sizeBytes: row.sizeBytes,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
  };
}

function presentException(row: NonNullable<ResourceRow['exceptions']>[number]) {
  return {
    id: row.id,
    resourceId: row.resourceId,
    kind: row.kind,
    reason: row.reason,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt.toISOString(),
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
  };
}

function presentResource(row: ResourceRow, organizationId: string, orgSchedule: ScheduleSlot[]) {
  const useOrganizationSchedule = row.useOrganizationSchedule ?? true;
  const effectiveSchedule = useOrganizationSchedule ? orgSchedule : (row.schedules ?? []);
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    characteristic: row.characteristic ?? null,
    location: row.location ?? null,
    category: row.category,
    requiresApproval: row.requiresApproval,
    roomId: row.roomId ?? null,
    mobility: row.mobility ?? null,
    serviceMode: row.serviceMode ?? null,
    useOrganizationSchedule,
    schedule: toScheduleDto(effectiveSchedule),
    groups: (row.resource_group ?? [])
      .map(link => link.groups)
      .filter(group => group.organizationId === organizationId)
      .map(({ id, name }) => ({ id, name })),
    responsibleUsers: (row.resource_owner ?? [])
      .map(link => ({ userId: link.users.id, name: link.users.name, email: link.users.email })),
    exceptions: (row.exceptions ?? []).map(presentException),
    media: (row.media ?? []).map(presentMedia),
  };
}

async function getOrgSchedule(tx: Tx, organizationId: string): Promise<ScheduleSlot[]> {
  const org = await tx.organization.findUnique({
    where: { id: organizationId },
    select: {
      hasCustomSchedule: true,
      schedules: {
        where: { resourceId: null },
        select: { dayOfWeek: true, startMinute: true, endMinute: true },
      },
    },
  });
  return org ? resolveSchedule(org.hasCustomSchedule, org.schedules) : resolveSchedule(false, []);
}

function validateCategoryFields(
  category: 'room' | 'equipment' | 'specialist' | 'zone',
  roomId: number | null | undefined,
  mobility: 'stationary' | 'portable' | null | undefined,
  serviceMode: 'office' | 'remote' | 'hybrid' | null | undefined,
) {
  if (category === 'room' && roomId) {
    throw new HTTPException(400, { message: 'Помещение нельзя привязать к другому помещению' });
  }
  if (category !== 'equipment' && mobility) {
    throw new HTTPException(400, { message: 'Признак переносимости доступен только для оборудования' });
  }
  if (category !== 'specialist' && serviceMode) {
    throw new HTTPException(400, { message: 'Формат услуги доступен только для специалистов' });
  }
}

async function validateResourceReferences(
  tx: Tx,
  organizationId: string,
  roomId: number | null | undefined,
  groupIds: number[] | undefined,
  responsibleUserIds: string[] | undefined,
) {
  if (roomId) {
    const room = await tx.resource.findFirst({
      where: { id: roomId, organizationId, category: 'room' },
      select: { id: true },
    });
    if (!room) throw new HTTPException(400, { message: 'Указанное помещение не найдено в организации' });
  }

  const uniqueGroupIds = groupIds ? [...new Set(groupIds)] : undefined;
  if (uniqueGroupIds?.length) {
    const count = await tx.groups.count({ where: { id: { in: uniqueGroupIds }, organizationId } });
    if (count !== uniqueGroupIds.length) {
      throw new HTTPException(400, { message: 'Одна или несколько групп не найдены в организации' });
    }
  }

  const uniqueUserIds = responsibleUserIds ? [...new Set(responsibleUserIds.map(id => id.toLowerCase()))] : undefined;
  let responsibleLegacyIds: number[] | undefined;
  if (uniqueUserIds) {
    if (!uniqueUserIds.length) {
      responsibleLegacyIds = [];
    } else {
      const members = await tx.membership.findMany({
        where: { organizationId, userId: { in: uniqueUserIds } },
        select: { user: { select: { legacyId: true } } },
      });
      if (members.length !== uniqueUserIds.length) {
        throw new HTTPException(400, { message: 'Ответственный должен быть действующим участником организации' });
      }
      responsibleLegacyIds = members.map(item => item.user.legacyId);
    }
  }

  return { uniqueGroupIds, responsibleLegacyIds };
}

async function requireResourceEditor(tx: Tx, organizationId: string, resourceId: number, member: Member) {
  const existing = await tx.resource.findFirst({
    where: { id: resourceId, organizationId },
    select: {
      id: true,
      name: true,
      category: true,
      roomId: true,
      mobility: true,
      serviceMode: true,
      useOrganizationSchedule: true,
      resource_owner: { where: { user_id: member.user.legacyId }, select: { id: true } },
    },
  });
  if (!existing) throw new HTTPException(404, { message: 'Ресурс недоступен' });
  if (!isOrgManager(member) && !existing.resource_owner.length) {
    throw new HTTPException(403, { message: 'Управлять ресурсом может администратор или его ответственный' });
  }
  return existing;
}

export function registerResources(app: ApiApp) {
  app.openapi(createRoute({
    ...scope, method: 'get', path: groupsPath, summary: 'Группы ресурсов организации',
    request: { params: orgParams },
    responses: { ...apiErrors, 200: { description: 'Список групп', content: jsonContent(z.array(groupSchema)) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const rows = await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, c.get('userId'));
      return tx.groups.findMany({
        where: { organizationId },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        select: { id: true, name: true },
      });
    });
    return c.json(rows, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: groupsPath, summary: 'Создать группу ресурсов',
    request: { params: orgParams, body: { required: true, content: jsonContent(z.strictObject({ name: z.string().trim().min(1).max(50) })) } },
    responses: { ...apiErrors, 201: { description: 'Созданная группа', content: jsonContent(groupSchema) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const { name } = c.req.valid('json');
    const group = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      requireManager(member);
      const duplicate = await tx.groups.findFirst({
        where: { organizationId, name: { equals: name, mode: 'insensitive' } },
        select: { id: true },
      });
      if (duplicate) throw new HTTPException(409, { message: 'Группа с таким названием уже существует' });
      return tx.groups.create({ data: { organizationId, name }, select: { id: true, name: true } });
    });
    return c.json(group, 201);
  });

  app.openapi(createRoute({
    ...scope, method: 'delete', path: `${groupsPath}/{groupId}`, summary: 'Удалить группу ресурсов',
    request: { params: groupParams },
    responses: { ...apiErrors, 204: { description: 'Группа удалена' } },
  }), async c => {
    const { organizationId, groupId } = c.req.valid('param');
    await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      requireManager(member);
      const deleted = await tx.groups.deleteMany({ where: { id: groupId, organizationId } });
      if (!deleted.count) throw new HTTPException(404, { message: 'Группа не найдена' });
    });
    return c.body(null, 204);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: basePath, summary: 'Ресурсы организации',
    request: { params: orgParams },
    responses: { ...apiErrors, 200: { description: 'Ресурсы', content: jsonContent(z.array(resourceSchema)) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const resources = await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, c.get('userId'));
      const [orgSchedule, rows] = await Promise.all([
        getOrgSchedule(tx, organizationId),
        tx.resource.findMany({
          where: { organizationId },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          select: resourceSelect,
        }),
      ]);
      return rows.map(row => presentResource(row, organizationId, orgSchedule));
    });
    return c.json(resources, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: basePath, summary: 'Создать ресурс организации',
    request: { params: orgParams, body: { required: true, content: jsonContent(createResourceInput) } },
    responses: { ...apiErrors, 201: { description: 'Созданный ресурс', content: jsonContent(resourceSchema) } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const input = c.req.valid('json');
    const resource = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      requireManager(member);
      validateCategoryFields(input.category, input.roomId, input.mobility, input.serviceMode);
      const { uniqueGroupIds, responsibleLegacyIds } = await validateResourceReferences(
        tx, organizationId, input.roomId, input.groupIds, input.responsibleUserIds,
      );
      const useOrganizationSchedule = input.useOrganizationSchedule ?? true;
      const customSlots = !useOrganizationSchedule ? fromScheduleDto(input.schedule ?? []) : [];

      const created = await tx.resource.create({
        data: {
          organizationId,
          name: input.name,
          category: input.category,
          description: input.description || null,
          characteristic: input.characteristic || null,
          location: input.location || null,
          requiresApproval: input.requiresApproval ?? false,
          roomId: input.roomId ?? null,
          mobility: input.category === 'equipment' ? (input.mobility ?? null) : null,
          serviceMode: input.category === 'specialist' ? (input.serviceMode ?? null) : null,
          useOrganizationSchedule,
          ...(uniqueGroupIds?.length ? { resource_group: { create: uniqueGroupIds.map(group_id => ({ group_id })) } } : {}),
          ...(responsibleLegacyIds?.length ? { resource_owner: { create: responsibleLegacyIds.map(user_id => ({ user_id })) } } : {}),
          ...(customSlots.length ? { schedules: { create: customSlots.map(slot => ({ organizationId, ...slot })) } } : {}),
        },
        select: resourceSelect,
      });
      const orgSchedule = await getOrgSchedule(tx, organizationId);
      return presentResource(created, organizationId, orgSchedule);
    });
    return c.json(resource, 201);
  });

  app.openapi(createRoute({
    ...scope, method: 'patch', path: `${basePath}/{resourceId}`, summary: 'Обновить ресурс организации',
    request: { params: resourceParams, body: { required: true, content: jsonContent(updateResourceInput) } },
    responses: { ...apiErrors, 200: { description: 'Обновлённый ресурс', content: jsonContent(resourceSchema) } },
  }), async c => {
    const { organizationId, resourceId } = c.req.valid('param');
    const input = c.req.valid('json');
    const resource = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      const existing = await requireResourceEditor(tx, organizationId, resourceId, member);
      if (input.responsibleUserIds !== undefined && !isOrgManager(member)) {
        throw new HTTPException(403, { message: 'Назначать ответственных могут только администраторы и владелец' });
      }
      const nextCategory = input.category ?? existing.category;
      const nextRoomId = input.roomId === undefined ? (nextCategory === 'room' ? null : existing.roomId) : input.roomId;
      const nextMobility = input.mobility === undefined ? (nextCategory === 'equipment' ? existing.mobility : null) : input.mobility;
      const nextServiceMode = input.serviceMode === undefined ? (nextCategory === 'specialist' ? existing.serviceMode : null) : input.serviceMode;
      validateCategoryFields(nextCategory, nextRoomId, nextMobility, nextServiceMode);
      if (nextRoomId === resourceId) throw new HTTPException(400, { message: 'Ресурс не может ссылаться сам на себя' });

      const { uniqueGroupIds, responsibleLegacyIds } = await validateResourceReferences(
        tx, organizationId, input.roomId, input.groupIds, input.responsibleUserIds,
      );

      if (uniqueGroupIds !== undefined) {
        await tx.resource_group.deleteMany({ where: { resource_id: resourceId } });
        if (uniqueGroupIds.length) {
          await tx.resource_group.createMany({ data: uniqueGroupIds.map(group_id => ({ resource_id: resourceId, group_id })) });
        }
      }
      if (responsibleLegacyIds !== undefined) {
        await tx.resource_owner.deleteMany({ where: { resource_id: resourceId } });
        if (responsibleLegacyIds.length) {
          await tx.resource_owner.createMany({ data: responsibleLegacyIds.map(user_id => ({ resource_id: resourceId, user_id })) });
        }
      }
      const nextUseOrg = input.useOrganizationSchedule ?? existing.useOrganizationSchedule;
      if (input.useOrganizationSchedule !== undefined || input.schedule !== undefined) {
        if (nextUseOrg) {
          await tx.scheduleInterval.deleteMany({ where: { organizationId, resourceId } });
        } else if (input.schedule !== undefined) {
          const customSlots = fromScheduleDto(input.schedule);
          await tx.scheduleInterval.deleteMany({ where: { organizationId, resourceId } });
          if (customSlots.length) {
            await tx.scheduleInterval.createMany({
              data: customSlots.map(slot => ({ organizationId, resourceId, ...slot })),
            });
          }
        }
      }

      const updated = await tx.resource.update({
        where: { id: resourceId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.category !== undefined ? { category: input.category } : {}),
          ...(input.description !== undefined ? { description: input.description || null } : {}),
          ...(input.characteristic !== undefined ? { characteristic: input.characteristic || null } : {}),
          ...(input.location !== undefined ? { location: input.location || null } : {}),
          ...(input.requiresApproval !== undefined ? { requiresApproval: input.requiresApproval } : {}),
          ...(input.roomId !== undefined || input.category === 'room' ? { roomId: nextRoomId } : {}),
          ...(input.mobility !== undefined || nextCategory !== 'equipment' ? { mobility: nextMobility } : {}),
          ...(input.serviceMode !== undefined || nextCategory !== 'specialist' ? { serviceMode: nextServiceMode } : {}),
          ...(input.useOrganizationSchedule !== undefined ? { useOrganizationSchedule: nextUseOrg } : {}),
        },
        select: resourceSelect,
      });
      const orgSchedule = await getOrgSchedule(tx, organizationId);
      return presentResource(updated, organizationId, orgSchedule);
    });
    return c.json(resource, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'delete', path: `${basePath}/{resourceId}`, summary: 'Удалить ресурс организации',
    request: { params: resourceParams },
    responses: { ...apiErrors, 204: { description: 'Ресурс удалён' } },
  }), async c => {
    const { organizationId, resourceId } = c.req.valid('param');
    const storageKeys = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      requireManager(member);
      const existing = await tx.resource.findFirst({ where: { id: resourceId, organizationId }, select: { id: true } });
      if (!existing) throw new HTTPException(404, { message: 'Ресурс недоступен' });

      const now = new Date();
      const candidates = await tx.booking.findMany({
        where: {
          organizationId,
          cancelledAt: null,
          membershipCancelledAt: null,
          appliedAt: null,
          time_end: { gt: now },
          booking_resource: { some: { resource_id: resourceId, approvalStatus: { not: 'rejected' } } },
        },
        select: stateFields,
      });
      if (candidates.some(row => {
        const { status } = bookingState(row, now);
        return status === 'confirmed' || status === 'pending' || status === 'revision';
      })) {
        throw new HTTPException(409, { message: 'Нельзя удалить ресурс с активными или предстоящими бронированиями' });
      }
      const mediaRows = await tx.resourceMedia.findMany({
        where: { organizationId, resourceId },
        select: { storageKey: true },
      });
      await tx.resource.delete({ where: { id: resourceId } });
      return mediaRows.map(item => item.storageKey);
    });
    await deleteMediaFiles(storageKeys);
    return c.body(null, 204);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: `${basePath}/{resourceId}/exceptions`, summary: 'Исключения доступности ресурса',
    request: { params: resourceParams },
    responses: { ...apiErrors, 200: { description: 'Список исключений', content: jsonContent(z.array(exceptionSchema)) } },
  }), async c => {
    const { organizationId, resourceId } = c.req.valid('param');
    const rows = await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, c.get('userId'));
      const existing = await tx.resource.findFirst({ where: { id: resourceId, organizationId }, select: { id: true } });
      if (!existing) throw new HTTPException(404, { message: 'Ресурс недоступен' });
      return tx.resourceException.findMany({
        where: { organizationId, resourceId },
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      });
    });
    return c.json(rows.map(presentException), 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: `${basePath}/{resourceId}/exceptions`, summary: 'Добавить период недоступности (обслуживание, ремонт, выходной, отсутствие)',
    request: { params: resourceParams, body: { required: true, content: jsonContent(createExceptionInput) } },
    responses: {
      ...apiErrors,
      201: { description: 'Исключение добавлено', content: jsonContent(exceptionSchema) },
      409: {
        description: 'На интервал есть затронутые бронирования — требуется подтверждение',
        content: jsonContent(z.object({
          error: z.string(),
          affectedBookings: z.array(z.object({
            id: integerId,
            name: z.string(),
            startAt: instant,
            endAt: instant,
            status: z.enum(['confirmed', 'pending', 'revision']),
          })),
        })),
      },
    },
  }), async c => {
    const { organizationId, resourceId } = c.req.valid('param');
    const input = c.req.valid('json');
    const userId = c.get('userId');
    const result = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, userId);
      const resource = await requireResourceEditor(tx, organizationId, resourceId, member);
      const start = new Date(input.startAt);
      const end = new Date(input.endAt);
      const now = new Date();
      if (end <= now) throw new HTTPException(400, { message: 'Окончание исключения должно быть в будущем' });

      const overlaps = await tx.booking.findMany({
        where: {
          organizationId,
          cancelledAt: null,
          membershipCancelledAt: null,
          appliedAt: null,
          time_start: { lt: end },
          time_end: { gt: start },
          booking_resource: { some: { resource_id: resourceId, approvalStatus: { not: 'rejected' } } },
        },
        select: {
          ...stateFields,
          id: true,
          name: true,
          version: true,
          assignedUserId: true,
          users: { select: { id: true } },
        },
        orderBy: [{ time_start: 'asc' }, { id: 'asc' }],
      });
      const affected = overlaps
        .map(row => ({ row, state: bookingState(row, now) }))
        .filter((item): item is { row: typeof item.row; state: { status: 'confirmed' | 'pending' | 'revision'; cancelledAt: null } } =>
          item.state.status === 'confirmed' || item.state.status === 'pending' || item.state.status === 'revision');

      if (affected.length) {
        if (!isOrgManager(member)) {
          throw new HTTPException(403, { message: 'Подтверждать недоступность ресурса при наличии броней может только администратор или владелец' });
        }
        if (!input.confirmAffected) {
          return {
            conflict: true as const,
            affectedBookings: affected.map(({ row, state }) => ({
              id: row.id,
              name: row.name,
              startAt: row.time_start.toISOString(),
              endAt: row.time_end.toISOString(),
              status: state.status,
            })),
          };
        }
      }

      const created = await tx.resourceException.create({
        data: {
          organizationId,
          resourceId,
          kind: input.kind,
          reason: input.reason || null,
          startAt: start,
          endAt: end,
          createdById: userId,
        },
      });

      if (affected.length) {
        const org = await tx.organization.findUnique({
          where: { id: organizationId },
          select: { revisionDeadlineHours: true },
        });
        const revisionWindow = (org?.revisionDeadlineHours ?? 24) * 3_600_000;
        const comment = input.reason || 'Ресурс переведён в недоступность';
        for (const { row, state } of affected) {
          await tx.booking_resource.updateMany({
            where: { booking_id: row.id, resource_id: resourceId },
            data: {
              approvalStatus: 'rejected',
              isAutomatic: false,
              decidedById: userId,
              decidedAt: now,
              decisionComment: comment,
            },
          });
          await tx.bookingDecision.create({
            data: {
              bookingId: row.id,
              version: row.version ?? 1,
              resourceId,
              timeStart: row.time_start,
              timeEnd: row.time_end,
              decision: 'rejected',
              isAutomatic: false,
              actorId: userId,
              comment,
            },
          });
          const revisionDeadlineAt = new Date(Math.min(row.time_start.getTime(), now.getTime() + revisionWindow));
          await tx.booking.update({
            where: { id: row.id },
            data: { needsRevision: true, revisionDeadlineAt },
          });
          if (state.status === 'confirmed') {
            await tx.booking_approve.create({ data: { booking_id: row.id, is_aprove: null } });
          }
          await notifyUsers(tx, {
            organizationId,
            userIds: [row.users.id, ...(row.assignedUserId ? [row.assignedUserId] : [])],
            type: 'booking_revision_required',
            title: `Бронирование «${row.name}» требует исправления`,
            body: `Ресурс «${resource.name}» отмечен недоступным (${comment}). Вы можете заменить или удалить его до истечения срока исправления.`,
            bookingId: row.id,
          });
        }
      }

      return { conflict: false as const, created: presentException(created) };
    });

    if (result.conflict) {
      return c.json({
        error: 'На выбранный интервал есть существующие бронирования. Подтвердите перевод ресурса в недоступность.',
        affectedBookings: result.affectedBookings,
      }, 409);
    }
    return c.json(result.created, 201);
  });

  app.openapi(createRoute({
    ...scope, method: 'delete', path: `${basePath}/{resourceId}/exceptions/{exceptionId}`, summary: 'Удалить период недоступности ресурса',
    request: { params: exceptionParams },
    responses: { ...apiErrors, 204: { description: 'Исключение удалено' } },
  }), async c => {
    const { organizationId, resourceId, exceptionId } = c.req.valid('param');
    await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      await requireResourceEditor(tx, organizationId, resourceId, member);
      const deleted = await tx.resourceException.deleteMany({
        where: { id: exceptionId, organizationId, resourceId },
      });
      if (!deleted.count) throw new HTTPException(404, { message: 'Исключение не найдено' });
    });
    return c.body(null, 204);
  });

  registerResourceMediaRoutes(app);
}

function isUploadedFile(value: unknown): value is Blob & { name?: string } {
  return typeof value === 'object' && value !== null && 'arrayBuffer' in value && typeof value.arrayBuffer === 'function';
}

function sanitizeFileName(rawName: string | undefined, fallbackExt: string): string {
  const base = path.basename((rawName ?? '').trim()).replace(/[\r\n\0]/g, '');
  return (base || `image${fallbackExt}`).slice(0, 200);
}

function registerResourceMediaRoutes(app: ApiApp) {
  app.openapi(createRoute({
    ...scope, method: 'post', path: `${basePath}/{resourceId}/media`, summary: 'Загрузить изображение для карточки ресурса',
    request: {
      params: resourceParams,
      body: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: z.object({ file: z.any().openapi({ type: 'string', format: 'binary' }) }),
          },
        },
      },
    },
    responses: { ...apiErrors, 201: { description: 'Загруженное изображение', content: jsonContent(mediaSchema) } },
  }), async c => {
    const { organizationId, resourceId } = c.req.valid('param');
    const userId = c.get('userId');
    const body = await c.req.parseBody();
    const raw = body.file;
    const file = Array.isArray(raw) ? raw[0] : raw;
    if (!isUploadedFile(file)) {
      throw new HTTPException(400, { message: 'Приложите изображение в поле file' });
    }
    if (file.size <= 0) throw new HTTPException(400, { message: 'Файл изображения пуст' });
    if (file.size > MAX_MEDIA_FILE_BYTES) {
      throw new HTTPException(400, { message: 'Размер изображения не должен превышать 5 МБ' });
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!bytes.byteLength) throw new HTTPException(400, { message: 'Файл изображения пуст' });
    if (bytes.byteLength > MAX_MEDIA_FILE_BYTES) {
      throw new HTTPException(400, { message: 'Размер изображения не должен превышать 5 МБ' });
    }
    const detected = detectImageFormat(bytes);
    if (!detected) {
      throw new HTTPException(400, { message: 'Поддерживаются только изображения JPEG, PNG, WebP и GIF' });
    }

    const fileName = sanitizeFileName(file.name, detected.ext);
    const writtenKeys: string[] = [];
    try {
      const created = await membershipTransaction(async tx => {
        const member = await requireMember(tx, organizationId, userId);
        await requireResourceEditor(tx, organizationId, resourceId, member);
        const existingMedia = await tx.resourceMedia.findMany({
          where: { organizationId, resourceId },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: { id: true, sortOrder: true },
        });
        if (existingMedia.length >= MAX_MEDIA_PER_RESOURCE) {
          throw new HTTPException(409, { message: `К ресурсу можно прикрепить не более ${MAX_MEDIA_PER_RESOURCE} изображений` });
        }
        const sortOrder = (existingMedia.at(-1)?.sortOrder ?? -1) + 1;
        const storageKey = await writeMediaFile(detected.ext, bytes);
        writtenKeys.push(storageKey);
        const row = await tx.resourceMedia.create({
          data: {
            organizationId,
            resourceId,
            fileName,
            mimeType: detected.mimeType,
            sizeBytes: bytes.byteLength,
            storageKey,
            sortOrder,
            createdById: userId,
          },
          select: { id: true, resourceId: true, fileName: true, mimeType: true, sizeBytes: true, sortOrder: true, createdAt: true },
        });
        return presentMedia(row);
      });
      if (writtenKeys.length > 1) {
        await deleteMediaFiles(writtenKeys.slice(0, -1));
      }
      return c.json(created, 201);
    } catch (error) {
      if (writtenKeys.length) await deleteMediaFiles(writtenKeys);
      throw error;
    }
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: `${basePath}/{resourceId}/media/{mediaId}`, summary: 'Получить изображение ресурса',
    request: { params: mediaParams },
    responses: {
      ...apiErrors,
      200: {
        description: 'Содержимое изображения',
        content: { 'image/*': { schema: z.any().openapi({ type: 'string', format: 'binary' }) } },
      },
    },
  }), async c => {
    const { organizationId, resourceId, mediaId } = c.req.valid('param');
    const media = await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, c.get('userId'));
      const row = await tx.resourceMedia.findFirst({
        where: { id: mediaId, organizationId, resourceId },
        select: { mimeType: true, storageKey: true },
      });
      if (!row) throw new HTTPException(404, { message: 'Изображение не найдено' });
      return row;
    });
    const bytes = await readMediaFile(media.storageKey);
    if (!bytes) throw new HTTPException(404, { message: 'Файл изображения отсутствует на сервере' });
    return c.body(new Uint8Array(bytes), 200, {
      'Content-Type': media.mimeType,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'inline',
    });
  });

  app.openapi(createRoute({
    ...scope, method: 'patch', path: `${basePath}/{resourceId}/media/{mediaId}`, summary: 'Сделать изображение обложкой ресурса',
    request: { params: mediaParams, body: { required: true, content: jsonContent(z.strictObject({ makeCover: z.literal(true) })) } },
    responses: { ...apiErrors, 200: { description: 'Обновлённый порядок изображений', content: jsonContent(z.array(mediaSchema)) } },
  }), async c => {
    const { organizationId, resourceId, mediaId } = c.req.valid('param');
    c.req.valid('json');
    const items = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      await requireResourceEditor(tx, organizationId, resourceId, member);
      const rows = await tx.resourceMedia.findMany({
        where: { organizationId, resourceId },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, resourceId: true, fileName: true, mimeType: true, sizeBytes: true, sortOrder: true, createdAt: true },
      });
      const target = rows.find(item => item.id === mediaId);
      if (!target) throw new HTTPException(404, { message: 'Изображение не найдено' });
      const reordered = [target, ...rows.filter(item => item.id !== mediaId)];
      const updated = [];
      for (let index = 0; index < reordered.length; index++) {
        const item = reordered[index];
        if (item.sortOrder !== index) {
          await tx.resourceMedia.update({ where: { id: item.id }, data: { sortOrder: index } });
        }
        updated.push(presentMedia({ ...item, sortOrder: index }));
      }
      return updated;
    });
    return c.json(items, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'delete', path: `${basePath}/{resourceId}/media/{mediaId}`, summary: 'Удалить изображение ресурса',
    request: { params: mediaParams },
    responses: { ...apiErrors, 204: { description: 'Изображение удалено' } },
  }), async c => {
    const { organizationId, resourceId, mediaId } = c.req.valid('param');
    const storageKey = await membershipTransaction(async tx => {
      const member = await requireMember(tx, organizationId, c.get('userId'));
      await requireResourceEditor(tx, organizationId, resourceId, member);
      const row = await tx.resourceMedia.findFirst({
        where: { id: mediaId, organizationId, resourceId },
        select: { id: true, storageKey: true },
      });
      if (!row) throw new HTTPException(404, { message: 'Изображение не найдено' });
      await tx.resourceMedia.delete({ where: { id: row.id } });
      return row.storageKey;
    });
    await deleteMediaFiles([storageKey]);
    return c.body(null, 204);
  });
}
