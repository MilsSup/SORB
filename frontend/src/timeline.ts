export const TIMELINE_START = 9;
export const TIMELINE_END = 19;
export const TIME_STEP = 0.25;

export interface DayWindow {
  start: number;
  end: number;
}

export interface TimelineSpan {
  start: number;
  duration: number;
}

export function formatTime(value: number) {
  const minutes = Math.round(value * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

export function snapTime(value: number, startHour = TIMELINE_START, endHour = TIMELINE_END) {
  return Math.max(startHour, Math.min(endHour, Math.round(value / TIME_STEP) * TIME_STEP));
}

export function timeAtPosition(
  clientX: number,
  left: number,
  width: number,
  startHour = TIMELINE_START,
  endHour = TIMELINE_END,
) {
  if (width <= 0) return startHour;
  return snapTime(startHour + ((clientX - left) / width) * (endHour - startHour), startHour, endHour);
}

/** 0 = Monday .. 6 = Sunday, matching backend schedule calculation. */
export function weekdayOfDay(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

export function parseClockHours(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours + minutes / 60;
}

export function mergeWorkingWindows(
  schedule: { dayOfWeek: number; startTime: string; endTime: string }[],
  dayOfWeek: number,
): DayWindow[] {
  const slots = schedule
    .filter(slot => slot.dayOfWeek === dayOfWeek)
    .map(slot => ({ start: parseClockHours(slot.startTime), end: parseClockHours(slot.endTime) }))
    .filter(slot => slot.end > slot.start)
    .sort((a, b) => a.start - b.start);

  const merged: DayWindow[] = [];
  for (const slot of slots) {
    const prev = merged.at(-1);
    if (prev && slot.start <= prev.end + 1e-6) {
      prev.end = Math.max(prev.end, slot.end);
    } else {
      merged.push({ ...slot });
    }
  }
  return merged;
}

export function closedScheduleWindows(working: DayWindow[], rangeStart: number, rangeEnd: number): TimelineSpan[] {
  const closed: TimelineSpan[] = [];
  let cursor = rangeStart;
  for (const slot of working) {
    const start = Math.max(rangeStart, slot.start);
    const end = Math.min(rangeEnd, slot.end);
    if (end <= start) continue;
    if (start > cursor + 1e-6) {
      closed.push({ start: cursor, duration: start - cursor });
    }
    cursor = Math.max(cursor, end);
  }
  if (cursor < rangeEnd - 1e-6) {
    closed.push({ start: cursor, duration: rangeEnd - cursor });
  }
  return closed;
}

export function isWithinWorkingWindows(working: DayWindow[], fromMinutes: number, toMinutes: number): boolean {
  return working.some(slot => Math.round(slot.start * 60) <= fromMinutes && toMinutes <= Math.round(slot.end * 60));
}

export function computeTimelineRange(
  intervals: DayWindow[][],
  defaultStart = TIMELINE_START,
  defaultEnd = TIMELINE_END,
): DayWindow {
  let start = defaultStart;
  let end = defaultEnd;
  for (const group of intervals) {
    for (const item of group) {
      start = Math.min(start, Math.floor(item.start));
      end = Math.max(end, Math.ceil(item.end));
    }
  }
  const clampedStart = Math.max(0, start);
  const clampedEnd = Math.min(24, Math.max(clampedStart + 1, end));
  return { start: clampedStart, end: clampedEnd };
}
