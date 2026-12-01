import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { compare, hash } from 'bcryptjs';
import { createMiddleware } from 'hono/factory';
import { HTTPException } from 'hono/http-exception';
import { Prisma } from './generated/prisma/client.js';
import { prisma } from './lib/prisma.js';
import { hashToken, issueToken } from './lib/token.js';
import { membershipTransaction } from './organizations/transaction.js';

export type ApiEnv = { Variables: { userId: string; sessionHash: string } };
export type ApiApp = OpenAPIHono<ApiEnv>;

const sessionDuration = 24 * 60 * 60 * 1000;
const error = { 'application/json': { schema: z.object({ error: z.string() }) } };
// Use the same password verification path for missing accounts.
const missingAccountHash = '$2b$12$9wSgZ/wQVNKO.2vjTIolLul4cX1j6vAavrj60HJ8pB5B5Y/ezEafW';

const accountSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string(),
  emailVerifiedAt: z.iso.datetime().nullable(),
});

const sessionSchema = z.object({
  token: z.string(),
  expiresAt: z.iso.datetime(),
});

function presentAccount(user: { id: string; name: string; email: string; emailVerifiedAt: Date | null }) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    emailVerifiedAt: user.emailVerifiedAt?.toISOString() ?? null,
  };
}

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
      200: { description: 'Пользователь текущей сессии', content: { 'application/json': { schema: accountSchema } } },
      401: { description: 'Требуется вход', content: error },
    },
  }), async c => {
    const user = await prisma.user.findUnique({
      where: { id: c.get('userId') }, select: { id: true, name: true, email: true, emailVerifiedAt: true },
    });
    if (!user) throw new HTTPException(401, { message: 'Требуется действующая сессия' });
    return c.json(presentAccount(user), 200);
  });

  app.openapi(createRoute({
    method: 'post', path: '/auth/register', tags: ['Account'], summary: 'Зарегистрировать новую учётную запись',
    request: { body: { required: true, content: { 'application/json': { schema: z.strictObject({
      name: z.string().trim().min(1).max(120),
      email: z.string().trim().max(254).pipe(z.email()),
      password: z.string().min(8).max(1024),
    }) } } } },
    responses: {
      201: {
        description: 'Учётная запись создана и сессия открыта',
        content: { 'application/json': { schema: sessionSchema.extend({ user: accountSchema }) } },
      },
      400: { description: 'Некорректные данные', content: error },
      409: { description: 'Адрес электронной почты уже используется', content: error },
    },
  }), async c => {
    const { name, email, password } = c.req.valid('json');
    const normalizedEmail = email.toLowerCase();
    const passwordHash = await hash(password, 12);
    const token = issueToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + sessionDuration);

    try {
      const user = await membershipTransaction(async tx => {
        const existing = await tx.user.findFirst({
          where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
          select: { id: true },
        });
        if (existing) {
          throw new HTTPException(409, { message: 'Пользователь с таким адресом электронной почты уже зарегистрирован' });
        }
        const created = await tx.user.create({
          data: { email: normalizedEmail, name, passwordHash, emailVerifiedAt: null },
          select: { id: true, name: true, email: true, emailVerifiedAt: true },
        });
        await tx.session.create({ data: { tokenHash: hashToken(token), userId: created.id, expiresAt } });
        return created;
      });
      c.header('Cache-Control', 'no-store');
      return c.json({ token, expiresAt: expiresAt.toISOString(), user: presentAccount(user) }, 201);
    } catch (cause) {
      if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2002') {
        throw new HTTPException(409, { message: 'Пользователь с таким адресом электронной почты уже зарегистрирован' });
      }
      throw cause;
    }
  });

  app.openapi(createRoute({
    method: 'post', path: '/auth/login', tags: ['Account'], summary: 'Войти в существующую учётную запись',
    request: { body: { required: true, content: { 'application/json': { schema: z.strictObject({
      email: z.string().trim().max(254).pipe(z.email()), password: z.string().min(1).max(1024),
    }) } } } },
    responses: {
      200: { description: 'Сессия открыта', content: { 'application/json': { schema: sessionSchema } } },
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
    method: 'post', path: '/auth/verify-email', tags: ['Account'], summary: 'Подтвердить email шестизначным кодом',
    middleware: [requireSession] as const, security: [{ bearerAuth: [] }],
    request: { body: { required: true, content: { 'application/json': { schema: z.strictObject({
      code: z.string().trim().regex(/^\d{6}$/, 'Укажите 6-значный код подтверждения'),
    }) } } } },
    responses: {
      200: { description: 'Электронная почта подтверждена', content: { 'application/json': { schema: accountSchema } } },
      400: { description: 'Некорректный код', content: error },
      401: { description: 'Требуется вход', content: error },
    },
  }), async c => {
    c.req.valid('json');
    // Mail delivery is not connected yet: accept any valid 6-digit numeric code for the current user.
    const userId = c.get('userId');
    const existing = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, emailVerifiedAt: true },
    });
    if (!existing) throw new HTTPException(401, { message: 'Требуется действующая сессия' });
    const user = existing.emailVerifiedAt
      ? existing
      : await prisma.user.update({
          where: { id: userId },
          data: { emailVerifiedAt: new Date() },
          select: { id: true, name: true, email: true, emailVerifiedAt: true },
        });
    return c.json(presentAccount(user), 200);
  });

  app.openapi(createRoute({
    method: 'post', path: '/auth/verification-code/resend', tags: ['Account'], summary: 'Повторно запросить код подтверждения email',
    middleware: [requireSession] as const, security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Запрос кода принят', content: { 'application/json': { schema: z.object({
        sent: z.boolean(), delivery: z.literal('stub'),
      }) } } },
      401: { description: 'Требуется вход', content: error },
      409: { description: 'Почта уже подтверждена', content: error },
    },
  }), async c => {
    const user = await prisma.user.findUnique({
      where: { id: c.get('userId') },
      select: { emailVerifiedAt: true },
    });
    if (!user) throw new HTTPException(401, { message: 'Требуется действующая сессия' });
    if (user.emailVerifiedAt) throw new HTTPException(409, { message: 'Адрес электронной почты уже подтверждён' });
    return c.json({ sent: true, delivery: 'stub' as const }, 200);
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
