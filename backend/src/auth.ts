import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { compare } from 'bcryptjs';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { prisma } from './lib/prisma.js';
import { hashToken, issueToken } from './lib/token.js';

export type ApiEnv = { Variables: { userId: string; sessionHash: string } };
export type ApiApp = OpenAPIHono<ApiEnv>;

const sessionDuration = 24 * 60 * 60 * 1000;
const error = { 'application/json': { schema: z.object({ error: z.string() }) } };
// Use the same password verification path for missing accounts.
const missingAccountHash = '$2b$12$9wSgZ/wQVNKO.2vjTIolLul4cX1j6vAavrj60HJ8pB5B5Y/ezEafW';

export const requireSession = createMiddleware<ApiEnv>(async (c, next) => {
  const match = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(c.req.header('Authorization') ?? '');
  if (match) {
    const tokenHash = hashToken(match[1]);
    const session = await prisma.session.findFirst({
      where: { tokenHash, expiresAt: { gt: new Date() } }, select: { userId: true },
    });
    if (session) {
      c.set('userId', session.userId);
      c.set('sessionHash', tokenHash);
      c.header('Cache-Control', 'no-store');
      await next();
      return;
    }
  }
  c.header('WWW-Authenticate', 'Bearer');
  return c.json({ error: 'Требуется действующая сессия' }, 401);
});

export function registerAuth(app: ApiApp) {
  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', { type: 'http', scheme: 'bearer' });
  app.openapi(createRoute({
    method: 'get', path: '/auth/me', tags: ['Account'], summary: 'Получить текущего пользователя',
    middleware: [requireSession] as const, security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Пользователь текущей сессии', content: { 'application/json': { schema: z.object({
        id: z.uuid(), name: z.string(), email: z.string(),
      }) } } },
      401: { description: 'Требуется вход', content: error },
    },
  }), async c => {
    const user = await prisma.user.findUnique({
      where: { id: c.get('userId') }, select: { id: true, name: true, email: true },
    });
    if (!user) throw new HTTPException(401, { message: 'Требуется действующая сессия' });
    return c.json(user, 200);
  });
  app.openapi(createRoute({
    method: 'post', path: '/auth/login', tags: ['Account'], summary: 'Войти в существующую учётную запись',
    request: { body: { required: true, content: { 'application/json': { schema: z.strictObject({
      email: z.string().trim().max(254).pipe(z.email()), password: z.string().min(1).max(1024),
    }) } } } },
    responses: {
      200: { description: 'Сессия открыта', content: { 'application/json': { schema: z.object({
        token: z.string(), expiresAt: z.iso.datetime(),
      }) } } },
      400: { description: 'Некорректные данные', content: error },
      401: { description: 'Неверный адрес или пароль', content: error },
    },
  }), async c => {
    const { email, password } = c.req.valid('json');
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true, passwordHash: true },
    });
    const valid = await compare(password, user?.passwordHash ?? missingAccountHash);
    if (!valid || !user) throw new HTTPException(401, { message: 'Неверный адрес или пароль' });
    const token = issueToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + sessionDuration);
    await prisma.$transaction([
      prisma.session.deleteMany({ where: { userId: user.id, expiresAt: { lte: now } } }),
      prisma.session.create({ data: { tokenHash: hashToken(token), userId: user.id, expiresAt } }),
    ]);
    c.header('Cache-Control', 'no-store');
    return c.json({ token, expiresAt: expiresAt.toISOString() }, 200);
  });

  app.openapi(createRoute({
    method: 'post', path: '/auth/logout', tags: ['Account'], summary: 'Закрыть текущую сессию',
    middleware: [requireSession] as const, security: [{ bearerAuth: [] }],
    responses: {
      204: { description: 'Сессия закрыта' },
      401: { description: 'Требуется вход', content: error },
    },
  }), async c => {
    await prisma.session.deleteMany({ where: { tokenHash: c.get('sessionHash') } });
    return c.body(null, 204);
  });
}
