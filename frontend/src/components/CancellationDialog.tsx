import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorText, type Booking } from '../api/client';
import { displayDate, localDay, localTime } from '../api/dates';
import { useWorkspace } from '../api/workspace';
import { Icon } from '../ui';

export function CancellationDialog({ booking, onClose }: { booking: Booking; onClose: () => void }) {
  const { org, user } = useWorkspace();
  const cache = useQueryClient();
  const zone = org?.timezone ?? 'UTC';
  const ref = useRef<HTMLDialogElement>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => { dialog?.close(); if (opener instanceof HTMLElement && opener.isConnected) opener.focus(); };
  }, []);

  const close = () => { if (!busy) onClose(); };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !org) return;
    const values = new FormData(event.currentTarget);
    const reason = String(values.get('reason') ?? '').trim();
    setBusy(true);
    setNotice('');
    try {
      await api.post(`/organizations/${org.id}/bookings/${booking.id}/cancel`, reason ? { reason } : {});
      await cache.invalidateQueries({ queryKey: ['bookings', org.id] });
      await cache.invalidateQueries({ queryKey: ['approvals', org.id] });
      await cache.invalidateQueries({ queryKey: ['notifications', org.id] });
      onClose();
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const sameDay = localDay(booking.startAt, zone) === localDay(booking.endAt, zone);
  const interval = `${displayDate(booking.startAt, zone)} · ${localTime(booking.startAt, zone)}–${sameDay ? '' : displayDate(booking.endAt, zone) + ' '}${localTime(booking.endAt, zone)} · ${zone}`;

  return <dialog ref={ref} className="preview-dialog cancellation-dialog" aria-labelledby="cancel-title" onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="dialog-header"><div><span className="eyebrow">#{booking.id}{org ? ` · ${org.name}` : ''}</span><h2 id="cancel-title">Отменить бронирование?</h2></div><button className="icon-button" aria-label="Закрыть окно отмены" disabled={busy} onClick={close}><Icon name="x" /></button></div>
    <form className="cancellation-content" onSubmit={submit}>
      <h3>{booking.name}</h3><p className="cancel-interval"><Icon name="calendar" size={17} />{interval}</p>
      {booking.author.id !== user.id && <div className="inline-notice"><Icon name="shield" size={18} /><p>Вы отменяете заявку другого участника. Действие будет записано в истории.</p></div>}
      <p className="cancel-explanation">Будет отменена вся заявка: время перечисленных ресурсов освободится, а запись останется в истории со статусом «Отменено».</p>
      <ul className="cancel-resource-list">{booking.resources.map(resource => <li key={resource.id}><Icon name="layers" size={15} />{resource.name}</li>)}</ul>
      <label className="field">Причина отмены <span className="optional">необязательно</span><textarea name="reason" rows={3} maxLength={1000} disabled={busy} placeholder="Например, планы изменились" /></label>
      {notice && <div className="cancel-error" role="alert">{notice}</div>}
      <div className="dialog-footer"><div className="cancel-actions"><button type="button" className="button" autoFocus disabled={busy} onClick={close}>Оставить бронирование</button><button type="submit" className="button button-danger" disabled={busy}>{busy ? 'Отменяем…' : notice ? 'Повторить отмену' : 'Подтвердить отмену'}</button></div></div>
    </form>
  </dialog>;
}
