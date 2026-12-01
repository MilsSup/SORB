import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { swaggerUI } from '@hono/swagger-ui';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { HTTPException } from 'hono/http-exception';
import { registerAuth, requireSession, type ApiEnv } from './auth.js';
import { config } from './config.js';
import { prisma } from './lib/prisma.js';
import { registerOrganizations } from './organizations/core.js';
import { registerJoining } from './organizations/join.js';
import { registerNotifications } from './notifications.js';
import { registerResources } from './resources.js';
import { registerBookings } from './bookings.js';

export function resolveCorsOrigin(corsOrigin: string, nodeEnv: string): string | string[] {
  if (nodeEnv !== 'development') return corsOrigin;
  const url = new URL(corsOrigin);
  const port = url.port ? `:${url.port}` : '';
  if (url.hostname === 'localhost') return [corsOrigin, `${url.protocol}//127.0.0.1${port}`];
  if (url.hostname === '127.0.0.1') return [corsOrigin, `${url.protocol}//localhost${port}`];
  return corsOrigin;
}

export function buildApp() {
  const app = new OpenAPIHono<ApiEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ error: result.error.issues[0]?.message ?? 'Некорректные данные' }, 400);
    },
  });
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    console.error('Unhandled API error', error);
    return c.json({ error: 'Внутренняя ошибка сервера' }, 500);
  });
  if (config.NODE_ENV !== 'test') app.use('*', logger());
  app.use('*', cors({ origin: resolveCorsOrigin(config.CORS_ORIGIN, config.NODE_ENV) }));
  registerAuth(app);
  app.use('/organizations/*', requireSession);
  registerOrganizations(app);
  registerJoining(app);
  registerNotifications(app);
  registerResources(app);
  registerBookings(app);

  app.openapi(createRoute({
    method: 'get',
    path: '/health',
    tags: ['System'],
    responses: {
      200: {
        description: 'API is running',
        content: { 'application/json': { schema: z.object({
          status: z.literal('ok'), service: z.literal('sorb-api'),
        }) } },
      },
    },
  }), (c) => c.json({ status: 'ok', service: 'sorb-api' } as const, 200));

  app.openapi(createRoute({
    method: 'get',
    path: '/ready',
    tags: ['System'],
    responses: {
      200: {
        description: 'PostgreSQL is available',
        content: { 'application/json': { schema: z.object({
          status: z.literal('ok'), database: z.literal('connected'),
        }) } },
      },
      503: {
        description: 'PostgreSQL is unavailable',
        content: { 'application/json': { schema: z.object({
          status: z.literal('unavailable'), database: z.literal('disconnected'),
        }) } },
      },
    },
  }), async (c) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return c.json({ status: 'ok', database: 'connected' } as const, 200);
    } catch (error) {
      if (config.NODE_ENV !== 'test') console.error('Database readiness check failed', error);
      return c.json({ status: 'unavailable', database: 'disconnected' } as const, 503);
    }
  });
  app.doc('/openapi.json', {
    openapi: '3.0.0',
    info: { title: 'SORB API', version: '0.1.0' },
  });
  app.get('/swagger', swaggerUI({ url: '/openapi.json' }));
  return app;
}
