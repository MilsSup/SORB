import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';

const db = vi.hoisted(() => ({
  session: { findFirst: vi.fn() },
  membership: { findUnique: vi.fn(), findMany: vi.fn() },
  organization: { findUnique: vi.fn() },
  groups: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
  resource: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  resource_group: { deleteMany: vi.fn(), createMany: vi.fn() },
  resource_owner: { deleteMany: vi.fn(), createMany: vi.fn() },
  scheduleInterval: { deleteMany: vi.fn(), createMany: vi.fn() },
  resourceException: { findMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  resourceMedia: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  booking: { findMany: vi.fn(), update: vi.fn() },
  booking_resource: { updateMany: vi.fn() },
  bookingDecision: { create: vi.fn() },
  booking_approve: { create: vi.fn() },
  notification: { createMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('./lib/prisma.js', () => ({ prisma: db }));
const mediaFs = vi.hoisted(() => ({
  writeMediaFile: vi.fn(),
  readMediaFile: vi.fn(),
  deleteMediaFiles: vi.fn(),
}));
vi.mock('./lib/media-storage.js', async () => {
  const actual = await vi.importActual<typeof import('./lib/media-storage.js')>('./lib/media-storage.js');
  return { ...actual, ...mediaFs };
});

const app = buildApp();
const orgId = '11111111-1111-4111-8111-111111111111';
const adminId = '22222222-2222-4222-8222-222222222222';
const staffId = '33333333-3333-4333-8333-333333333333';
const token = 'A'.repeat(43);
const now = new Date('2028-01-04T05:00:00.000Z');

function req(path: string, method = 'GET', body?: unknown) {
  return app.request(`/organizations/${orgId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const baseResourceRow = {
  id: 10,
  name: 'Камера Sony',
  description: 'Полнокадровая',
  characteristic: '24-70mm',
  location: 'Студия',
  category: 'equipment' as const,
  requiresApproval: true,
  roomId: null,
  mobility: 'portable' as const,
  serviceMode: null,
  useOrganizationSchedule: true,
  resource_group: [],
  resource_owner: [{ users: { id: staffId, name: 'Ответственный', email: 'resp@example.com' } }],
  schedules: [],
  exceptions: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  db.$transaction.mockImplementation((op: (tx: typeof db) => Promise<unknown>) => op(db));
  db.session.findFirst.mockResolvedValue({ userId: adminId });
  db.membership.findUnique.mockResolvedValue({ userId: adminId, role: 'ADMIN', user: { legacyId: 1 } });
  db.organization.findUnique.mockResolvedValue({ hasCustomSchedule: false, schedules: [] });
  db.resourceMedia.findMany.mockResolvedValue([]);
  mediaFs.writeMediaFile.mockResolvedValue('stored-key.png');
  mediaFs.readMediaFile.mockResolvedValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  mediaFs.deleteMediaFiles.mockResolvedValue(undefined);
});

afterEach(() => vi.useRealTimers());

it('manages organization groups for admins and rejects duplicates or employees', async () => {
  db.groups.findFirst.mockResolvedValue(null);
  db.groups.create.mockResolvedValue({ id: 5, name: 'Для съёмки' });
  const created = await req('/groups', 'POST', { name: 'Для съёмки' });
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ id: 5, name: 'Для съёмки' });

  db.groups.findFirst.mockResolvedValue({ id: 5 });
  expect((await req('/groups', 'POST', { name: 'для съёмки' })).status).toBe(409);

  db.membership.findUnique.mockResolvedValue({ userId: staffId, role: 'EMPLOYEE', user: { legacyId: 2 } });
  expect((await req('/groups', 'POST', { name: 'Новая' })).status).toBe(403);
});

it('creates a resource with category rules, groups, responsibles and custom schedule', async () => {
  db.groups.count.mockResolvedValue(1);
  db.membership.findMany.mockResolvedValue([{ user: { legacyId: 2 } }]);
  db.resource.create.mockResolvedValue(baseResourceRow);

  const invalid = await req('/resources', 'POST', { name: 'Зал', category: 'room', roomId: 1 });
  expect(invalid.status).toBe(400);

  const res = await req('/resources', 'POST', {
    name: 'Камера Sony',
    category: 'equipment',
    characteristic: '24-70mm',
    mobility: 'portable',
    requiresApproval: true,
    groupIds: [5],
    responsibleUserIds: [staffId],
    useOrganizationSchedule: false,
    schedule: [{ dayOfWeek: 0, startTime: '10:00', endTime: '18:00' }],
  });
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({
    id: 10,
    characteristic: '24-70mm',
    mobility: 'portable',
    responsibleUsers: [{ userId: staffId, name: 'Ответственный' }],
  });
});

it('allows assigned responsible to update resource details but not reassign responsibles', async () => {
  db.membership.findUnique.mockResolvedValue({ userId: staffId, role: 'EMPLOYEE', user: { legacyId: 2 } });
  db.resource.findFirst.mockResolvedValue({
    id: 10, category: 'equipment', roomId: null, mobility: 'portable', serviceMode: null,
    useOrganizationSchedule: true, resource_owner: [{ id: 1 }],
  });
  db.resource.update.mockResolvedValue({ ...baseResourceRow, characteristic: 'Обновлённая' });

  expect((await req('/resources/10', 'PATCH', { responsibleUserIds: [adminId] })).status).toBe(403);
  const ok = await req('/resources/10', 'PATCH', { characteristic: 'Обновлённая' });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ characteristic: 'Обновлённая' });
});

it('prevents deleting a resource with active bookings', async () => {
  db.resource.findFirst.mockResolvedValue({ id: 10 });
  db.booking.findMany.mockResolvedValue([{
    time_start: new Date('2028-01-06T08:00:00Z'),
    time_end: new Date('2028-01-06T09:00:00Z'),
    created_at: now,
    cancelledAt: null,
    membershipCancelledAt: null,
    booking_approve: [{ is_aprove: true }],
  }]);
  expect((await req('/resources/10', 'DELETE')).status).toBe(409);
  expect(db.resource.delete).not.toHaveBeenCalled();
});

it('requires admin confirmation when creating an exception that overlaps existing bookings', async () => {
  db.resource.findFirst.mockResolvedValue({
    id: 10, name: 'Камера Sony', category: 'equipment', roomId: null, mobility: 'portable', serviceMode: null,
    useOrganizationSchedule: true, resource_owner: [],
  });
  db.booking.findMany.mockResolvedValue([{
    id: 77,
    name: 'Съёмка',
    version: 1,
    assignedUserId: staffId,
    users: { id: staffId },
    time_start: new Date('2028-01-06T08:00:00Z'),
    time_end: new Date('2028-01-06T09:00:00Z'),
    created_at: now,
    cancelledAt: null,
    membershipCancelledAt: null,
    booking_approve: [{ is_aprove: true }],
  }]);

  const conflict = await req('/resources/10/exceptions', 'POST', {
    kind: 'repair',
    reason: 'Замена матрицы',
    startAt: '2028-01-06T07:00:00.000Z',
    endAt: '2028-01-06T12:00:00.000Z',
  });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ affectedBookings: [{ id: 77, name: 'Съёмка', status: 'confirmed' }] });
  expect(db.resourceException.create).not.toHaveBeenCalled();

  db.organization.findUnique.mockResolvedValue({ revisionDeadlineHours: 24 });
  db.resourceException.create.mockResolvedValue({
    id: 1,
    resourceId: 10,
    kind: 'repair',
    reason: 'Замена матрицы',
    startAt: new Date('2028-01-06T07:00:00.000Z'),
    endAt: new Date('2028-01-06T12:00:00.000Z'),
    createdById: adminId,
    createdAt: now,
  });
  const confirmed = await req('/resources/10/exceptions', 'POST', {
    kind: 'repair',
    reason: 'Замена матрицы',
    startAt: '2028-01-06T07:00:00.000Z',
    endAt: '2028-01-06T12:00:00.000Z',
    confirmAffected: true,
  });
  expect(confirmed.status).toBe(201);
  expect(await confirmed.json()).toMatchObject({ id: 1, kind: 'repair', reason: 'Замена матрицы' });
  expect(db.booking_resource.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { booking_id: 77, resource_id: 10 },
    data: expect.objectContaining({ approvalStatus: 'rejected' }),
  }));
  expect(db.booking.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 77 },
    data: expect.objectContaining({ needsRevision: true }),
  }));
  expect(db.bookingDecision.create).toHaveBeenCalled();
  expect(db.notification.createMany).toHaveBeenCalled();
});

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const mediaId1 = '44444444-4444-4444-8444-444444444444';
const mediaId2 = '55555555-5555-4555-8555-555555555555';

it('uploads, fetches, reorders cover, and deletes resource images while enforcing permissions and format', async () => {
  db.resource.findFirst.mockResolvedValue({
    id: 10, name: 'Камера Sony', category: 'equipment', roomId: null, mobility: 'portable', serviceMode: null,
    useOrganizationSchedule: true, resource_owner: [],
  });
  db.resourceMedia.findMany.mockResolvedValue([]);
  db.resourceMedia.create.mockResolvedValue({
    id: mediaId1,
    resourceId: 10,
    fileName: 'camera.png',
    mimeType: 'image/png',
    sizeBytes: pngBytes.byteLength,
    sortOrder: 0,
    createdAt: now,
  });

  const invalidForm = new FormData();
  invalidForm.set('file', new File([new TextEncoder().encode('<svg/>')], 'fake.png', { type: 'image/png' }));
  const rejected = await app.request(`/organizations/${orgId}/resources/10/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: invalidForm,
  });
  expect(rejected.status).toBe(400);
  expect(mediaFs.writeMediaFile).not.toHaveBeenCalled();

  const validForm = new FormData();
  validForm.set('file', new File([pngBytes], 'camera.png', { type: 'image/png' }));
  const uploaded = await app.request(`/organizations/${orgId}/resources/10/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: validForm,
  });
  expect(uploaded.status).toBe(201);
  expect(await uploaded.json()).toMatchObject({ id: mediaId1, fileName: 'camera.png', mimeType: 'image/png', sortOrder: 0 });
  expect(mediaFs.writeMediaFile).toHaveBeenCalledWith('.png', expect.any(Uint8Array));

  db.resourceMedia.findFirst.mockResolvedValue({ mimeType: 'image/png', storageKey: 'stored-key.png' });
  const fetched = await req(`/resources/10/media/${mediaId1}`);
  expect(fetched.status).toBe(200);
  expect(fetched.headers.get('content-type')).toBe('image/png');
  expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(pngBytes.slice(0, 8));

  db.resourceMedia.findMany.mockResolvedValue([
    { id: mediaId1, resourceId: 10, fileName: 'a.png', mimeType: 'image/png', sizeBytes: 100, sortOrder: 0, createdAt: now },
    { id: mediaId2, resourceId: 10, fileName: 'b.png', mimeType: 'image/png', sizeBytes: 100, sortOrder: 1, createdAt: now },
  ]);
  const reordered = await req(`/resources/10/media/${mediaId2}`, 'PATCH', { makeCover: true });
  expect(reordered.status).toBe(200);
  expect((await reordered.json()).map((item: { id: string; sortOrder: number }) => ({ id: item.id, sortOrder: item.sortOrder }))).toEqual([
    { id: mediaId2, sortOrder: 0 },
    { id: mediaId1, sortOrder: 1 },
  ]);

  db.resourceMedia.findFirst.mockResolvedValue({ id: mediaId1, storageKey: 'stored-key.png' });
  const deleted = await req(`/resources/10/media/${mediaId1}`, 'DELETE');
  expect(deleted.status).toBe(204);
  expect(mediaFs.deleteMediaFiles).toHaveBeenCalledWith(['stored-key.png']);

  db.membership.findUnique.mockResolvedValue({ userId: staffId, role: 'EMPLOYEE', user: { legacyId: 2 } });
  const forbiddenUpload = await app.request(`/organizations/${orgId}/resources/10/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: (() => { const f = new FormData(); f.set('file', new File([pngBytes], 'x.png')); return f; })(),
  });
  expect(forbiddenUpload.status).toBe(403);
});

it('serves OpenAPI specification cleanly including multipart media routes', async () => {
  const res = await app.request('/openapi.json');
  expect(res.status).toBe(200);
  const spec = await res.json();
  expect(spec.paths['/organizations/{organizationId}/resources/{resourceId}/media']).toBeDefined();
});
