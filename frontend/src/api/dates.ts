function clockParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(instant);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}
export function localDay(instant: Date | string, zone: string) {
  const p = clockParts(new Date(instant), zone);
  return [p.year, p.month, p.day].join('-');
}
export function localTime(instant: string, zone: string) {
  const p = clockParts(new Date(instant), zone);
  return p.hour + ':' + p.minute;
}
export function shiftDay(day: string, delta: number) {
  const date = new Date(day + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0,10);
}
export function displayDate(instant: string, zone: string, options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'long', year: 'numeric' }) {
  return new Intl.DateTimeFormat('ru', { ...options, timeZone: zone }).format(new Date(instant));
}
export function toInstant(day: string, time: string, zone: string) {
  const target = Date.parse(day + 'T' + time + ':00Z');
  if (!Number.isFinite(target)) throw new Error('Укажите дату и время.');
  // Offsets on both sides of a daylight-saving transition identify gaps and repeated local times.
  const offsets = new Set([-86400000, 0, 86400000].map(delta => {
    const sample = new Date(target + delta);
    const p = clockParts(sample, zone);
    return Date.parse(p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+':00Z') - sample.getTime();
  }));
  const matches = [...offsets].map(offset => new Date(target - offset).toISOString()).filter(iso => localDay(iso, zone) === day && localTime(iso, zone) === time);
  if (!matches.length) throw new Error('В выбранном часовом поясе этого местного времени не существует.');
  return matches.sort()[0];
}
export function startOfDay(day: string, zone: string) {
  // Find the first instant of the civil day, including zones that advance at midnight.
  let left = Date.parse(day + 'T00:00:00Z') - 36 * 3600000;
  let right = left + 72 * 3600000;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (localDay(new Date(mid), zone) < day) left = mid;
    else right = mid;
  }
  return new Date(right).toISOString();
}
