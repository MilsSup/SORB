import { expect, it } from 'vitest';
import { DEFAULT_SCHEDULE, isWithinSchedule } from './schedule.js';

it('validates intervals in the organization timezone and respects boundaries', () => {
  // 2028-01-06 is Thursday (dayOfWeek 3). Asia/Barnaul is UTC+7.
  expect(isWithinSchedule(new Date('2028-01-06T02:00:00Z'), new Date('2028-01-06T12:00:00Z'), 'Asia/Barnaul', DEFAULT_SCHEDULE)).toBe(true); // 09:00-19:00
  expect(isWithinSchedule(new Date('2028-01-06T01:59:00Z'), new Date('2028-01-06T03:00:00Z'), 'Asia/Barnaul', DEFAULT_SCHEDULE)).toBe(false); // 08:59-10:00
  expect(isWithinSchedule(new Date('2028-01-06T11:00:00Z'), new Date('2028-01-06T12:00:01Z'), 'Asia/Barnaul', DEFAULT_SCHEDULE)).toBe(false); // 18:00-19:00:01
  // Saturday (2028-01-08) is off by default
  expect(isWithinSchedule(new Date('2028-01-08T03:00:00Z'), new Date('2028-01-08T04:00:00Z'), 'Asia/Barnaul', DEFAULT_SCHEDULE)).toBe(false);
});

it('handles multi-day 24/7 schedules and rejects gaps across split shifts', () => {
  const fullDays = [0, 1, 2, 3, 4].map(dayOfWeek => ({ dayOfWeek, startMinute: 0, endMinute: 1440 }));
  expect(isWithinSchedule(new Date('2028-01-03T10:00:00Z'), new Date('2028-01-05T18:00:00Z'), 'UTC', fullDays)).toBe(true);
  expect(isWithinSchedule(new Date('2028-01-04T00:00:00Z'), new Date('2028-01-05T00:00:00Z'), 'UTC', fullDays)).toBe(true);

  const splitShift = [
    { dayOfWeek: 0, startMinute: 9 * 60, endMinute: 13 * 60 },
    { dayOfWeek: 0, startMinute: 14 * 60, endMinute: 18 * 60 },
  ];
  expect(isWithinSchedule(new Date('2028-01-03T10:00:00Z'), new Date('2028-01-03T13:00:00Z'), 'UTC', splitShift)).toBe(true);
  expect(isWithinSchedule(new Date('2028-01-03T12:00:00Z'), new Date('2028-01-03T15:00:00Z'), 'UTC', splitShift)).toBe(false);
});
