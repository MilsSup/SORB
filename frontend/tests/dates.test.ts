import assert from 'node:assert/strict';
import test from 'node:test';
import { displayDate, localDay, localTime, shiftDay, startOfDay, toInstant } from '../src/api/dates.ts';

test('Barnaul local time and date round-trip across UTC midnight regardless of the device timezone', () => {
  const previous = process.env.TZ;
  const zone = 'Asia/Barnaul';
  const instant = '2026-12-31T17:45:00.000Z';
  try {
    for (const deviceZone of ['UTC', 'America/Los_Angeles']) {
      process.env.TZ = deviceZone;
      const day = localDay(instant, zone);
      const time = localTime(instant, zone);
      assert.equal(day, '2027-01-01');
      assert.equal(time, '00:45');
      assert.equal(displayDate(instant, zone, { year: 'numeric' }), '2027');
      assert.equal(toInstant(day, time, zone), instant);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('calendar range covers the selected civil day and ends at the next local midnight', () => {
  const day = '2024-02-29';
  const next = shiftDay(day, 1);
  assert.equal(next, '2024-03-01');
  assert.equal(shiftDay(next, -1), day);
  assert.equal(startOfDay(day, 'UTC'), '2024-02-29T00:00:00.000Z');
  assert.equal(startOfDay(next, 'UTC'), '2024-03-01T00:00:00.000Z');
  assert.equal(startOfDay(day, 'Asia/Barnaul'), '2024-02-28T17:00:00.000Z');
  assert.equal(startOfDay(next, 'Asia/Barnaul'), '2024-02-29T17:00:00.000Z');
});

test('spring transition produces a 23-hour day and rejects a nonexistent booking time', () => {
  const zone = 'Europe/Berlin';
  const day = '2024-03-31';
  assert.equal(startOfDay(day, zone), '2024-03-30T23:00:00.000Z');
  assert.equal(startOfDay(shiftDay(day, 1), zone), '2024-03-31T22:00:00.000Z');
  assert.equal(toInstant(day, '01:59', zone), '2024-03-31T00:59:00.000Z');
  assert.throws(() => toInstant(day, '02:30', zone), /не существует/);
  assert.equal(toInstant(day, '03:00', zone), '2024-03-31T01:00:00.000Z');
});

test('autumn transition produces a 25-hour day and chooses the earlier occurrence of a repeated time', () => {
  const zone = 'Europe/Berlin';
  const day = '2024-10-27';
  const earlier = '2024-10-27T00:30:00.000Z';
  const later = '2024-10-27T01:30:00.000Z';
  assert.equal(startOfDay(day, zone), '2024-10-26T22:00:00.000Z');
  assert.equal(startOfDay(shiftDay(day, 1), zone), '2024-10-27T23:00:00.000Z');
  assert.equal(localTime(earlier, zone), '02:30');
  assert.equal(localTime(later, zone), '02:30');
  assert.equal(toInstant(day, '02:30', zone), earlier);
});

test('calendar range starts at the first valid instant when the clock skips midnight', () => {
  const zone = 'America/Santiago';
  const day = '2024-09-08';
  const start = startOfDay(day, zone);
  assert.equal(start, '2024-09-08T04:00:00.000Z');
  assert.equal(localDay(new Date(Date.parse(start) - 1), zone), '2024-09-07');
  assert.equal(localDay(start, zone), day);
  assert.equal(localTime(start, zone), '01:00');
  assert.throws(() => toInstant(day, '00:00', zone));
});
