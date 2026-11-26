import { hash } from 'bcryptjs';
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { hashToken } from './lib/token.js';

const db = vi.hoisted(() => ({
  user: { findFirst: vi.fn(), findUnique: vi.fn() },
  session: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
  membership: { findMany: vi.fn() },
  $transaction: vi.fn(),
}));
vi.mock('./lib/prisma.js', () => ({ prisma: db }));
const app = buildApp();
const userId = '11111111-1111-4111-8111-111111111111';
let passwordHash: string;
beforeAll(async () => { passwordHash = await hash('secret-password', 4); });
beforeEach(() => { vi.resetAllMocks(); });

function login(email = 'Member@Example.com', password = 'secret-password') {
  return app.request('/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
}

it('uses verified credentials and stores only a digest of a time-limited token', async () => {
  db.user.findFirst.mockResolvedValue({ id: userId, passwordHash });
  const response = await login();
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const result = await response.json();
  expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now());
  expect(db.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { email: { equals: 'Member@Example.com', mode: 'insensitive' } },
  }));
  expect(db.session.create).toHaveBeenCalledWith({
    data: { tokenHash: hashToken(result.token), userId, expiresAt: new Date(result.expiresAt) },
  });
  expect(result).not.toHaveProperty('passwordHash');
});

it('rejects a wrong password without issuing a session', async () => {
  db.user.findFirst.mockResolvedValue({ id: userId, passwordHash });
  expect((await login('Member@Example.com', 'wrong')).status).toBe(401);
  expect(db.session.create).not.toHaveBeenCalled();
});

it('requires authentication for the organization collection as well as nested paths', async () => {
  for (const path of ['/organizations', '/organizations/search?q=abc', '/organizations/invitations/accept']) {
    const response = await app.request(path, { method: path.endsWith('/accept') ? 'POST' : 'GET' });
    expect(response.status).toBe(401);
  }
  expect(db.membership.findMany).not.toHaveBeenCalled();
});

it('rejects expired sessions and checks the expiry on every lookup', async () => {
  db.session.findFirst.mockResolvedValue(null);
  const token = 'A'.repeat(43);
  const response = await app.request('/organizations', { headers: { Authorization: `Bearer ${token}` } });
  expect(response.status).toBe(401);
  expect(db.session.findFirst).toHaveBeenCalledWith({
    where: { tokenHash: hashToken(token), expiresAt: { gt: expect.any(Date) } }, select: { userId: true },
  });
  expect(db.membership.findMany).not.toHaveBeenCalled();
});

it('revokes only the session used for logout', async () => {
  const token = 'A'.repeat(43);
  db.session.findFirst.mockResolvedValue({ userId });
  const response = await app.request('/auth/logout', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(204);
  expect(db.session.deleteMany).toHaveBeenCalledWith({ where: { tokenHash: hashToken(token) } });
});

it('returns the profile of the authenticated user', async () => {
  const profile = { id: userId, name: 'Тестовый пользователь', email: 'member@example.com' };
  db.session.findFirst.mockResolvedValue({ userId });
  db.user.findUnique.mockResolvedValue(profile);
  const response = await app.request('/auth/me', { headers: { Authorization: 'Bearer ' + 'A'.repeat(43) } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(profile);
  expect(db.user.findUnique).toHaveBeenCalledWith({
    where: { id: userId }, select: { id: true, name: true, email: true },
  });
});
