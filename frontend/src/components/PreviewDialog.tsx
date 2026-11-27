import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorText, initials, resourceTypes, type Booking } from '../api/client';
import { displayDate, localTime, localDay, toInstant } from '../api/dates';
import { useResources, useWorkspace } from '../api/workspace';
import { Icon, StatusBadge } from '../ui';
import { TimeInput } from './TimeInput';

export type DialogState = { type: 'booking' } | { type: 'event'; event: Booking } | { type: 'search' } | { type: 'help' };
interface Props { state: DialogState; onClose: () => void; onCancelBooking: (booking:Booking) => void }

export function PreviewDialog({ state, onClose, onCancelBooking }: Props) {
  const { org, day, changeDay } = useWorkspace();
  const zone = org?.timezone ?? 'UTC';
  const resources = useResources();
  const cache = useQueryClient();
  const ref = useRef<HTMLDialogElement>(null);
  const draft = useRef<{key:string; requestId:string} | null>(null);
  const [search,setSearch] = useState('');
  const [date,setDate] = useState(day);
  const [selected,setSelected] = useState<number[]>([]);
  const [start,setStart] = useState('10:00');
  const [end,setEnd] = useState('11:00');
  const [notice,setNotice] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !org || !selected.length) return;
    const values = new FormData(e.currentTarget);
    setBusy(true);
    setNotice('');
    try {
      const input = { name:String(values.get('name')).trim(), description:String(values.get('description') ?? '').trim(),
        resourceIds:[...selected].sort((a,b)=>a-b), startAt:toInstant(date,start,zone), endAt:toInstant(date,end,zone) };
      const key = JSON.stringify(input);
      if (draft.current?.key !== key) draft.current = { key, requestId:crypto.randomUUID() };
      await api.post('/organizations/'+org.id+'/bookings', { ...input, requestId:draft.current.requestId });
      changeDay(date);
      await cache.invalidateQueries({ queryKey:['bookings',org.id] });
      onClose();
    } catch (err) { setNotice(errorText(err)); } finally { setBusy(false); }
  }
  const booking = state.type === 'event' ? state.event : null;
  const title = booking?.name ?? (state.type==='booking'?'Новое бронирование':state.type==='search'?'Поиск по пространству':'Работа с бронированиями');
  const close = () => { if (!busy) onClose(); };
  const available = resources.data ?? [];
  return <dialog ref={ref} aria-labelledby="dialog-title" className={'preview-dialog dialog-'+state.type} onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget)close();}}>
    <div className="dialog-header"><div><span className="eyebrow">{org?.name}</span><h2 id="dialog-title">{title}</h2></div><button className="icon-button" aria-label="Закрыть окно" disabled={busy} onClick={close}><Icon name="x"/></button></div>
    {state.type==='booking'&&<form className="booking-form" onSubmit={submit}>
      <label className="field">Название<input name="name" maxLength={255} required placeholder="Например, встреча проектной группы"/></label>
      <div className="form-columns"><label className="field">Дата<input type="date" required value={date} onChange={e=>setDate(e.target.value)}/></label><TimeInput className="field" label="Начало" value={start} onChange={setStart} required/><TimeInput className="field" label="Окончание" value={end} after={start} onChange={setEnd} required/></div>
      <p className="field-hint"><Icon name="clock" size={14}/>{zone}. Один интервал для всех ресурсов.</p>
      <fieldset className="resource-picker"><legend>Ресурсы <span>{selected.length} выбрано</span></legend>{resources.isPending&&<p role="status">Загружаем ресурсы…</p>}{resources.isError&&<p role="alert">{errorText(resources.error)} <button type="button" onClick={()=>void resources.refetch()}>Повторить</button></p>}{resources.isSuccess&&!available.length&&<p>В организации пока нет ресурсов.</p>}
      {available.map(r=><label key={r.id}><input type="checkbox" checked={selected.includes(r.id)} onChange={()=>setSelected(ids=>ids.includes(r.id)?ids.filter(id=>id!==r.id):[...ids,r.id])}/><span className="resource-icon"><Icon name={resourceTypes[r.category].icon} size={18}/></span><span><strong>{r.name}</strong><small>{r.requiresApproval?'На согласование':'Автоподтверждение'}</small></span><Icon name={selected.includes(r.id)?'check':'plus'} size={16}/></label>)}</fieldset>
      <label className="field">Описание <span className="optional">необязательно</span><textarea name="description" maxLength={4000} rows={3}/></label>
      {notice&&<p className="booking-preview-notice" role="alert">{notice}</p>}
      <div className="dialog-footer"><button className="button button-primary" disabled={busy||!selected.length} type="submit">{busy?'Создаём…':'Создать бронирование'}<Icon name="arrow-right" size={16}/></button></div></form>}
    {booking&&<div className="event-details"><StatusBadge status={booking.status}/><div className="event-date-info"><Icon name="calendar"/><div><strong>{displayDate(booking.startAt,zone)}</strong><span>{localTime(booking.startAt,zone)}–{localDay(booking.startAt,zone)!==localDay(booking.endAt,zone)&&displayDate(booking.endAt,zone)+' '}{localTime(booking.endAt,zone)} · {zone}</span></div></div>
    {booking.description&&<p>{booking.description}</p>}<h3>Ресурсы в заявке <span>{booking.resources.length}</span></h3><div className="detail-resource-list">{booking.resources.map(r=><div key={r.id}><span className="resource-icon"><Icon name="layers"/></span><strong>{r.name}</strong></div>)}</div>
    <div className="event-author"><span className="avatar">{initials(booking.author.name)}</span><div><small>Автор бронирования</small><strong>{booking.author.name}</strong></div></div>{booking.cancellationReason&&<p>Причина отмены: {booking.cancellationReason}</p>}<div className="dialog-footer"><div className="event-detail-actions">{booking.canCancel&&<button className="button button-danger-outline" onClick={()=>onCancelBooking(booking)}>Отменить бронирование</button>}<button className="button" onClick={close}>Закрыть</button></div></div></div>}
    {state.type==='search'&&<div className="global-search"><label className="field">Название ресурса<input value={search} onChange={e=>setSearch(e.target.value)}/></label>{resources.isError&&<p role="alert">{errorText(resources.error)}</p>}{available.filter(r=>r.name.toLowerCase().includes(search.toLowerCase())).map(r=><Link key={r.id} to="/resources" onClick={close}>{r.name}<Icon name={resourceTypes[r.category].icon}/></Link>)}</div>}
    {state.type==='help'&&<div className="help-content"><p>Выберите дату в календаре. Нажмите «Новое бронирование», укажите интервал и отметьте нужные ресурсы. Созданная заявка появится в календаре и в разделе «Мои бронирования».</p></div>}
  </dialog>;
}

