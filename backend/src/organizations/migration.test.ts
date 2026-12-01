import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, expect, it } from 'vitest';

function migration(directory: string) {
  return readFileSync(new URL(`../../prisma/migrations/${directory}/migration.sql`, import.meta.url), 'utf8');
}
const initial = migration('20261005070911_init');
const githubSchema = migration('20261026000000_github_schema');
const membership = migration('20261125000000_organization_membership');
const emailIdentity = migration('20261126000000_email_identity');
const bookings = migration('20261127000000_bookings_api');
const resourcesSchedules = migration('20261201000000_resources_schedules');
const approvalsNotifications = migration('20261201010000_approvals_revisions_notifications');
const resourceMedia = migration('20261201020000_resource_media');
const bootstrapId = '00000000-0000-4000-8000-000000000008';

let db: PGlite;
beforeEach(async () => {
  db = new PGlite();
  await db.exec(initial);
  await db.query(`INSERT INTO "User" (id, email, name, "passwordHash", role, "updatedAt")
    VALUES ($1, 'bootstrap@example.com', 'Bootstrap', 'bootstrap hash', 'ADMIN', now())`, [bootstrapId]);
  await db.exec(githubSchema);
  await db.exec(`
    INSERT INTO company (name, inn_number, timezone) VALUES ('Studio', '1234567890', 'UTC');
    INSERT INTO role (name) VALUES ('Сотрудник'), ('Администратор');
    INSERT INTO users (email, password_hash, first_name, last_name, role_id, company_id) VALUES
      ('owner@example.com', 'owner hash', 'Анна', 'Иванова', 1, 1),
      ('staff@example.com', 'staff hash', 'Олег', 'Петров', 1, 1),
      ('admin@example.com', 'admin hash', 'Юлия', 'Орлова', 2, 1);
    INSERT INTO company_owner (company_id, user_id) VALUES (1, 1);
    INSERT INTO groups (name) VALUES ('Комнаты');
    INSERT INTO resource_type (name) VALUES ('Помещение');
    INSERT INTO resource (name, resource_type_id) VALUES ('Студия', 1);
    INSERT INTO resource_owner (resource_id, user_id) VALUES (1, 3);
    INSERT INTO resource_group (group_id, resource_id) VALUES (1, 1);
    INSERT INTO booking (name, time_start, time_end, group_id, user_id)
      VALUES ('Запись', '2027-01-20 10:00Z', '2027-01-20 11:00Z', 1, 2);
    INSERT INTO booking_approve (is_aprove, booking_id) VALUES (true, 1);
    INSERT INTO booking_resource (booking_id, resource_id) VALUES (1, 1);
  `);
}, 30_000);
afterEach(async () => { await db.close(); });

it('keeps legacy users, scoped roles, bookings and resource links across all migrations', async () => {
  await db.exec(membership);
  await db.exec(emailIdentity);
  // The second resource was used by two organizations before resource ownership was explicit.
  await db.exec(`
    INSERT INTO company (name, timezone) VALUES ('Other', 'UTC');
    INSERT INTO users (email, password_hash, display_name, company_id) VALUES ('other@example.com', 'hash', 'Other', 2);
    INSERT INTO resource (name) VALUES ('Shared'), ('Unassigned');
    INSERT INTO resource_owner (resource_id, user_id) SELECT 2, id FROM users WHERE email IN ('staff@example.com', 'other@example.com');
  `);
  await db.exec(bookings);
  const catalog = await db.query(`
    SELECT r.name, c.name AS organization, r.category, r."requiresApproval" FROM resource r
    LEFT JOIN company c ON c.public_id = r."organizationId" ORDER BY r.id`);
  expect(catalog.rows).toEqual([
    { name: 'Студия', organization: 'Studio', category: 'equipment', requiresApproval: false },
    { name: 'Shared', organization: null, category: 'equipment', requiresApproval: false },
    { name: 'Unassigned', organization: null, category: 'equipment', requiresApproval: false },
  ]);
  const team = await db.query(`
    SELECT u.id, u.display_name, m.role FROM "Membership" m
    JOIN users u ON u.public_id = m."userId" JOIN company c ON c.public_id = m."organizationId"
    WHERE c.id = 1 ORDER BY u.id`);
  expect(team.rows).toEqual([
    { id: 1, display_name: 'Анна Иванова', role: 'OWNER' },
    { id: 2, display_name: 'Олег Петров', role: 'EMPLOYEE' },
    { id: 3, display_name: 'Юлия Орлова', role: 'ADMIN' },
  ]);
  const copied = await db.query(`
    SELECT u.public_id, u.display_name, u.password_hash, u."emailVerifiedAt", m.role,
      u.created_at = old."createdAt" AND u."updatedAt" = old."updatedAt" AS original_dates
    FROM "User" old JOIN users u ON u.public_id = old.id
    LEFT JOIN "Membership" m ON m."userId" = u.public_id`);
  expect(copied.rows).toEqual([{
    public_id: bootstrapId, display_name: 'Bootstrap', password_hash: 'bootstrap hash',
    emailVerifiedAt: null, role: null, original_dates: true,
  }]);
  const booking = await db.query(`
    SELECT b.id, b.user_id, assignee.id AS assignee, c.id AS organization,
      b."membershipCancelledAt", a.is_aprove, r.name AS resource, ro.user_id AS responsible
    FROM booking b JOIN company c ON c.public_id = b."organizationId"
    JOIN users assignee ON assignee.public_id = b."assignedUserId"
    JOIN booking_approve a ON a.booking_id = b.id JOIN booking_resource br ON br.booking_id = b.id
    JOIN resource r ON r.id = br.resource_id JOIN resource_owner ro ON ro.resource_id = r.id
    JOIN resource_group rg ON rg.resource_id = r.id AND rg.group_id = b.group_id`);
  expect(booking.rows).toEqual([{
    id: 1, user_id: 2, assignee: 2, organization: 1, membershipCancelledAt: null,
    is_aprove: true, resource: 'Студия', responsible: 3,
  }]);
  await expect(db.exec(`UPDATE "Membership" SET role = 'OWNER' WHERE role = 'ADMIN'`))
    .rejects.toMatchObject({ code: '23505', constraint: 'Membership_one_owner_per_organization' });
  await expect(db.exec(`UPDATE users SET email = 'StAfF@example.com' WHERE email = 'admin@example.com'`))
    .rejects.toMatchObject({ code: '23505', constraint: 'users_email_insensitive_key' });

  await db.exec(`INSERT INTO resource_owner (resource_id, user_id) VALUES (1, 3)`);
  await db.exec(resourcesSchedules);
  const groupOrgs = await db.query(`
    SELECT g.name, c.name AS organization FROM groups g
    LEFT JOIN company c ON c.public_id = g."organizationId" ORDER BY g.id`);
  expect(groupOrgs.rows).toEqual([{ name: 'Комнаты', organization: 'Studio' }]);
  const ownersCount = await db.query(`SELECT count(*)::int AS count FROM resource_owner WHERE resource_id = 1 AND user_id = 3`);
  expect(ownersCount.rows).toEqual([{ count: 1 }]);
  await expect(db.exec(`INSERT INTO resource_owner (resource_id, user_id) VALUES (1, 3)`))
    .rejects.toMatchObject({ code: '23505', constraint: 'uq_resource_owner' });

  await db.exec(approvalsNotifications);
  const migratedResourceApprovals = await db.query(`SELECT "approvalStatus" FROM booking_resource WHERE booking_id = 1`);
  expect(migratedResourceApprovals.rows).toEqual([{ approvalStatus: 'approved' }]);

  await db.exec(resourceMedia);
  const mediaTable = await db.query(`SELECT to_regclass('"ResourceMedia"') IS NOT NULL AS exists`);
  expect(mediaTable.rows).toEqual([{ exists: true }]);
});

it('preserves an already migrated database when ambiguous email identities block the new migration', async () => {
  await db.exec(`UPDATE users SET email = 'StAfF@example.com' WHERE email = 'admin@example.com'`);
  await db.exec(membership);
  await expect(db.exec(emailIdentity)).rejects.toThrow(/email identities/);
  await db.exec('ROLLBACK');
  const state = await db.query(`
    SELECT (SELECT count(*)::int FROM "Membership") AS members,
      (SELECT count(*)::int FROM users) AS users,
      (SELECT user_id FROM booking) AS author,
      to_regclass('users_email_insensitive_key') IS NULL AS no_index`);
  expect(state.rows).toEqual([{ members: 3, users: 4, author: 2, no_index: true }]);
  await db.exec(`UPDATE users SET email = 'admin@example.com' WHERE email = 'StAfF@example.com'`);
  await db.exec(emailIdentity);
  const repaired = await db.query(`SELECT to_regclass('users_email_insensitive_key') IS NOT NULL AS indexed`);
  expect(repaired.rows).toEqual([{ indexed: true }]);
});

it.each([
  { cause: 'two declared owners', change: 'INSERT INTO company_owner (company_id, user_id) VALUES (1, 3)', reason: /company_owner/i },
  { cause: 'no declared owner', change: 'DELETE FROM company_owner', reason: /company_owner/i },
  { cause: 'conflicting account identities', change: `UPDATE "User" SET email = 'StAfF@example.com'`, reason: /email/i },
])('rolls back the schema and preserves old data with $cause', async ({ change, reason }) => {
  await db.exec(change);
  await expect(db.exec(membership)).rejects.toThrow(reason);
  await db.exec('ROLLBACK');
  const legacy = await db.query(`
    SELECT to_regclass('"Membership"') IS NULL AS no_memberships,
      NOT EXISTS (SELECT FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'public_id') AS old_columns,
      (SELECT count(*)::int FROM users) AS users, (SELECT user_id FROM booking) AS author`);
  expect(legacy.rows).toEqual([{ no_memberships: true, old_columns: true, users: 3, author: 2 }]);
});
