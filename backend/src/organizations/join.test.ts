import { createHash } from 'node:crypto';
import { OpenAPIHono } from '@hono/zod-openapi';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiApp } from '../auth.js';
import { registerJoining } from './join.js';

const tx = vi.hoisted(() => ({
  organization: { findFirst: vi.fn() },
  membership: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn() },
  joinRequest: {
    updateMany: vi.fn(), createMany: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(),
  },
  invitation: { create: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  notification: { createMany: vi.fn() },
  user: { findUnique: vi.fn() },
}));
// The HTTP scenarios run without a database connection or a session store.
vi.mock('./transaction.js', () => ({
  membershipTransaction: (callback: (client: typeof tx) => unknown) => callback(tx),
}));

const organizationId = '11111111-1111-4111-8111-111111111111';
const applicantId = '22222222-2222-4222-8222-222222222222';
const managerId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const inviteId = '55555555-5555-4555-8555-555555555555';
const now = new Date('2026-11-25T05:00:00Z');
const email = 'employee@example.com';
const token = 'A'.repeat(43);
const queue = `/organizations/${organizationId}/join-requests`;
const decision = `${queue}/${requestId}/decision`;
const issue = `/organizations/${organizationId}/invitations`;
const accept = '/organizations/invitations/accept';
const pending = { id: requestId, organizationId, userId: applicantId, status: 'PENDING', createdAt: now, decidedAt: null, decidedById: null };

function client(userId: string) {
  const app: ApiApp = new OpenAPIHono();
  app.use('*', async (c, next) => { c.set('userId', userId); await next(); });
  registerJoining(app);
  return {
    get: (path: string) => app.request(path),
    post: (path: string, body?: unknown) => app.request(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  };
}

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

it('hides closed organizations when applying by id', async () => {
  tx.organization.findFirst.mockResolvedValue(null);
  expect((await client(applicantId).post(queue)).status).toBe(404);
  expect(tx.organization.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: organizationId, discoverable: true } }));
  expect(tx.joinRequest.createMany).not.toHaveBeenCalled();
});

it('does not grant membership on application, and reports an already pending application', async () => {
  tx.organization.findFirst.mockResolvedValue({ id: organizationId });
  tx.membership.findUnique.mockResolvedValue(null);
  tx.membership.findMany.mockResolvedValue([{ userId: managerId }]);
  tx.joinRequest.updateMany.mockResolvedValue({ count: 0 });
  tx.joinRequest.createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
  tx.joinRequest.findUniqueOrThrow.mockResolvedValue(pending);
  const api = client(applicantId);
  expect((await api.post(queue)).status).toBe(201);
  expect((await api.post(queue)).status).toBe(409);
  expect(tx.membership.createMany).not.toHaveBeenCalled();
});

it.each([[null, 404], [{ role: 'EMPLOYEE' }, 403]] as const)(
  'protects the queue, decisions and invitations for membership %o', async (membership, expected) => {
    tx.membership.findUnique.mockResolvedValue(membership);
    const api = client(applicantId);
    expect((await api.get(queue)).status).toBe(expected);
    expect((await api.post(decision, { decision: 'APPROVED' })).status).toBe(expected);
    expect((await api.post(issue, { email })).status).toBe(expected);
    expect(tx.joinRequest.findMany).not.toHaveBeenCalled();
    expect(tx.joinRequest.update).not.toHaveBeenCalled();
    expect(tx.invitation.create).not.toHaveBeenCalled();
    expect(tx.membership.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId_userId: { organizationId, userId: applicantId } },
    }));
  },
);

it('scopes request decisions to the manager’s organization and refuses a second decision', async () => {
  tx.membership.findUnique.mockResolvedValue({ role: 'ADMIN' });
  tx.joinRequest.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...pending, status: 'REJECTED' });
  const api = client(managerId);
  expect((await api.post(decision, { decision: 'APPROVED' })).status).toBe(404);
  expect(tx.joinRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: requestId, organizationId } }));
  expect((await api.post(decision, { decision: 'APPROVED' })).status).toBe(409);
  expect(tx.membership.createMany).not.toHaveBeenCalled();
});

it.each(['APPROVED', 'REJECTED'] as const)('records %s and grants membership only on approval', async result => {
  tx.membership.findUnique.mockResolvedValue({ role: 'OWNER' });
  tx.joinRequest.findFirst.mockResolvedValue(pending);
  tx.joinRequest.update.mockResolvedValue({ ...pending, status: result, decidedAt: now, decidedById: managerId });
  const response = await client(managerId).post(decision, { decision: result });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: requestId, status: result, decidedById: managerId });
  if (result === 'APPROVED') {
    expect(tx.membership.createMany).toHaveBeenCalledWith({ data: { organizationId, userId: applicantId, role: 'EMPLOYEE' }, skipDuplicates: true });
  } else {
    expect(tx.membership.createMany).not.toHaveBeenCalled();
  }
});

it('issues a seven-day employee invitation and stores only the token digest', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const expiresAt = new Date('2026-12-02T05:00:00Z');
  tx.membership.findUnique.mockResolvedValue({ role: 'ADMIN' });
  tx.membership.findFirst.mockResolvedValue(null);
  tx.invitation.create.mockResolvedValue({ id: inviteId, organizationId, email, expiresAt });
  const response = await client(managerId).post(issue, { email: ' EMPLOYEE@Example.com ' });
  expect(response.status).toBe(201);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const body = await response.json();
  expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(body).not.toHaveProperty('tokenHash');
  expect(tx.invitation.create.mock.calls[0][0].data).toEqual({
    organizationId, email, createdById: managerId, expiresAt, tokenHash: createHash('sha256').update(body.token).digest('hex'),
  });
  expect((await client(managerId).post(issue, { email, role: 'ADMIN' })).status).toBe(400);
});

it('accepts only an unused invitation for the verified recipient before expiry', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  tx.user.findUnique.mockResolvedValueOnce({ email, emailVerifiedAt: null }).mockResolvedValue({ email, emailVerifiedAt: now });
  tx.invitation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: inviteId, organizationId, createdById: managerId });
  const membership = { organizationId, userId: applicantId, role: 'EMPLOYEE' };
  tx.membership.findUniqueOrThrow.mockResolvedValue(membership);
  const api = client(applicantId);
  expect((await api.post(accept, { token })).status).toBe(403);
  expect(tx.invitation.findFirst).not.toHaveBeenCalled();
  expect((await api.post(accept, { token })).status).toBe(404);
  expect(tx.invitation.update).not.toHaveBeenCalled();
  expect(tx.invitation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
    tokenHash: createHash('sha256').update(token).digest('hex'), email, acceptedAt: null, expiresAt: { gt: now },
  } }));
  const response = await api.post(accept, { token });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(membership);
  expect(tx.invitation.update).toHaveBeenCalledWith({ where: { id: inviteId }, data: { acceptedAt: now } });
  expect(tx.membership.createMany).toHaveBeenCalledWith({ data: membership, skipDuplicates: true });
  expect(tx.joinRequest.updateMany).toHaveBeenCalledWith({
    where: { organizationId, userId: applicantId, status: 'PENDING' }, data: { status: 'APPROVED', decidedAt: now, decidedById: null },
  });
});
