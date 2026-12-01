import { beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { Prisma } from '../generated/prisma/client.js';

const db = vi.hoisted(() => ({
  session: { findFirst: vi.fn() },
  membership: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  organization: { create: vi.fn(), update: vi.fn(), findFirst: vi.fn() },
  scheduleInterval: { findMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({ prisma: db }));

const app = buildApp();
const userId = '00000000-0000-4000-8000-000000000001';
const orgId = '00000000-0000-4000-8000-000000000002';
const memberId = '00000000-0000-4000-8000-000000000003';
const org = {
  id: orgId,
  name: 'Медиацентр',
  inn: null,
  city: null,
  timezone: 'Asia/Barnaul',
  description: null,
  discoverable: false,
  hasCustomSchedule: false,
  approvalDeadlineHours: 24,
  revisionDeadlineHours: 24,
};
const token = 'A'.repeat(43);

function request(path: string, method = 'GET', payload?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  db.session.findFirst.mockResolvedValue({ userId });
  db.$transaction.mockImplementation((work: (client: typeof db) => Promise<unknown>) => work(db));
});

it('creates the organization and the authenticated owner in the same write', async () => {
  db.organization.create.mockResolvedValue(org);
  const response = await request('/organizations', 'POST', { name: ' Медиацентр ', timezone: 'Asia/Barnaul' });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ ...org, role: 'OWNER' });
  expect(db.organization.create).toHaveBeenCalledWith(expect.objectContaining({
    data: {
      name: 'Медиацентр', timezone: 'Asia/Barnaul',
      memberships: { create: { userId, role: 'OWNER' } }, owners: { create: { user: { connect: { id: userId } } } },
    },
  }));
});

it.each([
  { name: 'Медиацентр', timezone: 'Mars/Barnaul' },
  { name: 'Медиацентр', timezone: 'UTC', inn: '123' },
  { name: 'Медиацентр', timezone: 'UTC', userId: memberId },
  { name: 'Медиацентр', timezone: 'UTC', role: 'OWNER' },
])('rejects invalid organization input before creating a record', async payload => {
  const response = await request('/organizations', 'POST', payload);
  expect(response.status).toBe(400);
  expect(db.organization.create).not.toHaveBeenCalled();
});

it('returns a conflict for an INN already in use', async () => {
  db.organization.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002', clientVersion: 'test',
  }));
  const response = await request('/organizations', 'POST', { name: 'Медиацентр', timezone: 'UTC', inn: '0123456789' });
  expect(response.status).toBe(409);
});

it('lists the current user’s memberships with each organization’s own role', async () => {
  const another = { ...org, id: '00000000-0000-4000-8000-000000000011', name: 'Учебный центр' };
  db.membership.findMany.mockResolvedValue([{ organization: org, role: 'OWNER' }, { organization: another, role: 'EMPLOYEE' }]);
  const response = await request('/organizations');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([{ ...org, role: 'OWNER' }, { ...another, role: 'EMPLOYEE' }]);
  expect(db.membership.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId } }));
});

it('requires three search characters even after trimming', async () => {
  const response = await request('/organizations/search?q=%20ab');
  expect(response.status).toBe(400);
  expect(db.$queryRaw).not.toHaveBeenCalled();
});

it('dispatches a valid search to the search route and returns public fields', async () => {
  const found = [{ id: orgId, name: 'Медиацентр', inn: null }];
  db.$queryRaw.mockResolvedValue(found);
  const response = await request('/organizations/search?q=' + encodeURIComponent('Мед'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(found);
  expect(db.membership.findUnique).not.toHaveBeenCalled();
});

it('hides an organization and its members from a nonmember', async () => {
  db.membership.findUnique.mockResolvedValue(null);
  db.organization.findFirst.mockResolvedValue(null);
  expect((await request(`/organizations/${orgId}`)).status).toBe(404);
  expect(db.membership.findUnique).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId_userId: { organizationId: orgId, userId } },
  }));
  expect((await request(`/organizations/${orgId}/members`)).status).toBe(404);
  expect(db.organization.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: orgId, memberships: { some: { userId } } },
  }));
});

it('returns the member roster, including only displayed user fields', async () => {
  const createdAt = new Date('2026-11-25T00:00:00.000Z');
  const user = { name: 'Участник', email: 'member@example.com' };
  db.organization.findFirst.mockResolvedValue({ memberships: [{ userId, role: 'EMPLOYEE', createdAt, user }] });
  const response = await request(`/organizations/${orgId}/members`);
  expect(await response.json()).toEqual([{ ...user, userId, role: 'EMPLOYEE', createdAt: createdAt.toISOString() }]);
  expect(db.organization.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    select: { memberships: expect.objectContaining({
      select: { userId: true, role: true, createdAt: true, user: { select: { name: true, email: true } } },
    }) },
  }));
});

it('allows an owner to make the organization private and remove its INN', async () => {
  db.membership.findUnique.mockResolvedValue({ role: 'OWNER' });
  db.organization.update.mockResolvedValue(org);
  const input = { discoverable: false, inn: null };
  const response = await request(`/organizations/${orgId}`, 'PATCH', input);
  expect(response.status).toBe(200);
  expect(db.organization.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: orgId }, data: input }));
});

it.each([['ADMIN', 403], ['EMPLOYEE', 403], [null, 404]] as const)(
  'rejects settings or role changes for local role %s', async (role, expectedStatus) => {
    db.membership.findUnique.mockResolvedValue(role ? { role } : null);
    expect((await request(`/organizations/${orgId}`, 'PATCH', { discoverable: true })).status).toBe(expectedStatus);
    expect((await request(`/organizations/${orgId}/members/${memberId}`, 'PATCH', { role: 'ADMIN' })).status).toBe(expectedStatus);
    expect(db.membership.updateMany).not.toHaveBeenCalled();
    expect(db.organization.update).not.toHaveBeenCalled();
  },
);

it('limits an administrator appointment to an existing membership in the same organization', async () => {
  db.membership.findUnique.mockResolvedValue({ role: 'OWNER' });
  db.membership.updateMany.mockResolvedValue({ count: 1 });
  const route = `/organizations/${orgId}/members/${memberId}`;
  const response = await request(route, 'PATCH', { role: 'ADMIN' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ userId: memberId, role: 'ADMIN' });
  expect(db.membership.updateMany).toHaveBeenCalledWith({
    where: { organizationId: orgId, userId: memberId, role: { not: 'OWNER' } }, data: { role: 'ADMIN' },
  });
  db.membership.updateMany.mockResolvedValue({ count: 0 });
  expect((await request(route, 'PATCH', { role: 'ADMIN' })).status).toBe(404);
});

it('preserves the owner role and rejects a second owner', async () => {
  db.membership.findUnique.mockResolvedValue({ role: 'OWNER' });
  expect((await request(`/organizations/${orgId}/members/${userId}`, 'PATCH', { role: 'EMPLOYEE' })).status).toBe(409);
  expect((await request(`/organizations/${orgId}/members/${memberId}`, 'PATCH', { role: 'OWNER' })).status).toBe(400);
  expect(db.membership.updateMany).not.toHaveBeenCalled();
});

it('returns default organization schedule and lets the owner customize working hours', async () => {
  db.membership.findUnique.mockResolvedValue({ organization: { timezone: 'Asia/Barnaul', hasCustomSchedule: false } });
  const getRes = await request(`/organizations/${orgId}/schedule`);
  expect(getRes.status).toBe(200);
  expect(await getRes.json()).toEqual({
    timezone: 'Asia/Barnaul',
    hasCustomSchedule: false,
    intervals: [0, 1, 2, 3, 4].map(dayOfWeek => ({ dayOfWeek, startTime: '09:00', endTime: '19:00' })),
  });

  db.membership.findUnique.mockResolvedValue({ role: 'OWNER' });
  db.organization.update.mockResolvedValue({ timezone: 'Asia/Barnaul', hasCustomSchedule: true });
  const putRes = await request(`/organizations/${orgId}/schedule`, 'PUT', {
    intervals: [{ dayOfWeek: 0, startTime: '10:00', endTime: '18:00' }],
  });
  expect(putRes.status).toBe(200);
  expect(await putRes.json()).toEqual({
    timezone: 'Asia/Barnaul',
    hasCustomSchedule: true,
    intervals: [{ dayOfWeek: 0, startTime: '10:00', endTime: '18:00' }],
  });
  expect(db.scheduleInterval.deleteMany).toHaveBeenCalledWith({ where: { organizationId: orgId, resourceId: null } });
  expect(db.scheduleInterval.createMany).toHaveBeenCalledWith({
    data: [{ organizationId: orgId, resourceId: null, dayOfWeek: 0, startMinute: 600, endMinute: 1080 }],
  });
});

it('rejects overlapping intervals when updating organization schedule', async () => {
  const res = await request(`/organizations/${orgId}/schedule`, 'PUT', {
    intervals: [
      { dayOfWeek: 0, startTime: '09:00', endTime: '14:00' },
      { dayOfWeek: 0, startTime: '13:00', endTime: '18:00' },
    ],
  });
  expect(res.status).toBe(400);
  expect(db.organization.update).not.toHaveBeenCalled();
});
