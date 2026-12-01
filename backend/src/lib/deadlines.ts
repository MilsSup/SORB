import { bookingState, stateFields } from './org-access.js';
import { notifyUsers } from '../notifications.js';
import { membershipTransaction } from '../organizations/transaction.js';

export async function expireOverdueBookings(now = new Date()): Promise<number> {
  return membershipTransaction(async tx => {
    const candidates = await tx.booking.findMany({
      where: {
        organizationId: { not: null },
        cancelledAt: null,
        membershipCancelledAt: null,
        appliedAt: null,
        OR: [
          { needsRevision: true },
          { booking_approve: { none: { is_aprove: true } } },
          { time_start: { lte: now } },
        ],
      },
      select: {
        ...stateFields,
        id: true,
        name: true,
        organizationId: true,
        assignedUserId: true,
        users: { select: { id: true } },
      },
    });

    let expiredCount = 0;
    for (const row of candidates) {
      if (!row.organizationId) continue;
      const state = bookingState(row, now);
      if (state.status !== 'cancelled' || !state.cancelledAt) continue;

      const reason = row.needsRevision ? 'Истёк срок исправления' : 'Истёк срок согласования';
      await tx.booking.update({
        where: { id: row.id },
        data: { cancelledAt: state.cancelledAt, cancellationReason: reason },
      });
      await notifyUsers(tx, {
        organizationId: row.organizationId,
        userIds: [row.users.id, ...(row.assignedUserId ? [row.assignedUserId] : [])],
        type: 'booking_expired',
        title: row.targetBookingId ? `Изменение заявки «${row.name}» отменено` : `Заявка «${row.name}» отменена`,
        body: `${reason}. Удержания ресурсов освобождены.`,
        bookingId: row.id,
      });
      expiredCount++;
    }
    return expiredCount;
  });
}

export function startDeadlineWorker(intervalMs = 30_000) {
  let active = false;
  const run = () => {
    if (active) return;
    active = true;
    void expireOverdueBookings()
      .catch(error => console.error('Deadline expiration worker failed', error))
      .finally(() => { active = false; });
  };
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
