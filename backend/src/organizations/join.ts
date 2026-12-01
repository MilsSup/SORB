import { randomUUID } from 'node:crypto';
import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ApiApp } from '../auth.js';
import type { Prisma } from '../generated/prisma/client.js';
import { hashToken, issueToken } from '../lib/token.js';
import { notifyUsers } from '../notifications.js';
import { membershipTransaction } from './transaction.js';

const organizationParam = z.object({ organizationId: z.uuid() });
const decisionParam = organizationParam.extend({ requestId: z.uuid() });
const status = z.enum(['PENDING', 'APPROVED', 'REJECTED']);
const requestSchema = z.object({
  id: z.uuid(), organizationId: z.uuid(), userId: z.uuid(), status,
  createdAt: z.iso.datetime(), decidedAt: z.iso.datetime().nullable(), decidedById: z.uuid().nullable(),
});
const applicant = z.object({ id: z.uuid(), name: z.string(), email: z.string() });
const invitationSchema = z.object({
  id: z.uuid(), organizationId: z.uuid(), email: z.string(), token: z.string(), expiresAt: z.iso.datetime(),
});
const membershipSchema = z.object({
  organizationId: z.uuid(), userId: z.uuid(), role: z.enum(['OWNER', 'ADMIN', 'EMPLOYEE']),
});
const errorSchema = z.object({ error: z.string() });
const json = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });
const secured = { tags: ['Organizations'], security: [{ bearerAuth: [] }] };
const errors = {
  400: { description: 'Некорректные данные', content: json(errorSchema) },
  401: { description: 'Требуется вход', content: json(errorSchema) },
  403: { description: 'Недостаточно прав', content: json(errorSchema) },
  404: { description: 'Объект не найден или недоступен', content: json(errorSchema) },
  409: { description: 'Операция конфликтует с текущим состоянием', content: json(errorSchema) },
};

function fail(statusCode: 403 | 404 | 409, message: string): never {
  throw new HTTPException(statusCode, { message });
}

async function requireManager(tx: Prisma.TransactionClient, organizationId: string, userId: string) {
  const membership = await tx.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } }, select: { role: true },
  });
  if (!membership) fail(404, 'Организация не найдена.');
  if (membership.role !== 'OWNER' && membership.role !== 'ADMIN') {
    fail(403, 'Управлять вступлением могут владелец и администраторы организации.');
  }
}

const requestSelect = {
  id: true, organizationId: true, userId: true, status: true, createdAt: true,
  decidedAt: true, decidedById: true,
} as const;
type JoinRequest = Prisma.JoinRequestGetPayload<{ select: typeof requestSelect }>;
function presentRequest(request: JoinRequest) {
  return { ...request, createdAt: request.createdAt.toISOString(), decidedAt: request.decidedAt?.toISOString() ?? null };
}

export function registerJoining(app: ApiApp) {
  app.openapi(createRoute({
    ...secured, method: 'post', path: '/organizations/{organizationId}/join-requests',
    summary: 'Подать заявку в доступную для поиска организацию',
    request: { params: organizationParam },
    responses: { 201: { description: 'Заявка подана', content: json(requestSchema) }, ...errors },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const userId = c.get('userId');
    const request = await membershipTransaction(async tx => {
      const organization = await tx.organization.findFirst({ where: { id: organizationId, discoverable: true }, select: { id: true } });
      if (!organization) fail(404, 'Организация не найдена.');
      const key = { organizationId, userId };
      if (await tx.membership.findUnique({ where: { organizationId_userId: key }, select: { userId: true } })) {
        fail(409, 'Вы уже состоите в организации.');
      }
      const id = randomUUID();
      // Resubmission gets a fresh ID so decisions targeting an old application cannot approve it.
      const reopened = await tx.joinRequest.updateMany({
        where: { ...key, status: { not: 'PENDING' } },
        data: { id, status: 'PENDING', createdAt: new Date(), decidedAt: null, decidedById: null },
      });
      if (!reopened.count) {
        const inserted = await tx.joinRequest.createMany({ data: { id, ...key }, skipDuplicates: true });
        if (!inserted.count) fail(409, 'Заявка уже ожидает решения.');
      }
      const managers = await tx.membership.findMany({
        where: { organizationId, role: { in: ['OWNER', 'ADMIN'] } },
        select: { userId: true },
      });
      await notifyUsers(tx, {
        organizationId,
        userIds: managers.map(m => m.userId),
        type: 'join_request_created',
        title: 'Новая заявка на вступление',
        body: 'Пользователь подал заявку на вступление в организацию.',
      });
      return tx.joinRequest.findUniqueOrThrow({ where: { id }, select: requestSelect });
    });
    return c.json(presentRequest(request), 201);
  });

  app.openapi(createRoute({
    ...secured, method: 'get', path: '/organizations/{organizationId}/join-requests',
    summary: 'Посмотреть ожидающие решения заявки',
    request: { params: organizationParam },
    responses: { 200: { description: 'Заявки', content: json(z.array(requestSchema.extend({ user: applicant }))) }, ...errors },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const rows = await membershipTransaction(async tx => {
      await requireManager(tx, organizationId, c.get('userId'));
      return tx.joinRequest.findMany({
        where: { organizationId, status: 'PENDING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { ...requestSelect, user: { select: { id: true, name: true, email: true } } },
      });
    });
    return c.json(rows.map(({ user, ...row }) => ({ ...presentRequest(row), user })), 200);
  });

  app.openapi(createRoute({
    ...secured, method: 'post', path: '/organizations/{organizationId}/join-requests/{requestId}/decision',
    summary: 'Одобрить или отклонить заявку',
    request: {
      params: decisionParam,
      body: { required: true, content: json(z.object({ decision: z.enum(['APPROVED', 'REJECTED']) }).strict()) },
    },
    responses: { 200: { description: 'Решение принято', content: json(requestSchema) }, ...errors },
  }), async c => {
    const { organizationId, requestId } = c.req.valid('param');
    const { decision } = c.req.valid('json');
    const userId = c.get('userId');
    const request = await membershipTransaction(async tx => {
      await requireManager(tx, organizationId, userId);
      const row = await tx.joinRequest.findFirst({ where: { id: requestId, organizationId }, select: requestSelect });
      if (!row) fail(404, 'Заявка не найдена.');
      if (row.status !== 'PENDING') fail(409, 'По заявке уже принято решение.');
      const updated = await tx.joinRequest.update({
        where: { id: row.id }, data: { status: decision, decidedAt: new Date(), decidedById: userId }, select: requestSelect,
      });
      if (decision === 'APPROVED') {
        await tx.membership.createMany({ data: { organizationId, userId: row.userId, role: 'EMPLOYEE' }, skipDuplicates: true });
      }
      await notifyUsers(tx, {
        organizationId,
        userIds: [row.userId],
        type: 'join_request_decided',
        title: decision === 'APPROVED' ? 'Заявка на вступление одобрена' : 'Заявка на вступление отклонена',
        body: decision === 'APPROVED'
          ? 'Вы приняты в организацию в роли сотрудника.'
          : 'Администратор отклонил вашу заявку на вступление.',
      });
      return updated;
    });
    return c.json(presentRequest(request), 200);
  });

  app.openapi(createRoute({
    ...secured, method: 'post', path: '/organizations/{organizationId}/invitations',
    summary: 'Создать персональное приглашение сотрудника',
    description: 'Передайте получателю выданный токен. Приглашение действует семь дней.',
    request: {
      params: organizationParam,
      body: { required: true, content: json(z.object({ email: z.string().trim().max(254).pipe(z.email()) }).strict()) },
    },
    responses: { 201: { description: 'Приглашение создано', content: json(invitationSchema) }, ...errors },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const email = c.req.valid('json').email.toLowerCase();
    const userId = c.get('userId');
    const token = issueToken();
    const invitation = await membershipTransaction(async tx => {
      await requireManager(tx, organizationId, userId);
      const member = await tx.membership.findFirst({
        where: { organizationId, user: { email: { equals: email, mode: 'insensitive' } } }, select: { userId: true },
      });
      if (member) fail(409, 'Пользователь уже состоит в организации.');
      return tx.invitation.create({
        data: {
          organizationId, email, createdById: userId, tokenHash: hashToken(token),
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
        select: { id: true, organizationId: true, email: true, expiresAt: true },
      });
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ ...invitation, token, expiresAt: invitation.expiresAt.toISOString() }, 201);
  });

  app.openapi(createRoute({
    ...secured, method: 'post', path: '/organizations/invitations/accept',
    summary: 'Принять приглашение на подтверждённый email',
    request: { body: { required: true, content: json(z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict()) } },
    responses: { 200: { description: 'Членство в организации', content: json(membershipSchema) }, ...errors },
  }), async c => {
    const userId = c.get('userId');
    const tokenHash = hashToken(c.req.valid('json').token);
    const member = await membershipTransaction(async tx => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true } });
      if (!user?.emailVerifiedAt) fail(403, 'Подтвердите адрес электронной почты.');
      const now = new Date();
      const invitation = await tx.invitation.findFirst({
        where: { tokenHash, email: user.email.toLowerCase(), acceptedAt: null, expiresAt: { gt: now } },
        select: { id: true, organizationId: true, createdById: true },
      });
      if (!invitation) fail(404, 'Приглашение недоступно.');
      const organizationId = invitation.organizationId;
      await tx.invitation.update({ where: { id: invitation.id }, data: { acceptedAt: now } });
      await tx.membership.createMany({ data: { organizationId, userId, role: 'EMPLOYEE' }, skipDuplicates: true });
      // An invitation satisfies a pending application without an administrator's decision.
      await tx.joinRequest.updateMany({
        where: { organizationId, userId, status: 'PENDING' }, data: { status: 'APPROVED', decidedAt: now, decidedById: null },
      });
      await notifyUsers(tx, {
        organizationId,
        userIds: [invitation.createdById],
        type: 'invitation_accepted',
        title: 'Приглашение принято',
        body: `Пользователь ${user.email} присоединился к организации по приглашению.`,
      });
      return tx.membership.findUniqueOrThrow({
        where: { organizationId_userId: { organizationId, userId } }, select: { organizationId: true, userId: true, role: true },
      });
    });
    return c.json(member, 200);
  });
}
