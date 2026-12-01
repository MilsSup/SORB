import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { expireOverdueBookings } from './lib/deadlines.js';

const db = vi.hoisted(() => ({
  session: { findFirst: vi.fn() },
  membership: { findUnique: vi.fn(), findMany: vi.fn() },
  organization: { findUnique: vi.fn() },
  scheduleInterval: { findMany: vi.fn() },
  resourceException: { findMany: vi.fn() },
  resource_owner: { findMany: vi.fn(), findFirst: vi.fn() },
  booking: {
    findMany: vi.fn(), findUnique: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(),
  },
  booking_resource: { updateMany: vi.fn(), deleteMany: vi.fn(), createMany: vi.fn() },
  bookingDecision: { create: vi.fn(), createMany: vi.fn(), findMany: vi.fn() },
  notification: { createMany: vi.fn(), count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));
vi.mock('./lib/prisma.js', () => ({ prisma: db }));

const app = buildApp();
const orgId = 'abcdef00-0000-4000-8000-000000000001';
const authorId = '00000000-0000-4000-8000-000000000002';
const respId = '00000000-0000-4000-8000-000000000003';
const otherId = '00000000-0000-4000-8000-000000000004';
const now = new Date('2028-01-04T05:00:00.000Z');
const start = new Date('2028-01-06T08:00:00.000Z');
const end = new Date('2028-01-06T09:00:00.000Z');
const token = 'A'.repeat(43);

function req(path: string, method = 'GET', body?: unknown) {
  return app.request(`/organizations/${orgId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function makeBookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    name: 'Съёмка',
    description: null,
    organizationId: orgId,
    assignedUserId: authorId,
    cancelledById: null,
    cancellationReason: null,
    time_start: start,
    time_end: end,
    created_at: now,
    cancelledAt: null,
    membershipCancelledAt: null,
    needsRevision: false,
    approvalDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
    revisionDeadlineAt: null,
    appliedAt: null,
    targetBookingId: null,
    version: 1,
    users: { id: authorId, name: 'Автор' },
    pendingEdits: [],
    booking_approve: [{ is_aprove: null }],
    booking_resource: [
      {
        approvalStatus: 'approved',
        isAutomatic: true,
        decidedAt: now,
        decisionComment: null,
        decidedBy: null,
        resource: { id: 1, name: 'Циклорама', organizationId: orgId, requiresApproval: false },
      },
      {
        approvalStatus: 'pending',
        isAutomatic: false,
        decidedAt: null,
        decisionComment: null,
        decidedBy: null,
        resource: { id: 2, name: 'Камера', organizationId: orgId, requiresApproval: true },
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  db.$transaction.mockImplementation((op: (tx: typeof db) => Promise<unknown>) => op(db));
  db.session.findFirst.mockResolvedValue({ userId: respId });
  db.membership.findUnique.mockResolvedValue({ userId: respId, role: 'EMPLOYEE', user: { legacyId: 5 } });
  db.membership.findMany.mockResolvedValue([]);
  db.organization.findUnique.mockResolvedValue({
    timezone: 'Asia/Barnaul', hasCustomSchedule: false, approvalDeadlineHours: 24, revisionDeadlineHours: 24, schedules: [],
  });
  db.scheduleInterval.findMany.mockResolvedValue([]);
  db.resourceException.findMany.mockResolvedValue([]);
  db.resource_owner.findMany.mockResolvedValue([]);
  db.booking.findMany.mockResolvedValue([]);
});

afterEach(() => vi.useRealTimers());

it('rejects a decision from an unrelated employee, then approves and confirms when the last resource is approved', async () => {
  db.booking.findFirst.mockResolvedValue(makeBookingRow());
  db.resource_owner.findFirst.mockResolvedValue(null);
  expect((await req('/bookings/10/resources/2/decision', 'POST', { decision: 'APPROVED' })).status).toBe(403);

  db.resource_owner.findFirst.mockResolvedValue({ id: 1 });
  const confirmedRow = makeBookingRow({
    booking_approve: [{ is_aprove: true }],
    booking_resource: [
      makeBookingRow().booking_resource[0],
      {
        ...makeBookingRow().booking_resource[1],
        approvalStatus: 'approved',
        decidedAt: now,
        decidedBy: { id: respId, name: 'Ответственный' },
      },
    ],
  });
  db.booking.update.mockResolvedValue(confirmedRow);

  const res = await req('/bookings/10/resources/2/decision', 'POST', { decision: 'APPROVED', comment: 'Готово' });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: 10, status: 'confirmed' });
  expect(db.bookingDecision.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ bookingId: 10, resourceId: 2, decision: 'approved', isAutomatic: false, actorId: respId }),
  }));
  expect(db.notification.createMany).toHaveBeenCalled();
});

it('puts a booking into revision on rejection while keeping remaining resource approvals', async () => {
  db.booking.findFirst.mockResolvedValue(makeBookingRow());
  db.resource_owner.findFirst.mockResolvedValue({ id: 1 });
  const revisionRow = makeBookingRow({
    needsRevision: true,
    revisionDeadlineAt: new Date(now.getTime() + 24 * 3_600_000),
    booking_resource: [
      makeBookingRow().booking_resource[0],
      {
        ...makeBookingRow().booking_resource[1],
        approvalStatus: 'rejected',
        decisionComment: 'На проверке',
      },
    ],
  });
  db.booking.update.mockResolvedValue(revisionRow);

  const res = await req('/bookings/10/resources/2/decision', 'POST', { decision: 'REJECTED', comment: 'На проверке' });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    id: 10,
    status: 'revision',
    resources: [
      { id: 1, approvalStatus: 'approved' },
      { id: 2, approvalStatus: 'rejected', decisionComment: 'На проверке' },
    ],
  });
});

it('auto-confirms a revision booking when the author removes the rejected resource', async () => {
  db.session.findFirst.mockResolvedValue({ userId: authorId });
  db.membership.findUnique.mockResolvedValue({ userId: authorId, role: 'EMPLOYEE', user: { legacyId: 7 } });
  const revisionRow = makeBookingRow({
    needsRevision: true,
    booking_resource: [
      makeBookingRow().booking_resource[0],
      { ...makeBookingRow().booking_resource[1], approvalStatus: 'rejected' },
    ],
  });
  db.booking.findFirst.mockResolvedValue(revisionRow);
  db.$queryRaw.mockResolvedValue([
    { id: 1, name: 'Циклорама', requiresApproval: false, useOrganizationSchedule: true },
    { id: 2, name: 'Камера', requiresApproval: true, useOrganizationSchedule: true },
  ]);
  db.booking.update.mockResolvedValue(makeBookingRow({
    needsRevision: false,
    booking_approve: [{ is_aprove: true }],
    booking_resource: [makeBookingRow().booking_resource[0]],
  }));

  const res = await req('/bookings/10', 'PATCH', { resourceIds: [1] });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: 10, status: 'confirmed', resourceIds: [1] });
});

it('creates a separate draft when editing a confirmed booking with a manual resource, preserving the original', async () => {
  db.session.findFirst.mockResolvedValue({ userId: authorId });
  db.membership.findUnique.mockResolvedValue({ userId: authorId, role: 'EMPLOYEE', user: { legacyId: 7 } });
  const confirmed = makeBookingRow({
    booking_approve: [{ is_aprove: true }],
    booking_resource: [makeBookingRow().booking_resource[0]],
  });
  db.booking.findFirst.mockResolvedValue(confirmed);
  db.$queryRaw.mockResolvedValue([
    { id: 1, name: 'Циклорама', requiresApproval: false, useOrganizationSchedule: true },
    { id: 2, name: 'Камера', requiresApproval: true, useOrganizationSchedule: true },
  ]);
  const draftRow = makeBookingRow({ id: 11, targetBookingId: 10, version: 2 });
  db.booking.create.mockResolvedValue(draftRow);

  const res = await req('/bookings/10', 'PATCH', { resourceIds: [1, 2] });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ id: 11, targetBookingId: 10, status: 'pending', version: 2 });
  expect(db.booking.update).not.toHaveBeenCalled();
});

it('scopes approvals queue to responsible resources for employees and shows all for admins', async () => {
  db.resource_owner.findMany.mockResolvedValue([]);
  const emptyQueue = await req('/approvals');
  expect(emptyQueue.status).toBe(200);
  expect(await emptyQueue.json()).toEqual({ responsibleResourceIds: [], pendingBookings: [], history: [] });

  db.resource_owner.findMany.mockResolvedValue([{ resource_id: 2 }]);
  db.booking.findMany.mockResolvedValue([makeBookingRow()]);
  db.bookingDecision.findMany.mockResolvedValue([]);
  const respQueue = await req('/approvals');
  expect(respQueue.status).toBe(200);
  expect(await respQueue.json()).toMatchObject({
    responsibleResourceIds: [2],
    pendingBookings: [{ id: 10, status: 'pending' }],
  });
});

it('expires overdue pending and revision bookings and notifies their authors', async () => {
  const overdue = {
    ...makeBookingRow({
      id: 42,
      needsRevision: true,
      revisionDeadlineAt: new Date(now.getTime() - 1000),
      users: { id: authorId },
    }),
  };
  db.booking.findMany.mockResolvedValue([overdue]);
  const count = await expireOverdueBookings(now);
  expect(count).toBe(1);
  expect(db.booking.update).toHaveBeenCalledWith({
    where: { id: 42 },
    data: { cancelledAt: overdue.revisionDeadlineAt, cancellationReason: 'Истёк срок исправления' },
  });
  expect(db.notification.createMany).toHaveBeenCalled();
});

it('lists and marks organization notifications as read', async () => {
  db.notification.count.mockResolvedValue(1);
  db.notification.findMany.mockResolvedValue([{
    id: otherId,
    type: 'booking_approved',
    title: 'Подтверждено',
    body: 'Готово',
    bookingId: 10,
    readAt: null,
    createdAt: now,
  }]);
  const listRes = await req('/notifications');
  expect(listRes.status).toBe(200);
  expect(await listRes.json()).toMatchObject({ unreadCount: 1, items: [{ id: otherId, title: 'Подтверждено' }] });

  db.notification.updateMany.mockResolvedValue({ count: 1 });
  expect((await req(`/notifications/${otherId}/read`, 'POST')).status).toBe(204);
  expect((await req('/notifications/read-all', 'POST')).status).toBe(204);
});

it('prevents re-deciding an already approved, rejected, or confirmed booking resource', async () => {
  db.resource_owner.findFirst.mockResolvedValue({ id: 1 });

  db.booking.findFirst.mockResolvedValue(makeBookingRow({
    needsRevision: true,
    booking_resource: [
      makeBookingRow().booking_resource[0],
      { ...makeBookingRow().booking_resource[1], approvalStatus: 'rejected' },
    ],
  }));
  expect((await req('/bookings/10/resources/2/decision', 'POST', { decision: 'APPROVED' })).status).toBe(409);

  db.booking.findFirst.mockResolvedValue(makeBookingRow({
    booking_approve: [{ is_aprove: true }],
    booking_resource: [
      makeBookingRow().booking_resource[0],
      { ...makeBookingRow().booking_resource[1], approvalStatus: 'approved' },
    ],
  }));
  expect((await req('/bookings/10/resources/2/decision', 'POST', { decision: 'REJECTED' })).status).toBe(409);
  expect(db.booking_resource.updateMany).not.toHaveBeenCalled();
});

it('refuses applying an edit draft whose target booking was already cancelled', async () => {
  db.resource_owner.findFirst.mockResolvedValue({ id: 1 });
  db.booking.findFirst.mockResolvedValue(makeBookingRow({ id: 11, targetBookingId: 10, version: 2 }));
  db.booking.findUniqueOrThrow
    .mockResolvedValueOnce(makeBookingRow({ id: 11, targetBookingId: 10, version: 2 }))
    .mockResolvedValueOnce({ version: 1, time_end: end, cancelledAt: now, membershipCancelledAt: null, appliedAt: null });

  expect((await req('/bookings/11/resources/2/decision', 'POST', { decision: 'APPROVED' })).status).toBe(409);
  expect(db.booking.update).not.toHaveBeenCalled();
});
