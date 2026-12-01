import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';

const db = vi.hoisted(() => ({
  session: { findFirst: vi.fn() },
  membership: { findUnique: vi.fn(), findMany: vi.fn(), delete: vi.fn() },
  booking: { findFirst: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  invitation: { updateMany: vi.fn() },
  joinRequest: { updateMany: vi.fn() },
  resource_owner: { deleteMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('../lib/prisma.js', () => ({ prisma: db }));

const app = buildApp();
const organizationId = '00000000-0000-4000-8000-000000000001';
const ownerId = '00000000-0000-4000-8000-000000000002';
const memberId = 'abcdef03-0000-4000-8000-000000000003';
const adminId = '00000000-0000-4000-8000-000000000004';
const now = new Date('2026-11-25T12:00:00Z');
const confirmed = { id: 1, booking_approve: [{ is_aprove: true }] };

const remove = (recipient?: string) => app.request(
  `/organizations/${organizationId}/members/${memberId}${recipient ? '?transferToUserId=' + recipient : ''}`,
  { method: 'DELETE', headers: { Authorization: 'Bearer ' + 'X'.repeat(43) } },
);

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  db.session.findFirst.mockResolvedValue({ userId: ownerId });
  db.membership.findUnique.mockResolvedValueOnce({ role: 'OWNER' })
    .mockResolvedValueOnce({ role: 'EMPLOYEE', user: { email: 'member@example.com', legacyId: 12 } });
  db.booking.findFirst.mockResolvedValue(null);
  db.booking.findMany.mockResolvedValue([]);
  db.$transaction.mockImplementation((run: (tx: typeof db) => Promise<unknown>) => run(db));
});
afterEach(() => vi.useRealTimers());

it.each([
  { actor: null, target: null, code: 404 },
  { actor: 'EMPLOYEE', target: 'EMPLOYEE', code: 403 },
  { actor: 'ADMIN', target: null, code: 404 },
  { actor: 'ADMIN', target: 'ADMIN', code: 403 },
  { actor: 'OWNER', target: 'OWNER', code: 409 },
])('checks the local actor and target before inspecting bookings ($actor / $target)', async ({ actor, target, code }) => {
  db.membership.findUnique.mockReset().mockResolvedValueOnce(actor && { role: actor })
    .mockResolvedValueOnce(target && { role: target, user: { email: 'member@example.com' } });
  expect((await remove()).status).toBe(code);
  expect(db.booking.findFirst).not.toHaveBeenCalled();
  expect(db.membership.delete).not.toHaveBeenCalled();
});

it('transfers confirmed bookings to the selected manager and cancels every unfinished application', async () => {
  db.booking.findMany.mockResolvedValue([
    confirmed, { id: 2, booking_approve: [{ is_aprove: false }] },
    { id: 3, booking_approve: [{ is_aprove: null }] }, { id: 4, booking_approve: [] },
  ]);
  db.membership.findMany.mockResolvedValue([{ userId: adminId }]);
  expect((await remove(adminId)).status).toBe(204);
  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'Serializable' });
  expect(db.booking.findMany).toHaveBeenCalledWith({
    where: {
      organizationId, cancelledAt: null, membershipCancelledAt: null, appliedAt: null, time_start: { gt: now }, time_end: { gt: now },
      OR: [{ assignedUserId: memberId }, { assignedUserId: null, users: { id: memberId } }],
    },
    select: {
      id: true, booking_approve: { orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 1, select: { is_aprove: true } },
    },
  });
  expect(db.membership.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId, role: { in: ['OWNER', 'ADMIN'] }, userId: { not: memberId, equals: adminId } },
  }));
  expect(db.booking.updateMany.mock.calls.map(([args]) => args)).toEqual([
    { where: { organizationId, id: { in: [1] } }, data: { assignedUserId: adminId } },
    { where: { organizationId, id: { in: [2, 3, 4] } }, data: { membershipCancelledAt: now } },
  ]);
  expect(db.membership.delete).toHaveBeenCalledWith({ where: { organizationId_userId: { organizationId, userId: memberId } } });
});

it('assigns the sole eligible manager automatically', async () => {
  db.booking.findMany.mockResolvedValue([confirmed]);
  db.membership.findMany.mockResolvedValue([{ userId: ownerId }]);
  expect((await remove()).status).toBe(204);
  expect(db.membership.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId, role: { in: ['OWNER', 'ADMIN'] }, userId: { not: memberId } },
  }));
  expect(db.booking.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { assignedUserId: ownerId } }));
});

it.each([
  { recipient: undefined, matches: [ownerId, adminId] },
  { recipient: undefined, matches: [] },
  { recipient: adminId, matches: [] },
  { recipient: memberId, matches: [] },
])('keeps the membership intact if the recipient is ambiguous or ineligible ($recipient, $matches)', async ({ recipient, matches }) => {
  db.booking.findMany.mockResolvedValue([confirmed]);
  db.membership.findMany.mockResolvedValue(matches.map(userId => ({ userId })));
  expect((await remove(recipient)).status).toBe(409);
  expect(db.booking.updateMany).not.toHaveBeenCalled();
  expect(db.membership.delete).not.toHaveBeenCalled();
});

it('excludes the departing administrator by UUID even when the recipient uses different casing', async () => {
  db.membership.findUnique.mockReset().mockResolvedValueOnce({ role: 'OWNER' })
    .mockResolvedValueOnce({ role: 'ADMIN', user: { email: 'admin@example.com' } });
  db.booking.findMany.mockResolvedValue([confirmed]);
  db.membership.findMany.mockResolvedValue([]);
  const recipient = memberId.toUpperCase();
  expect((await remove(recipient)).status).toBe(409);
  expect(db.membership.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { organizationId, role: { in: ['OWNER', 'ADMIN'] }, userId: { not: memberId, equals: recipient } },
  }));
  expect(db.booking.updateMany).not.toHaveBeenCalled();
  expect(db.membership.delete).not.toHaveBeenCalled();
});

it.each([null, organizationId])('blocks unresolved ownership or an ongoing booking in this organization', async owner => {
  db.booking.findFirst.mockResolvedValue({ organizationId: owner });
  const response = await remove();
  expect(response.status).toBe(409);
  expect(db.booking.findFirst).toHaveBeenCalledWith({
    where: {
      cancelledAt: null, membershipCancelledAt: null, appliedAt: null, time_end: { gt: now },
      OR: [{ assignedUserId: memberId }, { assignedUserId: null, users: { id: memberId } }],
      AND: [{ OR: [{ organizationId: null }, { organizationId, time_start: { lte: now } }] }],
    },
    select: { organizationId: true },
  });
  expect(await response.json()).toEqual({ error: expect.any(String) });
  expect(db.booking.updateMany).not.toHaveBeenCalled();
  expect(db.invitation.updateMany).not.toHaveBeenCalled();
  expect(db.membership.delete).not.toHaveBeenCalled();
});

it('requires no recipient when there are no future confirmed bookings', async () => {
  db.booking.findMany.mockResolvedValue([{ id: 4, booking_approve: [] }]);
  expect((await remove()).status).toBe(204);
  expect(db.membership.findMany).not.toHaveBeenCalled();
  expect(db.booking.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { membershipCancelledAt: now } }));
});
