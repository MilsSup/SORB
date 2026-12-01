import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { api, errorText, exceptionKindLabels, type Resource, type ResourceException } from '../api/client';
import { displayDate, localDay, localTime, toInstant } from '../api/dates';
import { useWorkspace } from '../api/workspace';
import { Icon } from '../ui';
import { TimeInput } from './TimeInput';

type AffectedBooking = { id: number; name: string; startAt: string; endAt: string; status: 'confirmed' | 'pending' };

export function ResourceExceptionDialog({ resource, onClose }: { resource: Resource; onClose: () => void }) {
  const { org, day } = useWorkspace();
  const zone = org?.timezone ?? 'UTC';
  const cache = useQueryClient();
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);

  const [kind, setKind] = useState<ResourceException['kind']>('maintenance');
  const [reason, setReason] = useState('');
  const [startDate, setStartDate] = useState(day);
  const [startTime, setStartTime] = useState('09:00');
  const [endDate, setEndDate] = useState(day);
  const [endTime, setEndTime] = useState('18:00');
  const [affected, setAffected] = useState<AffectedBooking[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);

  const close = () => { if (!busy) onClose(); };

  async function submitException(confirmAffected: boolean) {
    if (!org || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const startAt = toInstant(startDate, startTime, zone);
      const endAt = toInstant(endDate, endTime, zone);
      await api.post(`/organizations/${org.id}/resources/${resource.id}/exceptions`, {
        kind,
        reason: reason.trim() || null,
        startAt,
        endAt,
        ...(confirmAffected ? { confirmAffected: true } : {}),
      });
      await cache.invalidateQueries({ queryKey: ['resources', org.id] });
      await cache.invalidateQueries({ queryKey: ['bookings', org.id] });
      setAffected(null);
      setReason('');
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 409 && Array.isArray(err.response.data?.affectedBookings)) {
        setAffected(err.response.data.affectedBookings as AffectedBooking[]);
        setNotice(String(err.response.data?.error ?? 'На выбранный интервал есть бронирования.'));
      } else {
        setNotice(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function removeException(exceptionId: number) {
    if (!org || busy) return;
    setBusy(true);
    setNotice('');
    try {
      await api.delete(`/organizations/${org.id}/resources/${resource.id}/exceptions/${exceptionId}`);
      await cache.invalidateQueries({ queryKey: ['resources', org.id] });
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitException(false);
  }

  return <dialog ref={dialogRef} className="preview-dialog" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="dialog-header">
      <div><span className="eyebrow">{resource.name}</span><h2 id={`${id}-title`}>Исключения и обслуживание</h2></div>
      <button type="button" className="icon-button" aria-label="Закрыть окно исключений" disabled={busy} onClick={close}><Icon name="x" /></button>
    </div>
    <div className="booking-form">
      {resource.exceptions.length > 0 && <>
        <h3>Запланированные периоды недоступности</h3>
        <div className="detail-resource-list">
          {resource.exceptions.map(ex => {
            const sameDay = localDay(ex.startAt, zone) === localDay(ex.endAt, zone);
            const interval = `${displayDate(ex.startAt, zone)} ${localTime(ex.startAt, zone)}–${sameDay ? '' : displayDate(ex.endAt, zone) + ' '}${localTime(ex.endAt, zone)}`;
            return <div key={ex.id}>
              <div><strong>{exceptionKindLabels[ex.kind]} · {interval}</strong><small>{ex.reason || 'Без комментария'}</small></div>
              <button type="button" className="button button-small" disabled={busy} onClick={() => void removeException(ex.id)}>Удалить</button>
            </div>;
          })}
        </div>
      </>}

      <form onSubmit={handleSubmit}>
        <label className="field">Причина недоступности
          <select value={kind} onChange={event => { setKind(event.target.value as ResourceException['kind']); setAffected(null); }}>
            <option value="maintenance">Обслуживание</option>
            <option value="repair">Ремонт</option>
            <option value="absence">Отсутствие специалиста</option>
            <option value="holiday">Выходной</option>
          </select>
        </label>
        <div className="form-columns">
          <label className="field">Дата начала<input type="date" required value={startDate} onChange={event => { setStartDate(event.target.value); setAffected(null); }} /></label>
          <TimeInput className="field" label="Начало" value={startTime} onChange={value => { setStartTime(value); setAffected(null); }} required />
          <TimeInput className="field" label="Окончание" value={endTime} after={startDate === endDate ? startTime : undefined} onChange={value => { setEndTime(value); setAffected(null); }} required />
        </div>
        <label className="field">Дата окончания<input type="date" required value={endDate} onChange={event => { setEndDate(event.target.value); setAffected(null); }} /></label>
        <label className="field">Комментарий <span className="optional">необязательно</span><input maxLength={500} value={reason} onChange={event => setReason(event.target.value)} placeholder="Например, плановая калибровка" /></label>
        {notice && <p className="booking-preview-notice" role="alert">{notice}</p>}
        {affected && <div className="detail-resource-list" aria-live="polite">
          <h3>Затронутые бронирования ({affected.length})</h3>
          {affected.map(item => <div key={item.id}>
            <div><strong>#{item.id} · {item.name}</strong><small>{displayDate(item.startAt, zone)} {localTime(item.startAt, zone)}–{localTime(item.endAt, zone)}</small></div>
          </div>)}
        </div>}
        <div className="dialog-footer">
          <button type="button" className="button" disabled={busy} onClick={close}>Закрыть</button>
          {affected
            ? <button type="button" className="button button-danger" disabled={busy} onClick={() => void submitException(true)}>{busy ? 'Применяем…' : 'Подтвердить недоступность'}</button>
            : <button type="submit" className="button button-primary" disabled={busy}>{busy ? 'Добавляем…' : 'Добавить период'}</button>}
        </div>
      </form>
    </div>
  </dialog>;
}
