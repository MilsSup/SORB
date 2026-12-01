import { createRoute, z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { ApiApp } from './auth.js';
import type { NotificationType } from './generated/prisma/enums.js';
import { apiErrors, jsonContent, requireMember, type Tx } from './lib/org-access.js';
import { membershipTransaction } from './organizations/transaction.js';

const scope = { tags: ['Notifications'], security: [{ bearerAuth: [] }] };
const orgParams = z.object({ organizationId: z.uuid().transform(value => value.toLowerCase()) });
const itemParams = orgParams.extend({ notificationId: z.uuid().transform(value => value.toLowerCase()) });
const instant = z.iso.datetime({ offset: true });

const notificationSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  bookingId: z.number().int().nullable(),
  readAt: instant.nullable(),
  createdAt: instant,
});

export async function notifyUsers(
  tx: Tx,
  params: {
    organizationId: string;
    userIds: string[];
    type: NotificationType;
    title: string;
    body: string;
    bookingId?: number | null;
  },
) {
  const unique = [...new Set(params.userIds.filter((id): id is string => Boolean(id)).map(id => id.toLowerCase()))];
  if (!unique.length) return;
  await tx.notification.createMany({
    data: unique.map(userId => ({
      organizationId: params.organizationId,
      userId,
      type: params.type,
      title: params.title.slice(0, 200),
      body: params.body.slice(0, 1000),
      bookingId: params.bookingId ?? null,
    })),
  });
}

export async function findResourceApproverIds(tx: Tx, organizationId: string, resourceIds: number[]): Promise<string[]> {
  if (!resourceIds.length) return [];
  const owners = await tx.resource_owner.findMany({
    where: { resource_id: { in: resourceIds }, resource: { organizationId } },
    select: { resource_id: true, users: { select: { id: true } } },
  });
  const byResource = new Map<number, string[]>();
  for (const row of owners) {
    const list = byResource.get(row.resource_id) ?? [];
    list.push(row.users.id);
    byResource.set(row.resource_id, list);
  }
  const recipients = new Set<string>();
  let needsManagerFallback = false;
  for (const resourceId of resourceIds) {
    const list = byResource.get(resourceId);
    if (list?.length) list.forEach(id => recipients.add(id));
    else needsManagerFallback = true;
  }
  if (needsManagerFallback) {
    const managers = await tx.membership.findMany({
      where: { organizationId, role: { in: ['OWNER', 'ADMIN'] } },
      select: { userId: true },
    });
    managers.forEach(m => recipients.add(m.userId));
  }
  return [...recipients];
}

export function registerNotifications(app: ApiApp) {
  app.openapi(createRoute({
    ...scope, method: 'get', path: '/organizations/{organizationId}/notifications', summary: 'Уведомления пользователя в организации',
    request: { params: orgParams },
    responses: {
      ...apiErrors,
      200: {
        description: 'Список уведомлений',
        content: jsonContent(z.object({ unreadCount: z.number().int(), items: z.array(notificationSchema) })),
      },
    },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const userId = c.get('userId');
    const result = await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, userId);
      const [unreadCount, rows] = await Promise.all([
        tx.notification.count({ where: { organizationId, userId, readAt: null } }),
        tx.notification.findMany({
          where: { organizationId, userId },
          orderBy: [{ createdAt: 'desc' }],
          take: 100,
        }),
      ]);
      return {
        unreadCount,
        items: rows.map(row => ({
          id: row.id,
          type: row.type,
          title: row.title,
          body: row.body,
          bookingId: row.bookingId,
          readAt: row.readAt?.toISOString() ?? null,
          createdAt: row.createdAt.toISOString(),
        })),
      };
    });
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: '/organizations/{organizationId}/notifications/{notificationId}/read', summary: 'Отметить уведомление прочитанным',
    request: { params: itemParams },
    responses: { ...apiErrors, 204: { description: 'Отмечено прочитанным' } },
  }), async c => {
    const { organizationId, notificationId } = c.req.valid('param');
    const userId = c.get('userId');
    await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, userId);
      const updated = await tx.notification.updateMany({
        where: { id: notificationId, organizationId, userId, readAt: null },
        data: { readAt: new Date() },
      });
      if (!updated.count) {
        const exists = await tx.notification.findFirst({ where: { id: notificationId, organizationId, userId }, select: { id: true } });
        if (!exists) throw new HTTPException(404, { message: 'Уведомление не найдено' });
      }
    });
    return c.body(null, 204);
  });

  app.openapi(createRoute({
    ...scope, method: 'post', path: '/organizations/{organizationId}/notifications/read-all', summary: 'Отметить все уведомления прочитанными',
    request: { params: orgParams },
    responses: { ...apiErrors, 204: { description: 'Все уведомления отмечены прочитанными' } },
  }), async c => {
    const { organizationId } = c.req.valid('param');
    const userId = c.get('userId');
    await membershipTransaction(async tx => {
      await requireMember(tx, organizationId, userId);
      await tx.notification.updateMany({
        where: { organizationId, userId, readAt: null },
        data: { readAt: new Date() },
      });
    });
    return c.body(null, 204);
  });
}
