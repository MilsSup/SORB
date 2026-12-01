import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { Link } from 'react-router-dom';
import { categories } from '../demo';
import { exceptionKindLabels, resourceTypes, type Booking, errorText } from '../api/client';
import { useWorkspace, useResources, useBookings } from '../api/workspace';
import { localDay, localTime, displayDate, shiftDay, startOfDay } from '../api/dates';
import type { ResourceCategory } from '../demo';
import { Icon } from '../ui';
import {
  closedScheduleWindows, computeTimelineRange, formatTime, isWithinWorkingWindows, mergeWorkingWindows,
  snapTime, timeAtPosition, TIME_STEP, weekdayOfDay,
} from '../timeline';
import { timeToMinutes } from '../time-input';
import { TimeInput } from './TimeInput';

type Props = { onEvent: (event: Booking) => void };
type DragState = { kind: 'pan' | 'cursor'; pointerId: number; startX: number; scrollLeft: number; moved: boolean };
const zoomLevels = [80, 112, 144];

export function CalendarPage({ onEvent }: Props) {
  const { org, user, day, changeDay } = useWorkspace();
  const zone = org!.timezone;
  const [fromUtc, toUtc] = useMemo(() => [startOfDay(day, zone), startOfDay(shiftDay(day, 1), zone)], [day, zone]);
  const resourcesQuery = useResources();
  const bookingsQuery = useBookings(fromUtc, toUtc);
  const bookings = (bookingsQuery.data ?? []).filter(booking => booking.status !== 'cancelled');
  const dayWeekday = weekdayOfDay(day);

  const rawResources = (resourcesQuery.data ?? []).map(resource => {
    const type = resourceTypes[resource.category];
    const hours = (iso: string) => (timeToMinutes(localTime(iso, zone)) ?? 0) / 60;
    const rawInterval = (startAt: string, endAt: string) => {
      if (Date.parse(endAt) <= Date.parse(fromUtc) || Date.parse(startAt) >= Date.parse(toUtc)) return null;
      const start = localDay(startAt, zone) < day ? 0 : hours(startAt);
      const end = localDay(endAt, zone) > day ? 24 : hours(endAt);
      return end > start ? { start, end } : null;
    };
    const working = mergeWorkingWindows(resource.schedule ?? [], dayWeekday);
    const rawEvents = bookings
      .filter(booking => booking.resources.some(r => r.id === resource.id && r.approvalStatus !== 'rejected'))
      .flatMap(booking => {
        const span = rawInterval(booking.startAt, booking.endAt);
        if (!span) return [];
        return [{
          booking,
          id: booking.id,
          title: booking.name,
          owner: booking.author.name,
          ...span,
          tone: booking.status === 'pending' || booking.status === 'revision' ? 'amber' : booking.author.id === user.id ? 'green' : 'purple',
        }];
      });
    const rawExceptions = (resource.exceptions ?? []).flatMap(ex => {
      const span = rawInterval(ex.startAt, ex.endAt);
      if (!span) return [];
      return [{ id: ex.id, title: exceptionKindLabels[ex.kind], owner: ex.reason ?? 'Недоступен', ...span }];
    });
    const scheduleSummary = working.length
      ? working.map(slot => `${formatTime(slot.start)}–${formatTime(slot.end)}`).join(', ')
      : 'Выходной';
    const meta = [scheduleSummary, resource.description ?? resource.location ?? ''].filter(Boolean).join(' · ');
    return { id: resource.id, name: resource.name, meta, icon: type.icon, category: type.group, working, rawEvents, rawExceptions };
  });

  const { start: timelineStart, end: timelineEnd } = computeTimelineRange(
    rawResources.flatMap(r => [r.working, r.rawEvents, r.rawExceptions]),
  );
  const hoursCount = timelineEnd - timelineStart;
  const clipToTimeline = (start: number, end: number) => {
    const visibleStart = Math.max(timelineStart, start);
    const visibleEnd = Math.min(timelineEnd, end);
    return visibleEnd > visibleStart ? { start: visibleStart, duration: visibleEnd - visibleStart } : null;
  };
  const resources = rawResources.map(resource => ({
    ...resource,
    closed: closedScheduleWindows(resource.working, timelineStart, timelineEnd),
    events: resource.rawEvents.flatMap(ev => {
      const clipped = clipToTimeline(ev.start, ev.end);
      return clipped ? [{ ...ev, ...clipped }] : [];
    }),
    exceptions: resource.rawExceptions.flatMap(ex => {
      const clipped = clipToTimeline(ex.start, ex.end);
      return clipped ? [{ ...ex, ...clipped }] : [];
    }),
  }));

  const visibleDate = displayDate(fromUtc, zone, { day: 'numeric', month: 'long', year: 'numeric' });
  const myBookings = bookings.filter(booking => booking.author.id === user.id || booking.assignedUserId === user.id);
  const [category, setCategory] = useState<ResourceCategory | 'all'>('all');
  const [query, setQuery] = useState('');
  const [onlyAvailable, setOnlyAvailable] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [availableFrom, setAvailableFrom] = useState('09:00');
  const [availableTo, setAvailableTo] = useState('10:00');
  const [selectedTime, setSelectedTime] = useState(12.5);
  const [zoom, setZoom] = useState(0);
  const [panning, setPanning] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const axisRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressClick = useRef(false);

  const cursorTime = snapTime(selectedTime, timelineStart, timelineEnd);
  const minTimeLabel = formatTime(timelineStart);
  const maxTimeLabel = timelineEnd === 24 ? '23:59' : formatTime(timelineEnd);
  const fromMinutes = timeToMinutes(availableFrom);
  const toMinutes = timeToMinutes(availableTo);
  const from = (fromMinutes ?? NaN) / 60;
  const to = (toMinutes ?? NaN) / 60;
  const validInterval = fromMinutes !== null && toMinutes !== null
    && fromMinutes >= timelineStart * 60 && toMinutes <= timelineEnd * 60 && fromMinutes < toMinutes;
  const filtered = resources.filter(resource => (category === 'all' || category === resource.category)
    && resource.name.toLocaleLowerCase('ru').includes(query.toLocaleLowerCase('ru'))
    && (!onlyAvailable || (validInterval
      && isWithinWorkingWindows(resource.working, fromMinutes!, toMinutes!)
      && !resource.events.some(event => event.start < to && event.start + event.duration > from)
      && !resource.exceptions.some(ex => ex.start < to && ex.start + ex.duration > from))));

  function selectAt(clientX: number) {
    const bounds = axisRef.current?.getBoundingClientRect();
    if (bounds) setSelectedTime(timeAtPosition(clientX, bounds.left, bounds.width, timelineStart, timelineEnd));
  }

  function beginPan(event: PointerEvent<HTMLDivElement>) {
    const target = event.target as Element;
    suppressClick.current = false;
    if (event.button !== 0 || event.pointerType === 'touch' || target.closest('button, a, input, select, label, .resource-label, .resource-column-heading')) return;
    if (!target.closest('.resource-track, .hour-headings')) return;
    if (event.currentTarget.scrollWidth <= event.currentTarget.clientWidth + 1) return;
    dragRef.current = { kind: 'pan', pointerId: event.pointerId, startX: event.clientX, scrollLeft: event.currentTarget.scrollLeft, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function beginCursor(event: PointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    suppressClick.current = false;
    dragRef.current = { kind: 'cursor', pointerId: event.pointerId, startX: event.clientX, scrollLeft: 0, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    event.preventDefault();
    event.stopPropagation();
  }

  function movePointer(event: PointerEvent<HTMLElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.kind === 'cursor') {
      selectAt(event.clientX);
      return;
    }
    if (Math.abs(event.clientX - drag.startX) > 5) drag.moved = true;
    if (drag.moved && scrollRef.current) {
      setPanning(true);
      scrollRef.current.scrollLeft = drag.scrollLeft - (event.clientX - drag.startX);
    }
  }

  function endPointer(event: PointerEvent<HTMLElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.kind === 'cursor' || !drag.moved) selectAt(event.clientX);
    suppressClick.current = drag.kind === 'pan' && drag.moved;
    dragRef.current = null;
    setPanning(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function cancelPointer() {
    dragRef.current = null;
    suppressClick.current = false;
    setPanning(false);
  }

  function moveWithKey(event: KeyboardEvent<HTMLButtonElement>) {
    const increment = event.shiftKey ? 1 : TIME_STEP;
    const value = ({
      ArrowLeft: cursorTime - increment,
      ArrowDown: cursorTime - increment,
      ArrowRight: cursorTime + increment,
      ArrowUp: cursorTime + increment,
      Home: timelineStart,
      End: timelineEnd,
    } as Record<string, number>)[event.key];
    if (value === undefined) return;
    event.preventDefault();
    const next = snapTime(value, timelineStart, timelineEnd);
    setSelectedTime(next);
    const viewport = scrollRef.current;
    const axis = axisRef.current?.getBoundingClientRect();
    if (viewport && axis) {
      const bounds = viewport.getBoundingClientRect();
      const labels = viewport.querySelector('.resource-column-heading')?.getBoundingClientRect().width ?? 0;
      const x = axis.left + ((next - timelineStart) / hoursCount) * axis.width;
      if (x > bounds.right - 22) viewport.scrollLeft += x - bounds.right + 22;
      else if (x < bounds.left + labels + 22) viewport.scrollLeft -= bounds.left + labels + 22 - x;
    }
  }

  function scrollHour(direction: number) {
    const width = axisRef.current?.getBoundingClientRect().width ?? 800;
    scrollRef.current?.scrollBy({ left: direction * (width / hoursCount), behavior: 'smooth' });
  }

  const pct = (hours: number) => `${(hours / hoursCount) * 100}%`;

  if (resourcesQuery.isError || bookingsQuery.isError) return <div className="empty-state" role="alert"><p>{errorText(resourcesQuery.error ?? bookingsQuery.error)}</p><button className="button" onClick={()=>{void resourcesQuery.refetch();void bookingsQuery.refetch();}}>Повторить</button></div>;
  if (resourcesQuery.isPending || bookingsQuery.isPending) return <div className="empty-state" role="status">Загружаем календарь…</div>;
  return <div className="calendar-page">
    <div className="calendar-navigation">
      <div className="category-tabs" aria-label="Категории ресурсов">{categories.map(item => <button type="button" key={item.id} aria-pressed={category === item.id} className={category === item.id ? 'category-tab active' : 'category-tab'} onClick={() => setCategory(item.id)}><Icon name={item.icon} size={18} /><span>{item.label}</span><small>{item.id === 'all' ? resources.length : resources.filter(r=>r.category===item.id).length}</small></button>)}</div>
    </div>
    <div className="calendar-layout">
      <section className="calendar-panel" aria-label={`Календарь ресурсов на ${visibleDate}`}>
        <div className="calendar-toolbar">
          <div className="calendar-date"><span className="calendar-date-icon" aria-hidden="true"><Icon name="calendar" size={22} /></span><div><h2>{visibleDate}</h2><span className="weekday">{displayDate(fromUtc,zone,{weekday:'long'})} · {zone}</span></div></div>
          <div className="calendar-date-actions"><input type="date" className="calendar-connected-date" aria-label="Дата календаря" value={day} onChange={event=>changeDay(event.target.value)} /><button className="button" onClick={()=>changeDay(localDay(new Date(),zone))}>Сегодня</button>
            <div className="timeline-zoom"><button className="icon-button small" aria-label="Уменьшить масштаб" disabled={zoom === 0} onClick={() => setZoom(zoom - 1)}>−</button><span>{zoom === 0 ? '100%' : zoom === 1 ? '140%' : '180%'}</span><button className="icon-button small" aria-label="Увеличить масштаб" disabled={zoom === zoomLevels.length - 1} onClick={() => setZoom(zoom + 1)}>+</button></div>
            <div className="day-arrows"><button className="icon-button small" aria-label="Прокрутить шкалу на час назад" title="Прокрутить расписание на час назад" onClick={() => scrollHour(-1)}><Icon name="chevron-left" size={18} /></button><button className="icon-button small" aria-label="Прокрутить шкалу на час вперёд" title="Прокрутить расписание на час вперёд" onClick={() => scrollHour(1)}><Icon name="chevron-right" size={18} /></button></div>
          </div>
        </div>
        <div className="calendar-subtoolbar">
          <label className="resource-search"><Icon name="search" size={18} /><input aria-label="Поиск ресурса в календаре" value={query} onChange={event => setQuery(event.target.value)} placeholder="Найти ресурс" /></label>
          <div className="calendar-subtools"><button className={`availability-button${filtersOpen ? ' selected' : ''}`} aria-label="Фильтры доступности" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}><Icon name="filter" size={18} /><span className="availability-label-wide">Свободное время</span><span className="availability-label-narrow">Фильтры</span>{onlyAvailable && <span className="connection-dot" />}</button></div>
        </div>
        {filtersOpen && <div className="calendar-filter-row availability-filter"><label className="availability-checkbox"><input type="checkbox" checked={onlyAvailable} onChange={event => setOnlyAvailable(event.target.checked)} />Свободны весь интервал</label><div className="availability-times"><TimeInput label="Начало интервала доступности" min={minTimeLabel} max={maxTimeLabel} value={availableFrom} onChange={setAvailableFrom} required /><TimeInput label="Конец интервала доступности" min={minTimeLabel} max={maxTimeLabel} after={availableFrom} value={availableTo} onChange={setAvailableTo} required /></div>{!validInterval && <p className="availability-error" role="alert">Окончание должно быть позже начала в пределах {minTimeLabel}–{maxTimeLabel}.</p>}{onlyAvailable && validInterval && <p className="availability-result" role="status">{availableFrom}–{availableTo}: свободно {filtered.length} из {resources.length} ресурсов.</p>}</div>}
        <div className={`timeline-scroll${panning ? ' is-panning' : ''}`} ref={scrollRef} onPointerDown={beginPan} onPointerMove={movePointer} onPointerUp={endPointer} onPointerCancel={cancelPointer} onLostPointerCapture={() => { if (dragRef.current) cancelPointer(); }} onKeyDownCapture={() => { suppressClick.current = false; }} onClickCapture={event => { if (suppressClick.current) { event.stopPropagation(); suppressClick.current = false; } }}>
          <div className="timeline" style={{ '--hour-pixels': `${zoomLevels[zoom]}px`, '--hours-count': String(hoursCount) } as CSSProperties}>
            <div className="timeline-heading"><div className="resource-column-heading">Ресурс <span>{filtered.length}</span></div><div className="hour-headings" ref={axisRef} onClick={event => { if (!dragRef.current && !suppressClick.current) selectAt(event.clientX); }}>{Array.from({ length: hoursCount }, (_, index) => <span key={index}>{formatTime(index + timelineStart)}</span>)}</div></div>
            <div className="timeline-body">
              {filtered.map((resource, index) => <div key={resource.id} className={`resource-row${index === 0 || resource.category !== filtered[index - 1].category ? ' category-start' : ''}`}>
                <div className="resource-label"><span className={`resource-icon resource-icon-${resource.category}`}><Icon name={resource.icon} size={18} /></span><div><strong>{resource.name}</strong><small title={resource.meta}>{resource.meta}</small></div></div>
                <div className="resource-track" onClick={event => { if (!suppressClick.current && !(event.target as Element).closest('button')) selectAt(event.clientX); }}>
                  <div className="hour-lines" aria-hidden="true" />
                  {resource.closed.map((block, idx) => <div key={`closed-${idx}`} className="calendar-off-hours" style={{ left: pct(block.start - timelineStart), width: pct(block.duration) }} title={`Нерабочее время · ${formatTime(block.start)}–${formatTime(block.start + block.duration)}`} />)}
                  {resource.exceptions.map(ex => <div key={`ex-${ex.id}`} className="calendar-event event-neutral" style={{ left: pct(ex.start - timelineStart), width: `calc(${pct(ex.duration)} - 5px)` }} title={`${ex.title} · ${formatTime(ex.start)}–${formatTime(ex.start + ex.duration)}${ex.owner ? ` · ${ex.owner}` : ''}`}><span className="event-time">{formatTime(ex.start)}–{formatTime(ex.start + ex.duration)}</span><strong>{ex.title}</strong><span className="event-owner">{ex.owner}</span></div>)}
                  {resource.events.map((event, eventIndex) => <button key={`${event.id}-${eventIndex}`} type="button" className={`calendar-event event-${event.tone}`} style={{ left: pct(event.start - timelineStart), width: `calc(${pct(event.duration)} - 5px)` }} onClick={() => onEvent(event.booking)} aria-label={`${event.title}, ${resource.name}, ${formatTime(event.start)}–${formatTime(event.start + event.duration)}`} title={`${event.title} · ${formatTime(event.start)}–${formatTime(event.start + event.duration)}`}><span className="event-time">{formatTime(event.start)}–{formatTime(event.start + event.duration)}{event.tone === 'amber' && <Icon name="clock" size={11} />}</span><strong>{event.title}</strong><span className="event-owner">{event.owner}</span></button>)}
                </div>
              </div>)}
              {filtered.length === 0 && <div className="empty-state"><Icon name="search" size={24} /><h3>Ресурсы не найдены</h3><p>Измените название или фильтры.</p><button className="button" onClick={() => { setQuery(''); setCategory('all'); setOnlyAvailable(false); }}>Сбросить фильтры</button></div>}
              {filtered.length > 0 && <div className={`time-cursor${cursorTime === timelineEnd ? ' at-end' : cursorTime === timelineStart ? ' at-start' : ''}`} style={{ left: `calc(var(--resource-width) + (100% - var(--resource-width)) * ${(cursorTime - timelineStart) / hoursCount})` }}><button type="button" className="time-cursor-slider" role="slider" aria-label="Выбранное время" aria-valuemin={timelineStart} aria-valuemax={timelineEnd} aria-valuenow={cursorTime} aria-valuetext={formatTime(cursorTime)} onPointerDown={beginCursor} onPointerMove={movePointer} onPointerUp={endPointer} onPointerCancel={cancelPointer} onLostPointerCapture={() => { if (dragRef.current) cancelPointer(); }} onKeyDown={moveWithKey}><span className="time-cursor-value">{formatTime(cursorTime)}</span></button></div>}
            </div>
          </div>
        </div>
        <div className="calendar-footer"><div className="calendar-legend"><span><i className="legend-green" />Мои бронирования</span><span><i className="legend-amber" />На согласовании</span><span><i className="legend-purple" />Бронирования коллег</span><span><i className="legend-off-hours" />Нерабочее время</span></div><span className="timeline-instruction">Нажмите на бронь, чтобы посмотреть подробности</span></div>
      </section>
      <aside className="day-sidebar" aria-label="Ваши планы на день">
        <section className="my-day-card">
          <div className="section-label"><h2>Мои бронирования</h2><span>{displayDate(fromUtc,zone,{day:'numeric',month:'long'})}</span></div>
          <div className="day-bookings-list">{myBookings.map(booking=><button key={booking.id} className="day-booking" onClick={()=>onEvent(booking)}><span className="day-booking-time"><Icon name="clock" size={15}/>{localTime(booking.startAt,zone)}–{localTime(booking.endAt,zone)}</span><strong>{booking.name}</strong><span className="day-booking-resources">{booking.resources.map(r=>r.name).join(' · ')}</span><span className="day-booking-action">Подробнее</span></button>)}{!myBookings.length && !bookingsQuery.isPending && !bookingsQuery.isError && <p>На этот день бронирований нет.</p>}</div>
          <Link className="all-bookings-link" to="/bookings">Все мои бронирования</Link>
        </section>
      </aside>
    </div>
  </div>;
}
