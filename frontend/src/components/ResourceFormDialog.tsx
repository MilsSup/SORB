import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ACCEPTED_IMAGE_TYPES, api, errorText, formatFileSize, MAX_RESOURCE_IMAGE_BYTES, MAX_RESOURCE_IMAGES,
  type Resource, type ResourceMedia,
} from '../api/client';
import { useGroups, useMembers, useResources, useWorkspace } from '../api/workspace';
import { isTimeRangeValid } from '../time-input';
import { Icon } from '../ui';
import { ResourceMediaImage } from './ResourceMedia';
import './resource-form.css';
import { TimeInput } from './TimeInput';

const resourceTypeOptions: { value: Resource['category']; label: string; icon: string }[] = [
  { value: 'room', label: 'Помещение', icon: 'building' },
  { value: 'equipment', label: 'Оборудование', icon: 'camera' },
  { value: 'specialist', label: 'Специалист', icon: 'user' },
  { value: 'zone', label: 'Спецзона', icon: 'layers' },
];

export function ResourceFormDialog({ resource, onClose }: { resource?: Resource; onClose: () => void }) {
  const { org } = useWorkspace();
  const isManager = org?.role === 'OWNER' || org?.role === 'ADMIN';
  const cache = useQueryClient();
  const resourcesQuery = useResources();
  const groupsQuery = useGroups();
  const membersQuery = useMembers();

  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const savedResourceIdRef = useRef<number | null>(resource?.id ?? null);
  const queuedUrlsRef = useRef<string[]>([]);

  const [type, setType] = useState<Resource['category']>(resource?.category ?? 'equipment');
  const [selectedGroupIds, setSelectedGroupIds] = useState<number[]>(resource?.groups.map(g => g.id) ?? []);
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroup, setNewGroup] = useState('');
  const [groupError, setGroupError] = useState('');
  const [groupBusy, setGroupBusy] = useState(false);

  const [approval, setApproval] = useState<'automatic' | 'responsible'>(resource?.requiresApproval ? 'responsible' : 'automatic');
  const [responsibleIds, setResponsibleIds] = useState<string[]>(resource?.responsibleUsers.map(u => u.userId) ?? []);

  const initialDays = resource && !resource.useOrganizationSchedule && resource.schedule.length
    ? resource.schedule.map(slot => slot.dayOfWeek)
    : [0, 1, 2, 3, 4];
  const [scheduleMode, setScheduleMode] = useState<'organization' | 'custom'>(resource && !resource.useOrganizationSchedule ? 'custom' : 'organization');
  const [days, setDays] = useState<number[]>(initialDays);
  const [availableFrom, setAvailableFrom] = useState(resource && !resource.useOrganizationSchedule && resource.schedule[0]?.startTime ? resource.schedule[0].startTime : '09:00');
  const [availableUntil, setAvailableUntil] = useState(resource && !resource.useOrganizationSchedule && resource.schedule[0]?.endTime ? resource.schedule[0].endTime : '19:00');

  const [existingMedia, setExistingMedia] = useState<ResourceMedia[]>(resource?.media ?? []);
  const [removedMediaIds, setRemovedMediaIds] = useState<string[]>([]);
  const [queuedFiles, setQueuedFiles] = useState<{ key: string; file: File; previewUrl: string }[]>([]);
  const [coverSelection, setCoverSelection] = useState<{ kind: 'existing' | 'queued'; id: string } | null>(
    resource?.media[0] ? { kind: 'existing', id: resource.media[0].id } : null,
  );
  const [mediaError, setMediaError] = useState('');

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => () => {
    queuedUrlsRef.current.forEach(url => URL.revokeObjectURL(url));
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!openerRef.current && document.activeElement instanceof HTMLElement) {
      openerRef.current = document.activeElement;
    }
    if (!dialog.open) dialog.showModal();
    nameRef.current?.focus();
    return () => {
      dialog.close();
      if (openerRef.current?.isConnected) openerRef.current.focus();
    };
  }, []);

  const close = () => { if (!busy && !groupBusy) onClose(); };

  const groups = groupsQuery.data ?? [];
  const members = membersQuery.data ?? [];
  const rooms = (resourcesQuery.data ?? []).filter(item => item.category === 'room' && item.id !== resource?.id);

  async function addGroup() {
    if (!org || groupBusy) return;
    const title = newGroup.trim();
    if (!title) {
      setGroupError('Укажите название группы.');
      return;
    }
    if (groups.some(group => group.name.toLocaleLowerCase('ru') === title.toLocaleLowerCase('ru'))) {
      setGroupError('Такая группа уже есть. Выберите её в списке.');
      return;
    }
    setGroupBusy(true);
    setGroupError('');
    try {
      const { data } = await api.post<{ id: number; name: string }>(`/organizations/${org.id}/groups`, { name: title });
      await cache.invalidateQueries({ queryKey: ['groups', org.id] });
      setSelectedGroupIds(prev => [...prev, data.id]);
      setNewGroup('');
      setAddingGroup(false);
    } catch (err) {
      setGroupError(errorText(err));
    } finally {
      setGroupBusy(false);
    }
  }

  const totalMediaCount = existingMedia.length + queuedFiles.length;

  function pickFiles(event: ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!picked.length) return;
    setMediaError('');

    const accepted: { key: string; file: File; previewUrl: string }[] = [];
    const errors: string[] = [];
    for (const file of picked) {
      if (existingMedia.length + queuedFiles.length + accepted.length >= MAX_RESOURCE_IMAGES) {
        errors.push(`Можно прикрепить не более ${MAX_RESOURCE_IMAGES} изображений.`);
        break;
      }
      if (!ACCEPTED_IMAGE_TYPES.includes(file.type as (typeof ACCEPTED_IMAGE_TYPES)[number])) {
        errors.push(`Файл «${file.name}»: поддерживаются только JPEG, PNG, WebP и GIF.`);
        continue;
      }
      if (file.size <= 0 || file.size > MAX_RESOURCE_IMAGE_BYTES) {
        errors.push(`Файл «${file.name}» превышает ограничение ${formatFileSize(MAX_RESOURCE_IMAGE_BYTES)} или пуст.`);
        continue;
      }
      const previewUrl = URL.createObjectURL(file);
      queuedUrlsRef.current.push(previewUrl);
      accepted.push({ key: crypto.randomUUID(), file, previewUrl });
    }
    if (errors.length) setMediaError(errors[0]);
    if (accepted.length) {
      setQueuedFiles(prev => [...prev, ...accepted]);
      setCoverSelection(current => current ?? { kind: 'queued', id: accepted[0].key });
    }
  }

  function removeExistingImage(mediaId: string) {
    const nextExisting = existingMedia.filter(item => item.id !== mediaId);
    setExistingMedia(nextExisting);
    setRemovedMediaIds(prev => [...prev, mediaId]);
    if (coverSelection?.kind === 'existing' && coverSelection.id === mediaId) {
      setCoverSelection(
        nextExisting[0] ? { kind: 'existing', id: nextExisting[0].id }
          : queuedFiles[0] ? { kind: 'queued', id: queuedFiles[0].key } : null,
      );
    }
  }

  function removeQueuedImage(key: string) {
    const removed = queuedFiles.find(item => item.key === key);
    const nextQueued = queuedFiles.filter(item => item.key !== key);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    setQueuedFiles(nextQueued);
    if (coverSelection?.kind === 'queued' && coverSelection.id === key) {
      setCoverSelection(
        existingMedia[0] ? { kind: 'existing', id: existingMedia[0].id }
          : nextQueued[0] ? { kind: 'queued', id: nextQueued[0].key } : null,
      );
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!org || busy) return;
    if (scheduleMode === 'custom' && (!days.length || !isTimeRangeValid(availableFrom, availableUntil))) {
      setNotice('Проверьте график: выберите хотя бы один день и укажите окончание позже начала.');
      return;
    }
    const values = new FormData(event.currentTarget);
    const roomRaw = String(values.get('room') ?? '').trim();
    const mobilityRaw = String(values.get('mobility') ?? '').trim();
    const serviceRaw = String(values.get('workFormat') ?? '').trim();

    const payload: Record<string, unknown> = {
      name: String(values.get('name') ?? '').trim(),
      category: type,
      description: String(values.get('description') ?? '').trim() || null,
      characteristic: String(values.get('specifications') ?? '').trim() || null,
      location: String(values.get('location') ?? '').trim() || null,
      requiresApproval: approval === 'responsible',
      roomId: type !== 'room' && roomRaw ? Number(roomRaw) : null,
      mobility: type === 'equipment' && (mobilityRaw === 'stationary' || mobilityRaw === 'portable') ? mobilityRaw : null,
      serviceMode: type === 'specialist' && (serviceRaw === 'office' || serviceRaw === 'remote' || serviceRaw === 'hybrid') ? serviceRaw : null,
      groupIds: selectedGroupIds,
      useOrganizationSchedule: scheduleMode === 'organization',
      ...(scheduleMode === 'custom' ? {
        schedule: [...days].sort((a, b) => a - b).map(dayOfWeek => ({
          dayOfWeek,
          startTime: availableFrom,
          endTime: availableUntil,
        })),
      } : {}),
      ...(isManager ? { responsibleUserIds: approval === 'responsible' ? responsibleIds : [] } : {}),
    };

    setBusy(true);
    setNotice('');
    try {
      let targetId = savedResourceIdRef.current;
      if (targetId) {
        await api.patch(`/organizations/${org.id}/resources/${targetId}`, payload);
      } else {
        const { data } = await api.post<Resource>(`/organizations/${org.id}/resources`, payload);
        targetId = data.id;
        savedResourceIdRef.current = targetId;
      }

      let remainingMedia = [...existingMedia];
      for (const mediaId of removedMediaIds) {
        await api.delete(`/organizations/${org.id}/resources/${targetId}/media/${mediaId}`);
        remainingMedia = remainingMedia.filter(item => item.id !== mediaId);
        setRemovedMediaIds(prev => prev.filter(id => id !== mediaId));
      }

      const uploadedIds = new Map<string, string>();
      for (const queued of queuedFiles) {
        const body = new FormData();
        body.set('file', queued.file);
        const { data } = await api.post<ResourceMedia>(`/organizations/${org.id}/resources/${targetId}/media`, body);
        uploadedIds.set(queued.key, data.id);
        remainingMedia.push(data);
        setExistingMedia(prev => [...prev, data]);
        setQueuedFiles(prev => prev.filter(item => item.key !== queued.key));
        if (coverSelection?.kind === 'queued' && coverSelection.id === queued.key) {
          setCoverSelection({ kind: 'existing', id: data.id });
        }
      }

      const targetCoverId = coverSelection?.kind === 'queued'
        ? uploadedIds.get(coverSelection.id)
        : coverSelection?.id;
      if (targetCoverId && targetCoverId !== remainingMedia[0]?.id) {
        await api.patch(`/organizations/${org.id}/resources/${targetId}/media/${targetCoverId}`, { makeCover: true });
      }

      onClose();
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      if (org) await cache.invalidateQueries({ queryKey: ['resources', org.id] });
      setBusy(false);
    }
  }

  return <dialog
    ref={dialogRef}
    className="rf-dialog"
    aria-labelledby={`${id}-title`}
    aria-describedby={`${id}-intro`}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}
  >
    <div className="rf-dialog-content">
      <header className="rf-header">
        <div className="rf-heading-icon"><Icon name={resource ? 'settings' : 'plus'} size={23} /></div>
        <div><span className="eyebrow">{org?.name ?? 'РЕСУРСЫ ОРГАНИЗАЦИИ'}</span><h2 id={`${id}-title`}>{resource ? 'Редактировать ресурс' : 'Новый ресурс'}</h2><p id={`${id}-intro`}>Характеристики, размещение и правила бронирования.</p></div>
        <button type="button" className="icon-button rf-close" aria-label="Закрыть форму ресурса" disabled={busy} onClick={close}><Icon name="x" /></button>
      </header>

      <form onSubmit={submit}>
        <div className="rf-form-body">
          <section className="rf-section" aria-labelledby={`${id}-basics`}>
            <div className="rf-section-heading"><span>01</span><div><h3 id={`${id}-basics`}>Основное</h3><p>Название и тип помогут быстро найти ресурс.</p></div></div>
            <label className="field rf-field">Название <span className="rf-required">обязательно</span><input ref={nameRef} name="name" required maxLength={100} defaultValue={resource?.name ?? ''} placeholder="Например, камера Sony α7 IV" /></label>
            <fieldset className="rf-type-fieldset"><legend>Тип ресурса</legend><div className="rf-types">{resourceTypeOptions.map(item => <label key={item.value} className={`rf-type${type === item.value ? ' rf-type-selected' : ''}`}><input type="radio" name="resourceType" value={item.value} checked={type === item.value} onChange={() => setType(item.value)} /><Icon name={item.icon} size={19} /><span>{item.label}</span></label>)}</div></fieldset>
            <label className="field rf-field">Описание <span className="optional">необязательно</span><textarea name="description" rows={2} maxLength={4000} defaultValue={resource?.description ?? ''} placeholder="Для каких задач подходит и что нужно знать перед использованием" /></label>
            <label className="field rf-field">Характеристики <span className="optional">необязательно</span><textarea name="specifications" rows={2} maxLength={4000} defaultValue={resource?.characteristic ?? ''} placeholder={type === 'room' ? 'Например, 24 м², до 8 человек, доска и экран' : type === 'specialist' ? 'Например, предметная съёмка, ретушь, опыт 5 лет' : type === 'zone' ? 'Например, белый фон, ширина 4 м, постоянный свет' : 'Например, полнокадровая камера, объектив 24–70 мм, 2 аккумулятора'} /></label>
          </section>

          <section className="rf-section" aria-labelledby={`${id}-groups`}>
            <div className="rf-section-heading"><span>02</span><div><h3 id={`${id}-groups`}>Группы для поиска</h3><p>Организация создаёт свои группы. Ресурс может входить в несколько.</p></div></div>
            <fieldset className="rf-groups"><legend className="sr-only">Группы ресурса</legend>{groups.map(group => <label key={group.id} className={selectedGroupIds.includes(group.id) ? 'rf-group rf-group-selected' : 'rf-group'}><input type="checkbox" checked={selectedGroupIds.includes(group.id)} onChange={() => setSelectedGroupIds(current => current.includes(group.id) ? current.filter(item => item !== group.id) : [...current, group.id])} /><span>{group.name}</span></label>)}{!groups.length && <span className="rf-hint">Групп пока нет.</span>}</fieldset>
            {isManager && (addingGroup ? <div className="rf-add-group">
              <label className="field rf-field">Название новой группы<input autoFocus value={newGroup} maxLength={50} placeholder="Например, Для подкастов" aria-invalid={!!groupError} aria-describedby={groupError ? `${id}-group-error` : undefined} onChange={event => { setNewGroup(event.target.value); setGroupError(''); }} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void addGroup(); } }} /></label>
              <div className="rf-add-group-actions"><button type="button" className="button button-small" disabled={groupBusy} onClick={() => void addGroup()}><Icon name="check" size={14} />{groupBusy ? 'Добавляем…' : 'Добавить'}</button><button type="button" className="rf-text-button" disabled={groupBusy} onClick={() => { setAddingGroup(false); setGroupError(''); }}>Отмена</button></div>
              {groupError && <p className="rf-error" id={`${id}-group-error`} role="alert">{groupError}</p>}
            </div> : <button type="button" className="rf-text-button rf-create-group" onClick={() => setAddingGroup(true)}><Icon name="plus" size={15} />Создать группу</button>)}
          </section>

          <section className="rf-section" aria-labelledby={`${id}-location`}>
            <div className="rf-section-heading"><span>03</span><div><h3 id={`${id}-location`}>{type === 'specialist' ? 'Формат и место услуги' : 'Размещение'}</h3><p>{type === 'specialist' ? 'Укажите, как можно воспользоваться услугами специалиста.' : 'Где находится ресурс и можно ли его перемещать.'}</p></div></div>
            {type === 'equipment' && <fieldset className="rf-choice-fieldset"><legend>Использование оборудования</legend><div className="rf-choice-row"><label><input type="radio" name="mobility" value="stationary" defaultChecked={(resource?.mobility ?? 'stationary') === 'stationary'} />Стационарный</label><label><input type="radio" name="mobility" value="portable" defaultChecked={resource?.mobility === 'portable'} />Переносной</label></div></fieldset>}
            {type === 'specialist' && <label className="field rf-field">Формат услуги<select name="workFormat" defaultValue={resource?.serviceMode ?? 'unspecified'}><option value="office">Очно · в офисе</option><option value="remote">Онлайн</option><option value="hybrid">Очно или онлайн</option><option value="unspecified">Не указано</option></select></label>}
            <div className="rf-columns">
              <label className="field rf-field">{type === 'specialist' ? 'Место оказания услуги' : 'Местоположение'} <span className="optional">необязательно</span><input name="location" maxLength={255} defaultValue={resource?.location ?? ''} placeholder={type === 'specialist' ? 'Например, онлайн или студия «Свет»' : 'Медиацентр · 2 этаж'} /></label>
              {type !== 'room' && <label className="field rf-field">Привязка к помещению <span className="optional">необязательно</span><select name="room" defaultValue={resource?.roomId ? String(resource.roomId) : ''}><option value="">Без привязки</option>{rooms.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}</select></label>}
            </div>
            <p className="rf-hint rf-placement-note">Чтобы забронировать помещение вместе с ресурсом, добавьте его в заявку отдельно.</p>
          </section>

          <section className="rf-section" aria-labelledby={`${id}-availability`}>
            <div className="rf-section-heading"><span>04</span><div><h3 id={`${id}-availability`}>Правила бронирования</h3><p>Как подтверждается бронь и когда доступен ресурс.</p></div></div>
            <label className="field rf-field">Подтверждение<select name="approval" value={approval} onChange={event => setApproval(event.target.value as 'automatic' | 'responsible')}><option value="automatic">Автоматически</option><option value="responsible">Ответственным или администратором</option></select></label>
            {approval === 'responsible' && <fieldset className="rf-groups"><legend className="rf-hint">Ответственные участники</legend>{members.map(member => <label key={member.userId} className={responsibleIds.includes(member.userId) ? 'rf-group rf-group-selected' : 'rf-group'}><input type="checkbox" disabled={!isManager} checked={responsibleIds.includes(member.userId)} onChange={() => setResponsibleIds(current => current.includes(member.userId) ? current.filter(item => item !== member.userId) : [...current, member.userId])} /><span>{member.name}</span></label>)}</fieldset>}
            <label className="field rf-field">График доступности<select name="schedule" value={scheduleMode} onChange={event => setScheduleMode(event.target.value as 'organization' | 'custom')}><option value="organization">Как у организации</option><option value="custom">Свой график</option></select></label>
            {scheduleMode === 'custom' && <div className="rf-custom-schedule"><fieldset className="rf-days"><legend>Дни недели</legend>{['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((day, index) => <label key={day}><input type="checkbox" checked={days.includes(index)} onChange={() => setDays(current => current.includes(index) ? current.filter(d => d !== index) : [...current, index])} /><span>{day}</span></label>)}</fieldset><div className="rf-columns"><TimeInput className="field rf-field" label="Начало доступности" name="availableFrom" value={availableFrom} onChange={setAvailableFrom} required /><TimeInput className="field rf-field" label="Окончание доступности" name="availableUntil" value={availableUntil} onChange={setAvailableUntil} after={availableFrom} required /></div></div>}
            <p className="rf-hint rf-timezone"><Icon name="clock" size={14} />Время организации · {org?.timezone ?? 'UTC'}</p>
          </section>

          <section className="rf-section" aria-labelledby={`${id}-media`}>
            <div className="rf-section-heading"><span>05</span><div><h3 id={`${id}-media`}>Изображения карточки</h3><p>Фотографии JPEG, PNG, WebP или GIF (до 5 МБ, максимум {MAX_RESOURCE_IMAGES} файлов).</p></div></div>
            {org && (existingMedia.length > 0 || queuedFiles.length > 0) && <div className="rf-media-grid">
              {existingMedia.map(item => {
                const isCover = coverSelection?.kind === 'existing' && coverSelection.id === item.id;
                return <div className={`rf-media-item${isCover ? ' rf-media-cover' : ''}`} key={item.id}>
                  <ResourceMediaImage organizationId={org.id} resourceId={item.resourceId} mediaId={item.id} alt={item.fileName} />
                  <div className="rf-media-meta"><span>{item.fileName}</span><small>{formatFileSize(item.sizeBytes)}</small></div>
                  <div className="rf-media-actions">
                    <button type="button" className="rf-text-button" disabled={busy || isCover} onClick={() => setCoverSelection({ kind: 'existing', id: item.id })}>{isCover ? 'Обложка' : 'Сделать обложкой'}</button>
                    <button type="button" className="rf-text-button rf-danger-text" disabled={busy} onClick={() => removeExistingImage(item.id)}>Удалить</button>
                  </div>
                </div>;
              })}
              {queuedFiles.map(item => {
                const isCover = coverSelection?.kind === 'queued' && coverSelection.id === item.key;
                return <div className={`rf-media-item${isCover ? ' rf-media-cover' : ''}`} key={item.key}>
                  <img src={item.previewUrl} alt={item.file.name} />
                  <div className="rf-media-meta"><span>{item.file.name}</span><small>{formatFileSize(item.file.size)}</small></div>
                  <div className="rf-media-actions">
                    <button type="button" className="rf-text-button" disabled={busy || isCover} onClick={() => setCoverSelection({ kind: 'queued', id: item.key })}>{isCover ? 'Обложка' : 'Сделать обложкой'}</button>
                    <button type="button" className="rf-text-button rf-danger-text" disabled={busy} onClick={() => removeQueuedImage(item.key)}>Убрать</button>
                  </div>
                </div>;
              })}
            </div>}
            <label className="rf-upload-dropzone">
              <input type="file" accept="image/jpeg,image/png,image/webp,image/gif" multiple disabled={busy || totalMediaCount >= MAX_RESOURCE_IMAGES} onChange={pickFiles} />
              <Icon name="camera" size={18} />
              <span>{totalMediaCount >= MAX_RESOURCE_IMAGES ? `Достигнут предел (${MAX_RESOURCE_IMAGES} фото)` : `Добавить фото (${totalMediaCount} из ${MAX_RESOURCE_IMAGES})`}</span>
            </label>
            {mediaError && <p className="rf-error" role="alert" style={{ marginTop: 8 }}>{mediaError}</p>}
          </section>
        </div>

        <footer className="rf-footer">
          {notice && <p className="rf-save-error" role="alert"><Icon name="info" size={17} />{notice}</p>}
          <div className="rf-footer-row"><button type="button" className="button" disabled={busy} onClick={close}>Отмена</button><button type="submit" className="button button-primary" disabled={busy}>{busy ? 'Сохраняем…' : resource ? 'Сохранить изменения' : 'Создать ресурс'}<Icon name="check" size={16} /></button></div>
        </footer>
      </form>
    </div>
  </dialog>;
}
