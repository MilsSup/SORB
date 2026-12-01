import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ApiApp } from '../auth.js';
import { Prisma } from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';
import {
  fromScheduleDto, resolveSchedule, scheduleInputSchema, scheduleSlotInputSchema, toScheduleDto,
} from '../lib/schedule.js';
import { membershipTransaction } from './transaction.js';

const scope = { tags: ['Organizations'], security: [{ bearerAuth: [] }] };
const path = '/organizations/{organizationId}';
const params = z.object({ organizationId: z.uuid() });
const role = z.enum(['OWNER', 'ADMIN', 'EMPLOYEE']);
const assignableRole = z.enum(['ADMIN', 'EMPLOYEE']);
const taxId = z.string().trim().regex(/^(?:[0-9]{10}|[0-9]{12})$/, 'ИНН должен содержать 10 или 12 цифр');
const timezone = z.string().trim().min(1).max(50).refine(value => {
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Укажите часовой пояс IANA');
const deadlineHours = z.number().int().min(1).max(720);
const organizationInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  inn: taxId.nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  timezone,
  description: z.string().trim().max(4000).nullable().optional(),
  discoverable: z.boolean().optional(),
  approvalDeadlineHours: deadlineHours.optional(),
  revisionDeadlineHours: deadlineHours.optional(),
});
const organizationSummary = z.object({ id: z.uuid(), name: z.string(), inn: z.string().nullable() });
const organization = organizationSummary.extend({
  city: z.string().nullable(),
  timezone: z.string(),
  description: z.string().nullable(),
  discoverable: z.boolean(),
  hasCustomSchedule: z.boolean(),
  approvalDeadlineHours: z.number().int(),
  revisionDeadlineHours: z.number().int(),
  role,
});
const scheduleResponse = z.object({
  timezone: z.string(),
  hasCustomSchedule: z.boolean(),
  intervals: z.array(scheduleSlotInputSchema),
});
const member = z.object({ userId: z.uuid(), name: z.string(), email: z.string(), role, createdAt: z.iso.datetime() });
const columns = {
  id: true,
  name: true,
  inn: true,
  city: true,
  timezone: true,
  description: true,
  discoverable: true,
  hasCustomSchedule: true,
  approvalDeadlineHours: true,
  revisionDeadlineHours: true,
} as const;

function json<S extends z.ZodType>(description: string, schema: S) {
  return { description, content: { 'application/json': { schema } } };
}

function body<S extends z.ZodType>(schema: S) {
  return { required: true, content: { 'application/json': { schema } } };
}

const error = z.object({ error: z.string() });
const authResponses = {
  400: json('Invalid input', error),
  401: json('Authentication required', error),
};
const memberResponses = { ...authResponses, 404: json('Organization unavailable or member not found', error) };
const ownerResponses = {
  ...memberResponses,
  403: json('Only the organization owner can perform this operation', error),
  409: json('The change conflicts with existing data', error),
};

async function requireOwner(tx: Prisma.TransactionClient, organizationId: string, userId: string) {
  const membership = await tx.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { role: true },
  });
  if (!membership) throw new HTTPException(404, { message: 'Организация недоступна' });
  if (membership.role !== 'OWNER') throw new HTTPException(403, { message: 'Требуются права владельца организации' });
}

function handleOrganizationConflict(cause: unknown): never {
  if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2002') {
    throw new HTTPException(409, { message: 'Название или ИНН уже используются другой организацией' });
  }
  throw cause;
}

export function registerOrganizations(app: ApiApp) {
  app.openapi(createRoute({
    ...scope, method: 'post', path: '/organizations', summary: 'Create an organization as its owner',
    request: { body: body(organizationInput) },
    responses: {
      ...authResponses, 201: json('Organization created', organization), 409: json('Name or INN already in use', error),
    },
  }), async c => {
    const input = c.req.valid('json');
    const userId = c.get('userId');
    const result = await prisma.organization.create({
      data: {
        ...input,
        memberships: { create: { userId, role: 'OWNER' } },
        owners: { create: { user: { connect: { id: userId } } } },
      },
      select: columns,
    }).catch(handleOrganizationConflict);
    return c.json({ ...result, role: 'OWNER' as const }, 201);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: '/organizations', summary: 'List my organizations and roles',
    responses: { 200: json('Organizations of the current user', z.array(organization)), 401: authResponses[401] },
  }), async c => {
    const memberships = await prisma.membership.findMany({
      where: { userId: c.get('userId') },
      select: { role: true, organization: { select: columns } },
      orderBy: [{ organization: { name: 'asc' } }, { organizationId: 'asc' }],
    });
    return c.json(memberships.map(({ organization, role }) => ({ ...organization, role })), 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: '/organizations/search', summary: 'Find discoverable organizations by name or INN',
    request: { query: z.object({ q: z.string().trim().min(3).max(200) }) },
    responses: { ...authResponses, 200: json('Up to five matches, exact matches first', z.array(organizationSummary)) },
  }), async c => {
    const { q } = c.req.valid('query');
    // strpos treats characters such as "%" and "_" literally even in partial searches.
    const matches = await prisma.$queryRaw<z.infer<typeof organizationSummary>[]>`
      SELECT public_id AS id, name, inn_number AS inn FROM company
      WHERE search AND (strpos(lower(name), lower(${q})) > 0 OR strpos(inn_number, ${q}) > 0)
      ORDER BY CASE WHEN lower(name) = lower(${q}) OR inn_number = ${q} THEN 0 ELSE 1 END, name, id
      LIMIT 5
    `;
    return c.json(matches, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path, summary: 'Open an organization as a member',
    request: { params }, responses: { ...memberResponses, 200: json('Organization with my role', organization) },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const membership = await prisma.membership.findUnique({
      where: { organizationId_userId: { organizationId, userId: c.get('userId') } },
      select: { role: true, organization: { select: columns } },
    });
    if (!membership) throw new HTTPException(404, { message: 'Организация недоступна' });
    return c.json({ ...membership.organization, role: membership.role }, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'patch', path, summary: 'Update organization settings as its owner',
    request: { params, body: body(organizationInput.partial().refine(value => Object.keys(value).length > 0)) },
    responses: { ...ownerResponses, 200: json('Updated organization', organization) },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const input = c.req.valid('json');
    const result = await membershipTransaction(async tx => {
      await requireOwner(tx, organizationId, c.get('userId'));
      return tx.organization.update({ where: { id: organizationId }, data: input, select: columns });
    }).catch(handleOrganizationConflict);
    return c.json({ ...result, role: 'OWNER' as const }, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: `${path}/schedule`, summary: 'Получить рабочий график организации',
    request: { params }, responses: { ...memberResponses, 200: json('График организации', scheduleResponse) },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const result = await membershipTransaction(async tx => {
      const membership = await tx.membership.findUnique({
        where: { organizationId_userId: { organizationId, userId: c.get('userId') } },
        select: { organization: { select: { timezone: true, hasCustomSchedule: true } } },
      });
      if (!membership) throw new HTTPException(404, { message: 'Организация недоступна' });
      const rows = membership.organization.hasCustomSchedule
        ? await tx.scheduleInterval.findMany({
            where: { organizationId, resourceId: null },
            select: { dayOfWeek: true, startMinute: true, endMinute: true },
          })
        : [];
      return {
        timezone: membership.organization.timezone,
        hasCustomSchedule: membership.organization.hasCustomSchedule,
        intervals: toScheduleDto(resolveSchedule(membership.organization.hasCustomSchedule, rows)),
      };
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'put', path: `${path}/schedule`, summary: 'Настроить рабочий график организации',
    request: { params, body: body(z.strictObject({ intervals: scheduleInputSchema })) },
    responses: { ...ownerResponses, 200: json('Обновлённый график организации', scheduleResponse) },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const { intervals } = c.req.valid('json');
    const slots = fromScheduleDto(intervals);
    const result = await membershipTransaction(async tx => {
      await requireOwner(tx, organizationId, c.get('userId'));
      const updated = await tx.organization.update({
        where: { id: organizationId },
        data: { hasCustomSchedule: true },
        select: { timezone: true, hasCustomSchedule: true },
      });
      await tx.scheduleInterval.deleteMany({ where: { organizationId, resourceId: null } });
      if (slots.length) {
        await tx.scheduleInterval.createMany({
          data: slots.map(slot => ({ organizationId, resourceId: null, ...slot })),
        });
      }
      return {
        timezone: updated.timezone,
        hasCustomSchedule: updated.hasCustomSchedule,
        intervals: toScheduleDto(slots),
      };
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'get', path: `${path}/members`, summary: 'List members of my organization',
    request: { params }, responses: { ...memberResponses, 200: json('Organization members', z.array(member)) },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const team = await prisma.organization.findFirst({
      where: { id: organizationId, memberships: { some: { userId: c.get('userId') } } },
      select: { memberships: {
        select: { userId: true, role: true, createdAt: true, user: { select: { name: true, email: true } } },
        orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
      } },
    });
    if (!team) throw new HTTPException(404, { message: 'Организация недоступна' });
    return c.json(team.memberships.map(({ userId, role, createdAt, user }) => ({
      userId, role, createdAt: createdAt.toISOString(), ...user,
    })), 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'patch', path: `${path}/members/{memberId}`, summary: 'Grant or revoke an administrator role',
    request: { params: params.extend({ memberId: z.uuid() }), body: body(z.strictObject({ role: assignableRole })) },
    responses: { ...ownerResponses, 200: json('Updated membership', z.object({ userId: z.uuid(), role })) },
  }), async c => {
    const { organizationId, memberId } = c.req.valid('param');
    const { role } = c.req.valid('json');
    const result = await membershipTransaction(async tx => {
      const userId = c.get('userId');
      await requireOwner(tx, organizationId, userId);
      if (userId.toLowerCase() === memberId.toLowerCase()) throw new HTTPException(409, { message: 'Владелец должен сохранить свою роль' });
      const updated = await tx.membership.updateMany({
        where: { organizationId, userId: memberId, role: { not: 'OWNER' } }, data: { role },
      });
      if (!updated.count) throw new HTTPException(404, { message: 'Участник не найден' });
      return { userId: memberId, role };
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'delete', path: `${path}/members/{memberId}`, summary: 'Исключить участника организации',
    request: {
      params: params.extend({ memberId: z.uuid() }),
      query: z.object({ transferToUserId: z.uuid().optional().openapi({ description: 'Владелец или администратор, принимающий будущие подтверждённые брони. При нескольких кандидатах выбор обязателен.' }) }),
    },
    responses: {
      ...memberResponses, 204: { description: 'Членство прекращено' },
      403: json('Недостаточно прав для исключения участника', error),
      409: json('Требуется уточнить брони или получателя, изменение членства невозможно', error),
    },
  }), async c => {
    const { organizationId, memberId } = c.req.valid('param');
    const { transferToUserId } = c.req.valid('query');
    const userId = c.get('userId');
    await membershipTransaction(async tx => {
      const actor = await tx.membership.findUnique({
        where: { organizationId_userId: { organizationId, userId } }, select: { role: true },
      });
      if (!actor) throw new HTTPException(404, { message: 'Организация недоступна' });
      if (actor.role === 'EMPLOYEE') throw new HTTPException(403, { message: 'Требуются права администратора' });
      const key = { organizationId_userId: { organizationId, userId: memberId } };
      const target = await tx.membership.findUnique({
        where: key, select: { role: true, user: { select: { email: true, legacyId: true } } },
      });
      if (!target) throw new HTTPException(404, { message: 'Участник не найден' });
      if (target.role === 'OWNER') throw new HTTPException(409, { message: 'Нельзя исключить владельца' });
      if (target.role === 'ADMIN' && actor.role !== 'OWNER') {
        throw new HTTPException(403, { message: 'Только владелец может исключить администратора' });
      }
      const now = new Date();
      // After a transfer the assignee is responsible, while the legacy author stays in history.
      const active = {
        cancelledAt: null,
        membershipCancelledAt: null,
        appliedAt: null,
        time_end: { gt: now },
        OR: [{ assignedUserId: memberId }, { assignedUserId: null, users: { id: memberId } }],
      };
      const blocker = await tx.booking.findFirst({
        where: { ...active, AND: [{ OR: [{ organizationId: null }, { organizationId, time_start: { lte: now } }] }] },
        select: { organizationId: true },
      });
      if (blocker) {
        throw new HTTPException(409, { message: blocker.organizationId === null
          ? 'Перед исключением нужно уточнить организацию для активной заявки участника'
          : 'Исключение возможно после окончания уже начавшегося бронирования' });
      }
      const future = await tx.booking.findMany({
        where: { ...active, organizationId, time_start: { gt: now } },
        select: {
          id: true,
          booking_approve: { orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 1, select: { is_aprove: true } },
        },
      });
      const confirmed: number[] = [];
      const unfinished: number[] = [];
      for (const booking of future) {
        if (booking.booking_approve[0]?.is_aprove === true) confirmed.push(booking.id);
        else unfinished.push(booking.id);
      }
      if (confirmed.length || transferToUserId) {
        const recipients = await tx.membership.findMany({
          where: { organizationId, role: { in: ['OWNER', 'ADMIN'] }, userId: { not: memberId, equals: transferToUserId } },
          select: { userId: true }, take: 2,
        });
        if (!recipients.length) throw new HTTPException(409, { message: 'Укажите действующего владельца или администратора организации для передачи бронирований' });
        if (recipients.length > 1) throw new HTTPException(409, { message: 'Выберите получателя бронирований в параметре transferToUserId' });
        if (confirmed.length) {
          await tx.booking.updateMany({
            where: { organizationId, id: { in: confirmed } }, data: { assignedUserId: recipients[0].userId },
          });
        }
      }
      if (unfinished.length) {
        await tx.booking.updateMany({
          where: { organizationId, id: { in: unfinished } }, data: { membershipCancelledAt: now },
        });
      }
      await tx.invitation.updateMany({
        where: { organizationId, email: target.user.email.toLowerCase(), acceptedAt: null, expiresAt: { gt: now } },
        data: { expiresAt: now },
      });
      await tx.joinRequest.updateMany({
        where: { organizationId, userId: memberId, status: 'PENDING' },
        data: { status: 'REJECTED', decidedById: userId, decidedAt: now },
      });
      await tx.resource_owner.deleteMany({
        where: { user_id: target.user.legacyId, resource: { organizationId } },
      });
      await tx.membership.delete({ where: key });
    });
    return c.body(null, 204);
  });
}
