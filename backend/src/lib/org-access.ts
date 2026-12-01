import { z } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import type { Prisma } from '../generated/prisma/client.js';

export type Tx = Prisma.TransactionClient;

export const approvalWindow = 24 * 60 * 60 * 1000;

export const bookingStatusSchema = z.enum(['confirmed', 'pending', 'revision', 'cancelled', 'completed']);

export const stateFields = {
  time_start: true,
  time_end: true,
  created_at: true,
  cancelledAt: true,
  membershipCancelledAt: true,
  needsRevision: true,
  approvalDeadlineAt: true,
  revisionDeadlineAt: true,
  appliedAt: true,
  targetBookingId: true,
  booking_approve: { orderBy: [{ created_at: 'desc' }, { id: 'desc' }], take: 1, select: { is_aprove: true } },
} satisfies Prisma.bookingSelect;

export type StateRow = {
  time_start: Date;
  time_end: Date;
  created_at: Date;
  cancelledAt: Date | null;
  membershipCancelledAt: Date | null;
  needsRevision?: boolean;
  approvalDeadlineAt?: Date | null;
  revisionDeadlineAt?: Date | null;
  appliedAt?: Date | null;
  targetBookingId?: number | null;
  booking_approve: { is_aprove: boolean | null }[];
};

export function bookingState(
  row: StateRow,
  now: Date,
): { status: z.infer<typeof bookingStatusSchema>; cancelledAt: Date | null } {
  if (row.appliedAt) return { status: 'cancelled', cancelledAt: row.appliedAt };
  const cancelledAt = row.cancelledAt ?? row.membershipCancelledAt;
  if (cancelledAt) return { status: 'cancelled', cancelledAt };
  if (row.needsRevision) {
    const deadline = row.revisionDeadlineAt ?? new Date(Math.min(row.time_start.getTime(), row.created_at.getTime() + approvalWindow));
    return deadline <= now ? { status: 'cancelled', cancelledAt: deadline } : { status: 'revision', cancelledAt: null };
  }
  if (row.booking_approve[0]?.is_aprove === true) {
    return { status: row.time_end <= now ? 'completed' : 'confirmed', cancelledAt: null };
  }
  const deadline = row.approvalDeadlineAt ?? new Date(Math.min(row.time_start.getTime(), row.created_at.getTime() + approvalWindow));
  return deadline <= now ? { status: 'cancelled', cancelledAt: deadline } : { status: 'pending', cancelledAt: null };
}

export async function requireMember(tx: Tx, organizationId: string, userId: string) {
  const member = await tx.membership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { userId: true, role: true, user: { select: { legacyId: true } } },
  });
  if (!member) throw new HTTPException(404, { message: 'Организация недоступна' });
  return member;
}

export type Member = Awaited<ReturnType<typeof requireMember>>;

export function isOrgManager(member: Pick<Member, 'role'>) {
  return member.role === 'OWNER' || member.role === 'ADMIN';
}

export function requireManager(member: Pick<Member, 'role'>) {
  if (!isOrgManager(member)) {
    throw new HTTPException(403, { message: 'Требуются права администратора или владельца организации' });
  }
}

export const jsonContent = <T extends z.ZodType>(schema: T) => ({ 'application/json': { schema } });
export const apiErrorSchema = z.object({ error: z.string() });
export const apiErrors = {
  400: { description: 'Некорректные данные', content: jsonContent(apiErrorSchema) },
  401: { description: 'Требуется вход', content: jsonContent(apiErrorSchema) },
  403: { description: 'Недостаточно прав', content: jsonContent(apiErrorSchema) },
  404: { description: 'Объект недоступен', content: jsonContent(apiErrorSchema) },
  409: { description: 'Конфликт с текущим состоянием', content: jsonContent(apiErrorSchema) },
};
