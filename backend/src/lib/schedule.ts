import { z } from 'zod';

export type ScheduleSlot = { dayOfWeek: number; startMinute: number; endMinute: number };
export type ScheduleSlotDto = { dayOfWeek: number; startTime: string; endTime: string };

export const DEFAULT_SCHEDULE: ScheduleSlot[] = [0, 1, 2, 3, 4].map(dayOfWeek => ({
  dayOfWeek,
  startMinute: 9 * 60,
  endMinute: 19 * 60,
}));

export const timeStringSchema = z.string().regex(/^(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'Укажите время в формате ЧЧ:ММ');

export const scheduleSlotInputSchema = z.strictObject({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: timeStringSchema,
  endTime: timeStringSchema,
}).refine(slot => parseMinutes(slot.startTime) < parseMinutes(slot.endTime), 'Окончание рабочего интервала должно быть позже начала');

export const scheduleInputSchema = z.array(scheduleSlotInputSchema).max(35).superRefine((slots, ctx) => {
  const byDay = new Map<number, { start: number; end: number }[]>();
  for (const slot of slots) {
    const start = parseMinutes(slot.startTime);
    const end = parseMinutes(slot.endTime);
    const list = byDay.get(slot.dayOfWeek) ?? [];
    for (const existing of list) {
      if (start < existing.end && end > existing.start) {
        ctx.addIssue({ code: 'custom', message: 'Рабочие интервалы в один день не должны пересекаться' });
        return;
      }
    }
    list.push({ start, end });
    byDay.set(slot.dayOfWeek, list);
  }
});

export function parseMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

export function formatMinutes(minutes: number): string {
  if (minutes === 1440) return '24:00';
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

export function toScheduleDto(slots: ScheduleSlot[]): ScheduleSlotDto[] {
  return [...slots]
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startMinute - b.startMinute)
    .map(slot => ({
      dayOfWeek: slot.dayOfWeek,
      startTime: formatMinutes(slot.startMinute),
      endTime: formatMinutes(slot.endMinute),
    }));
}

export function fromScheduleDto(slots: z.infer<typeof scheduleInputSchema>): ScheduleSlot[] {
  return slots.map(slot => ({
    dayOfWeek: slot.dayOfWeek,
    startMinute: parseMinutes(slot.startTime),
    endMinute: parseMinutes(slot.endTime),
  }));
}

export function resolveSchedule(hasCustom: boolean, rows: ScheduleSlot[]): ScheduleSlot[] {
  return hasCustom ? rows : DEFAULT_SCHEDULE;
}

function clockParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function localDayAndMinute(instant: Date, timeZone: string) {
  const p = clockParts(instant, timeZone);
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    minute: Number(p.hour) * 60 + Number(p.minute),
    hasFraction: Number(p.second) > 0 || instant.getUTCMilliseconds() > 0,
  };
}

function weekdayOfDay(day: string): number {
  return (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
}

function dayDiff(startDay: string, endDay: string): number {
  return Math.round((Date.parse(`${endDay}T12:00:00Z`) - Date.parse(`${startDay}T12:00:00Z`)) / 86_400_000);
}

function dayCovered(dayOfWeek: number, fromMinute: number, toMinute: number, slots: ScheduleSlot[]): boolean {
  const daySlots = slots
    .filter(slot => slot.dayOfWeek === dayOfWeek)
    .sort((a, b) => a.startMinute - b.startMinute);
  if (!daySlots.length) return false;
  const merged: { start: number; end: number }[] = [];
  for (const slot of daySlots) {
    const prev = merged.at(-1);
    if (prev && slot.startMinute <= prev.end) {
      prev.end = Math.max(prev.end, slot.endMinute);
    } else {
      merged.push({ start: slot.startMinute, end: slot.endMinute });
    }
  }
  return merged.some(window => window.start <= fromMinute && toMinute <= window.end);
}

export function isWithinSchedule(start: Date, end: Date, timeZone: string, slots: ScheduleSlot[]): boolean {
  if (end <= start) return false;
  const startLocal = localDayAndMinute(start, timeZone);
  const lastMs = new Date(end.getTime() - 1);
  const lastLocal = localDayAndMinute(lastMs, timeZone);
  const exactEndLocal = localDayAndMinute(end, timeZone);
  const endMinute = exactEndLocal.day > lastLocal.day
    ? 1440
    : exactEndLocal.minute + (exactEndLocal.hasFraction ? 1 : 0);

  if (startLocal.day === lastLocal.day) {
    return dayCovered(weekdayOfDay(startLocal.day), startLocal.minute, endMinute, slots);
  }

  const startWeekday = weekdayOfDay(startLocal.day);
  if (!dayCovered(startWeekday, startLocal.minute, 1440, slots)) return false;
  if (!dayCovered(weekdayOfDay(lastLocal.day), 0, endMinute, slots)) return false;

  const span = dayDiff(startLocal.day, lastLocal.day);
  for (let offset = 1; offset <= Math.min(7, span - 1); offset++) {
    if (!dayCovered((startWeekday + offset) % 7, 0, 1440, slots)) return false;
  }
  return true;
}
