import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { Prisma } from './generated/prisma/client.js';

const db = vi.hoisted(() => ({
  session: { findFirst: vi.fn() }, membership: { findUnique: vi.fn() }, resource: { findMany: vi.fn() },
  booking: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  $queryRaw: vi.fn(), $transaction: vi.fn(),
}));
vi.mock('./lib/prisma.js', () => ({ prisma: db }));

const app = buildApp();
const organizationId = 'abcdef00-0000-4000-8000-000000000001';
const userId = '00000000-0000-4000-8000-000000000002';
const otherId = '00000000-0000-4000-8000-000000000003';
const requestId = '00000000-0000-4000-8000-000000000004';
const base = `/organizations/${organizationId}`;
const path = base + '/bookings';
const cancel = path + '/1/cancel';
const now = new Date('2028-01-04T05:00:00.000Z');
const startAt = '2028-01-06T08:00:00.000Z';
const endAt = '2028-01-06T09:00:00.000Z';
const input = { requestId, name: 'Запись интервью', resourceIds: [2, 1], startAt, endAt };
const resources = [{ id: 1, name: 'Студия', requiresApproval: false }, { id: 2, name: 'Камера', requiresApproval: false }];
const member = { userId, role: 'EMPLOYEE', user: { legacyId: 7 } };
const booking = {
  id: 1, name: input.name, organizationId, assignedUserId: userId, users: { id: userId, name: 'Анна' },
  time_start: new Date(startAt), time_end: new Date(endAt), description: null, created_at: now,
  cancelledAt: null, cancelledById: null, membershipCancelledAt: null, cancellationReason: null,
  booking_approve: [{ is_aprove: true }], booking_resource: resources.map(resource => ({ resource: { ...resource, organizationId } })),
};

function request(url: string, body?: unknown) {
  return app.request(url, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + 'A'.repeat(43), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  db.$transaction.mockImplementation((operation: (tx: typeof db) => Promise<unknown>) => operation(db));
  db.session.findFirst.mockResolvedValue({ userId });
  db.membership.findUnique.mockResolvedValue(member);
  db.$queryRaw.mockResolvedValue(resources);
  db.booking.findMany.mockResolvedValue([]);
  db.booking.findUnique.mockResolvedValue(null);
  db.booking.create.mockResolvedValue(booking);
});
afterEach(() => vi.useRealTimers());

it('replays the same request when the organization UUID uses uppercase letters', async () => {
  db.booking.findUnique.mockResolvedValue(booking);
  const response = await request('/organizations/' + organizationId.toUpperCase() + '/bookings', input);
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ id: booking.id });
  expect(db.booking.create).not.toHaveBeenCalled();
});

it.each([false, true])('creates all links atomically and records automatic or manual confirmation (manual=%s)', async manual => {
  db.$queryRaw.mockResolvedValue([resources[0], { ...resources[1], requiresApproval: manual }]);
  db.booking.create.mockResolvedValue({ ...booking, booking_approve: [{ is_aprove: manual ? null : true }] });
  const response = await request(path, input);
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({
    id: 1, author: booking.users, canCancel: true, resourceIds: [1, 2], status: manual ? 'pending' : 'confirmed',
  });
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  expect(db.$queryRaw.mock.calls[0]).toContain(organizationId);
  expect(db.booking.create).toHaveBeenCalledWith(expect.objectContaining({ data: {
    organizationId, user_id: 7, assignedUserId: userId, name: input.name, description: null, requestId,
    time_start: booking.time_start, time_end: booking.time_end,
    booking_resource: { create: [{ resource_id: 1 }, { resource_id: 2 }] },
    booking_approve: { create: { is_aprove: manual ? null : true } },
  } }));
});

it('checks a half-open interval and rejects an overlap without writing any part of the set', async () => {
  db.booking.findMany.mockResolvedValue([{ ...booking, booking_resource: [{ resource_id: 2 }] }]);
  const response = await request(path, input);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: expect.stringContaining('Камера') });
  expect(db.booking.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
    cancelledAt: null, membershipCancelledAt: null, time_start: { lt: booking.time_end }, time_end: { gt: booking.time_start },
    booking_resource: { some: { resource_id: { in: input.resourceIds } } },
  } }));
  expect(db.booking.create).not.toHaveBeenCalled();
});

it('holds a pending set until its approval deadline, then releases it', async () => {
  const pending = { ...booking, booking_approve: [], booking_resource: [{ resource_id: 1 }] };
  db.booking.findMany.mockResolvedValueOnce([pending]).mockResolvedValueOnce([{ ...pending, created_at: new Date('2028-01-03T05:00:00Z') }]);
  expect((await request(path, input)).status).toBe(409);
  expect((await request(path, input)).status).toBe(201);
});

it('hides another organization and rejects a set containing a resource outside this organization', async () => {
  db.membership.findUnique.mockResolvedValue(null);
  expect((await request(path)).status).toBe(404);
  expect((await request(base + '/resources')).status).toBe(404);
  expect((await request(path, input)).status).toBe(404);
  expect((await request(cancel, {})).status).toBe(404);
  expect(db.$queryRaw).not.toHaveBeenCalled();
  db.membership.findUnique.mockResolvedValue(member);
  db.$queryRaw.mockResolvedValue([resources[0]]);
  expect((await request(path, input)).status).toBe(404);
  expect(db.booking.create).not.toHaveBeenCalled();
});

it('returns the original row on retry, even after the original start, and rejects changed payloads or another author', async () => {
  db.booking.findUnique.mockResolvedValue(booking);
  vi.setSystemTime(Date.parse(endAt) + 1000);
  const retry = await request(path, { ...input, resourceIds: [1, 2] });
  expect(retry.status).toBe(201);
  expect(await retry.json()).toMatchObject({ id: 1, status: 'completed' });
  expect((await request(path, { ...input, name: 'Иная' })).status).toBe(409);
  db.booking.findUnique.mockResolvedValue({ ...booking, users: { id: otherId, name: 'Другой' } });
  expect((await request(path, input)).status).toBe(409);
  expect(db.booking.create).not.toHaveBeenCalled();
});

it('resolves a concurrent duplicate of the same request after the unique index rejects its insert', async () => {
  db.booking.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(booking);
  db.booking.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('duplicate key', { code: 'P2002', clientVersion: 'test' }));
  const retry = await request(path, input);
  expect(retry.status).toBe(201);
  expect(await retry.json()).toMatchObject({ id: 1 });
});

it.each([{ startAt: '2028-01-06T08:00:00' }, { resourceIds: [1, 1] }, { endAt: startAt }, { startAt: now.toISOString() }])(
  'rejects invalid booking inputs before inserting (%o)', async overrides => {
    expect((await request(path, { ...input, ...overrides })).status).toBe(400);
    expect(db.booking.create).not.toHaveBeenCalled();
  },
);

it('scopes list queries and returns only authorized resource details and derived cancellation reasons', async () => {
  db.resource.findMany.mockResolvedValue(resources);
  expect((await request(base + '/resources')).status).toBe(200);
  expect(db.resource.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId } }));
  db.booking.findMany.mockResolvedValue([{
    ...booking, booking_approve: [], created_at: new Date('2028-01-02T05:00:00Z'),
    booking_resource: [...booking.booking_resource, { resource: { id: 3, name: 'Чужой ресурс', organizationId: otherId } }],
  }]);
  const response = await request(path + '?from=' + startAt + '&to=' + endAt);
  expect(await response.json()).toMatchObject([{ resourceIds: [1, 2], status: 'cancelled', canCancel: false, cancellationReason: 'Истёк срок согласования' }]);
  expect(db.booking.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
    organizationId, time_start: { lt: booking.time_end }, time_end: { gt: booking.time_start },
  } }));
});

it('records the author and reason of cancellation once and returns them on a repeated cancellation', async () => {
  const cancelled = { ...booking, cancelledAt: now, cancelledById: userId, cancellationReason: 'Отмена съёмки' };
  db.booking.findFirst.mockResolvedValueOnce(booking).mockResolvedValueOnce(cancelled);
  db.booking.update.mockResolvedValue(cancelled);
  for (const reason of ['Отмена съёмки', 'Повторный запрос']) {
    const response = await request(cancel, { reason });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'cancelled', canCancel: false, cancelledById: userId, cancelledAt: now.toISOString(), cancellationReason: 'Отмена съёмки',
    });
  }
  expect(db.booking.update).toHaveBeenCalledTimes(1);
  expect(db.booking.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1, organizationId } }));
});

it('restricts cancellation to people with booking rights and refuses completed bookings', async () => {
  db.booking.findFirst.mockResolvedValue({ ...booking, users: { id: otherId }, assignedUserId: otherId });
  expect((await request(cancel, {})).status).toBe(403);
  db.membership.findUnique.mockResolvedValue({ ...member, role: 'ADMIN' });
  db.booking.update.mockResolvedValue({ ...booking, cancelledAt: now, cancelledById: userId });
  expect((await request(cancel, {})).status).toBe(200);
  vi.setSystemTime(Date.parse(endAt));
  expect((await request(cancel, {})).status).toBe(409);
  expect(db.booking.update).toHaveBeenCalledTimes(1);
});
