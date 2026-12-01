import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { categories as demoCategories } from '../demo';
import type { ResourceCategory as CalendarCategory } from '../demo';
import {
  api, errorText, exceptionKindLabels, initials, orgRoles, resourceTypes,
  type Booking, type Member, type Organization, type Resource,
} from '../api/client';
import { displayDate, localDay, localTime } from '../api/dates';
import {
  useApprovals, useBookings, useGroups, useJoinRequests, useMembers, useOrgSchedule, useResources, useWorkspace,
} from '../api/workspace';
import { Icon, StatusBadge } from '../ui';
import { ResourceExceptionDialog } from './ResourceExceptionDialog';
import { ResourceFormDialog } from './ResourceFormDialog';
import { ResourceGalleryDialog, ResourceMediaImage } from './ResourceMedia';
import { TimeInput } from './TimeInput';
import './workspace-pages.css';

type Page = 'resources' | 'bookings' | 'approvals' | 'team' | 'settings';
type ResourceCategory = 'all' | CalendarCategory;
type WorkspaceRole = 'admin' | 'employee' | 'responsible';
type WorkspacePageProps = {
  page: Page;
  role: WorkspaceRole;
  onAddResource?: () => void;
  onCancelBooking: (booking: Booking) => void;
  onEditBooking?: (booking: Booking) => void;
};

const serviceModeLabels = { office: 'Услуга очно', remote: 'Услуга онлайн', hybrid: 'Очно или онлайн' };
const dayNames = ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье'];
const timezones = [
  { value: 'Asia/Barnaul', label: 'Барнаул · Asia/Barnaul (UTC+7)' },
  { value: 'Asia/Novosibirsk', label: 'Новосибирск · Asia/Novosibirsk (UTC+7)' },
  { value: 'Europe/Moscow', label: 'Москва · Europe/Moscow (UTC+3)' },
  { value: 'Europe/Kaliningrad', label: 'Калининград · Europe/Kaliningrad (UTC+2)' },
  { value: 'Asia/Yekaterinburg', label: 'Екатеринбург · Asia/Yekaterinburg (UTC+5)' },
  { value: 'Asia/Krasnoyarsk', label: 'Красноярск · Asia/Krasnoyarsk (UTC+7)' },
  { value: 'Asia/Irkutsk', label: 'Иркутск · Asia/Irkutsk (UTC+8)' },
  { value: 'Asia/Vladivostok', label: 'Владивосток · Asia/Vladivostok (UTC+10)' },
  { value: 'UTC', label: 'UTC' },
];

function SearchField({ placeholder, value, onChange }: { placeholder: string; value?: string; onChange?: (value: string) => void }) {
  return <label className="wp-search"><Icon name="search" size={17} /><input aria-label={placeholder} placeholder={placeholder} value={value} onChange={event => onChange?.(event.target.value)} /></label>;
}

function ResourceArtwork({ kind, icon }: { kind: string; icon: string }) {
  return <div className={`wp-artwork wp-artwork-${kind}`} aria-hidden="true"><Icon name={icon} size={34} strokeWidth={1.5} /></div>;
}

function ResourcesPage({ role }: Pick<WorkspacePageProps, 'role'>) {
  const { org, user } = useWorkspace();
  const cache = useQueryClient();
  const resourcesQuery = useResources();
  const groupsQuery = useGroups();
  const [category, setCategory] = useState<ResourceCategory>('all');
  const [query, setQuery] = useState('');
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [groupId, setGroupId] = useState('all');
  const [approval, setApproval] = useState<'all' | 'auto' | 'manual'>('all');
  const [location, setLocation] = useState('all');
  const [showFilters, setShowFilters] = useState(false);
  const [formState, setFormState] = useState<{ open: true; resource?: Resource } | null>(null);
  const [exceptionTargetId, setExceptionTargetId] = useState<number | null>(null);
  const [galleryTargetId, setGalleryTargetId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);

  if (resourcesQuery.isPending) return <div className="wp-page"><div className="empty-state" role="status">Загружаем ресурсы…</div></div>;
  if (resourcesQuery.isError) return <div className="wp-page"><div className="empty-state" role="alert"><p>{errorText(resourcesQuery.error)}</p><button type="button" className="wp-button" data-wp-local onClick={() => void resourcesQuery.refetch()}>Повторить</button></div></div>;

  const resources = resourcesQuery.data ?? [];
  const groups = groupsQuery.data ?? [];
  const exceptionTarget = exceptionTargetId === null ? null : resources.find(r => r.id === exceptionTargetId) ?? null;
  const galleryTarget = galleryTargetId === null ? null : resources.find(r => r.id === galleryTargetId) ?? null;
  const categories = demoCategories.map(item => ({
    ...item,
    title: item.label,
    count: item.id === 'all' ? resources.length : resources.filter(resource => resourceTypes[resource.category].group === item.id).length,
  }));
  const locations = Array.from(new Set(resources.map(resource => resource.location?.trim()).filter((value): value is string => !!value)));
  const filtersCount = Number(groupId !== 'all') + Number(approval !== 'all') + Number(location !== 'all');
  const needle = query.trim().toLocaleLowerCase('ru');
  const roomMap = new Map(resources.filter(r => r.category === 'room').map(r => [r.id, r.name]));
  const visible = resources.filter(resource => {
    const type = resourceTypes[resource.category];
    return (category === 'all' || type.group === category)
      && (groupId === 'all' || resource.groups.some(g => String(g.id) === groupId))
      && (approval === 'all' || (approval === 'manual' ? resource.requiresApproval : !resource.requiresApproval))
      && (location === 'all' || (resource.location?.trim() ?? '') === location)
      && `${resource.name} ${resource.description ?? ''} ${resource.characteristic ?? ''} ${resource.location ?? ''}`.toLocaleLowerCase('ru').includes(needle);
  });

  async function removeResource(resourceId: number) {
    if (!org || busyId !== null) return;
    setBusyId(resourceId);
    setActionError('');
    try {
      await api.delete(`/organizations/${org.id}/resources/${resourceId}`);
      await cache.invalidateQueries({ queryKey: ['resources', org.id] });
      await cache.invalidateQueries({ queryKey: ['bookings', org.id] });
      await cache.invalidateQueries({ queryKey: ['approvals', org.id] });
      setConfirmDeleteId(null);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  }

  return <div className="wp-page">
    <div className="wp-toolbar"><div className="wp-tabs" aria-label="Категории ресурсов">{categories.map(tab => <button type="button" key={tab.id} aria-pressed={category === tab.id} className={category === tab.id ? 'wp-tab wp-tab-active' : 'wp-tab'} onClick={() => setCategory(tab.id)}>{tab.title}<span>{tab.count}</span></button>)}</div></div>
    <div className="wp-toolbar wp-resource-toolbar"><SearchField placeholder="Найти ресурс" value={query} onChange={setQuery} /><div className="wp-toolbar-right"><button type="button" className={`wp-button${showFilters ? ' wp-filter-active' : ''}`} data-wp-local aria-expanded={showFilters} aria-controls="resource-filters" onClick={() => setShowFilters(!showFilters)}><Icon name="filter" size={15} />Фильтры{filtersCount > 0 && <span className="wp-filter-count">{filtersCount}</span>}</button><span className="wp-view-switch"><button type="button" className={view === 'grid' ? 'wp-view-active' : ''} aria-pressed={view === 'grid'} aria-label="Карточки ресурсов" onClick={() => setView('grid')}><Icon name="grid" size={16} /></button><button type="button" className={view === 'list' ? 'wp-view-active' : ''} aria-pressed={view === 'list'} aria-label="Список ресурсов" onClick={() => setView('list')}><span className="wp-list-icon"><i /><i /><i /></span></button></span>{role === 'admin' && <button type="button" className="wp-button wp-button-brand wp-add-resource" data-wp-local onClick={() => setFormState({ open: true })}><Icon name="plus" size={16} />Добавить ресурс</button>}</div></div>
    {showFilters && <div className="wp-resource-filters" id="resource-filters"><label>Группа<select value={groupId} onChange={event => setGroupId(event.target.value)}><option value="all">Все группы</option>{groups.map(group => <option key={group.id} value={String(group.id)}>{group.name}</option>)}</select></label><label>Подтверждение<select value={approval} onChange={event => setApproval(event.target.value as 'all' | 'auto' | 'manual')}><option value="all">Любое</option><option value="auto">Автоподтверждение</option><option value="manual">Согласует ответственный</option></select></label><label>Размещение<select value={location} onChange={event => setLocation(event.target.value)}><option value="all">Все места</option>{locations.map(place => <option key={place} value={place}>{place}</option>)}</select></label>{filtersCount > 0 && <button type="button" className="wp-button" data-wp-local onClick={() => { setGroupId('all'); setApproval('all'); setLocation('all'); }}>Сбросить</button>}</div>}
    {actionError && <p className="booking-preview-notice" role="alert">{actionError}</p>}
    <div className={`wp-resource-grid${view === 'list' ? ' wp-resources-list' : ''}`}>{visible.map(resource => {
      const type = resourceTypes[resource.category];
      const canEdit = role === 'admin' || resource.responsibleUsers.some(person => person.userId === user.id);
      const activeException = resource.exceptions.find(ex => Date.parse(ex.endAt) > Date.now());
      const roomName = resource.roomId ? roomMap.get(resource.roomId) : undefined;
      return <article className={`wp-resource-card${activeException ? ' wp-resource-maintenance' : ''}`} key={resource.id}>
        <div className="wp-resource-image">
          {org && resource.media.length > 0 ? (
            <button
              type="button"
              className="wp-resource-media-button"
              aria-label={`Открыть фотографии ресурса «${resource.name}» (${resource.media.length})`}
              onClick={() => setGalleryTargetId(resource.id)}
            >
              <ResourceMediaImage
                organizationId={org.id}
                resourceId={resource.id}
                mediaId={resource.media[0].id}
                alt={resource.name}
                className="wp-resource-photo"
                fallback={<ResourceArtwork kind={type.artwork} icon={type.icon} />}
              />
              {resource.media.length > 1 && <span className="wp-media-count">{resource.media.length} фото</span>}
            </button>
          ) : (
            <ResourceArtwork kind={type.artwork} icon={type.icon} />
          )}
          <span className="wp-category-label">{type.label}</span>
          {activeException && <span className="wp-maintenance-label"><span />{exceptionKindLabels[activeException.kind]}</span>}
        </div>
        <div className="wp-resource-body">
          <h2>{resource.name}</h2>
          <p className="wp-resource-description">{resource.description || resource.characteristic || 'Описание не указано'}</p>
          {resource.description && resource.characteristic && <p className="wp-resource-description">{resource.characteristic}</p>}
          {resource.groups.length > 0 && <div className="wp-resource-groups">{resource.groups.map(group => <span key={group.id}>{group.name}</span>)}</div>}
          <p className="wp-resource-location"><Icon name="map-pin" size={13} /><span>{resource.category === 'specialist' && <small>Место оказания услуги</small>}{resource.location || 'Место не указано'}</span></p>
          {resource.category === 'specialist' && resource.serviceMode ? <p className="wp-resource-placement"><Icon name={resource.serviceMode === 'remote' ? 'monitor' : 'users'} size={12} />{serviceModeLabels[resource.serviceMode]}</p> : resource.mobility && <p className="wp-resource-placement"><Icon name={resource.mobility === 'portable' ? 'arrow-up-right' : 'building'} size={12} /><span>{resource.mobility === 'portable' ? 'Можно переносить' : 'Стационарный ресурс'}{roomName && <> · {resource.mobility === 'portable' ? 'выдача' : 'размещение'}: {roomName}</>}</span></p>}
          {resource.category !== 'specialist' && !resource.mobility && roomName && <p className="wp-resource-placement"><Icon name="building" size={12} /><span>Размещение: {roomName}</span></p>}
          <div className="wp-resource-bottom">
            <span className={resource.requiresApproval ? 'wp-manual-label' : 'wp-auto-label'}><Icon name={resource.requiresApproval ? 'shield' : 'check'} size={13} />{resource.requiresApproval ? 'Согласует ответственный' : 'Автоподтверждение'}</span>
            {resource.responsibleUsers.length > 0 && <span className="wp-small-avatar" title={resource.responsibleUsers.map(u => u.name).join(', ')}>{initials(resource.responsibleUsers[0].name)}</span>}
          </div>
          {canEdit && <div className="wp-resource-bottom">
            <button type="button" className="wp-button" data-wp-local onClick={() => setFormState({ open: true, resource })}>Изменить</button>
            <button type="button" className="wp-button" data-wp-local onClick={() => setExceptionTargetId(resource.id)}>Исключения{resource.exceptions.length ? ` (${resource.exceptions.length})` : ''}</button>
            {role === 'admin' && (confirmDeleteId === resource.id
              ? <button type="button" className="wp-button wp-button-reject" data-wp-local disabled={busyId === resource.id} onClick={() => void removeResource(resource.id)}>Подтвердить</button>
              : <button type="button" className="wp-button wp-button-reject" data-wp-local onClick={() => setConfirmDeleteId(resource.id)}>Удалить</button>)}
          </div>}
        </div>
      </article>;
    })}</div>
    {visible.length === 0 && <div className="wp-empty"><Icon name="search" size={30} /><h3>{resources.length ? 'Ресурс не найден' : 'Ресурсов пока нет'}</h3><p>{resources.length ? 'Попробуйте другое название, категорию или фильтры.' : 'В этой организации ещё не добавлены ресурсы.'}</p></div>}
    <div className="wp-list-footer"><span>{query || category !== 'all' || filtersCount > 0 ? `Найдено ресурсов: ${visible.length}` : `Все ${resources.length} ресурсов организации`}</span></div>
    {formState?.open && <ResourceFormDialog resource={formState.resource} onClose={() => setFormState(null)} />}
    {exceptionTarget && <ResourceExceptionDialog resource={exceptionTarget} onClose={() => setExceptionTargetId(null)} />}
    {org && galleryTarget && <ResourceGalleryDialog organizationId={org.id} resource={galleryTarget} onClose={() => setGalleryTargetId(null)} />}
  </div>;
}

function BookingsPage({ role, onCancelBooking, onEditBooking }: Pick<WorkspacePageProps, 'role' | 'onCancelBooking' | 'onEditBooking'>) {
  const { org, user } = useWorkspace();
  const bookingsQuery = useBookings();
  const [tab, setTab] = useState<'mine' | 'all' | 'attention'>('mine');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');

  if (bookingsQuery.isPending) return <div className="wp-page"><div className="empty-state" role="status">Загружаем бронирования…</div></div>;
  if (bookingsQuery.isError) return <div className="wp-page"><div className="empty-state" role="alert"><p>{errorText(bookingsQuery.error)}</p><button type="button" className="wp-button" data-wp-local onClick={() => void bookingsQuery.refetch()}>Повторить</button></div></div>;

  const zone = org?.timezone ?? 'UTC';
  const allBookings = bookingsQuery.data ?? [];
  const ownBookings = allBookings.filter(booking => booking.author.id === user.id || booking.assignedUserId === user.id);
  const permittedBookings = role === 'employee' ? ownBookings : allBookings;
  const attentionBookings = permittedBookings.filter(booking => booking.status === 'pending' || booking.status === 'revision');
  const tabs: { id: 'mine' | 'all' | 'attention'; label: string; count: number }[] = [
    { id: 'mine', label: 'Мои бронирования', count: ownBookings.length },
    ...(role !== 'employee' ? [{ id: 'all' as const, label: 'Все бронирования', count: allBookings.length }] : []),
    { id: 'attention', label: 'Требуют внимания', count: attentionBookings.length },
  ];
  const selected = tab === 'mine' || (tab === 'all' && role === 'employee') ? ownBookings : tab === 'attention' ? attentionBookings : allBookings;
  const needle = query.trim().toLocaleLowerCase('ru');
  const visible = selected.filter(booking => (status === 'all' || booking.status === status)
    && `${booking.name} #${booking.id} ${booking.author.name} ${booking.resources.map(resource => resource.name).join(' ')}`.toLocaleLowerCase('ru').includes(needle));

  return <div className="wp-page">
    <div className="wp-tabs wp-tabs-border">{tabs.map(item => <button type="button" key={item.id} aria-pressed={tab === item.id} className={tab === item.id ? 'wp-tab wp-tab-active' : 'wp-tab'} onClick={() => setTab(item.id)}>{item.label}<span>{item.count}</span></button>)}</div>
    <div className="wp-toolbar"><SearchField placeholder="Название, номер или ресурс" value={query} onChange={setQuery} /><div className="wp-toolbar-right"><span className="wp-period"><Icon name="clock" size={15} />{zone}</span><select className="wp-filter-select" aria-label="Статус бронирования" value={status} onChange={event => setStatus(event.target.value)}><option value="all">Все статусы</option><option value="confirmed">Подтверждено</option><option value="pending">На согласовании</option><option value="revision">Требует исправления</option><option value="cancelled">Отменено</option><option value="completed">Завершено</option></select></div></div>
    <div className="wp-booking-list"><div className="wp-booking-table-heading"><span>Бронирование и ресурсы</span><span>Дата и время</span><span>Автор</span><span>Статус</span><span /></div>{visible.map(booking => {
      const own = booking.author.id === user.id;
      const sameDay = localDay(booking.startAt, zone) === localDay(booking.endAt, zone);
      const dayNumber = displayDate(booking.startAt, zone, { day: 'numeric' });
      const monthLabel = displayDate(booking.startAt, zone, { month: 'short' }).replace(/\.$/, '');
      const dateLabel = displayDate(booking.startAt, zone, { weekday: 'short', day: 'numeric', month: 'long' });
      const timeLabel = `${localTime(booking.startAt, zone)}–${sameDay ? '' : displayDate(booking.endAt, zone, { day: 'numeric', month: 'short' }) + ' '}${localTime(booking.endAt, zone)}`;
      return <article className={`wp-booking-row${booking.status === 'completed' || booking.status === 'cancelled' ? ' wp-booking-completed' : ''}`} key={booking.id}>
        <div className="wp-booking-main"><div className="wp-booking-date"><strong>{dayNumber}</strong><span>{monthLabel}</span></div><div className="wp-booking-info"><div className="wp-title-with-id"><h2>{booking.name}</h2><span>#{booking.id}</span>{booking.targetBookingId && <span>Изменение #{booking.targetBookingId}</span>}{booking.activeEditId && <span>Черновик #{booking.activeEditId}</span>}</div><div className="wp-resource-tags">{booking.resources.map(resource => <span key={resource.id}>{resource.name}{resource.approvalStatus === 'rejected' ? ' (отказ)' : ''}</span>)}</div>{booking.cancellationReason && <p className="wp-resource-description">Причина отмены: {booking.cancellationReason}</p>}</div></div>
        <div className="wp-booking-time"><strong>{dateLabel}</strong><span>{timeLabel}</span><small>{zone}</small></div>
        <div className="wp-booking-author"><span className={`wp-small-avatar ${own ? 'wp-avatar-green' : 'wp-avatar-sand'}`}>{initials(booking.author.name)}</span><span>{booking.author.name}{own && <small>Вы</small>}</span></div>
        <div className="wp-booking-status"><StatusBadge status={booking.status} /></div>
        <div className="wp-booking-actions" style={{ gap: 6 }}>{booking.canEdit && onEditBooking && <button type="button" className="wp-button" data-wp-local aria-label={`Изменить бронирование «${booking.name}»`} onClick={() => onEditBooking(booking)}>{booking.status === 'revision' ? 'Исправить' : 'Изменить'}</button>}{booking.canCancel && <button type="button" className="wp-cancel-booking" data-wp-local aria-label={`Отменить бронирование «${booking.name}»`} onClick={() => onCancelBooking(booking)}>Отменить</button>}</div>
      </article>;
    })}</div>
    {visible.length === 0 && <div className="wp-empty"><Icon name="calendar" size={30} /><h3>Бронирования не найдены</h3><p>{selected.length ? 'Попробуйте изменить поисковый запрос или фильтр.' : 'В этом списке пока нет бронирований.'}</p></div>}
    <div className="wp-list-footer"><span>Показано {visible.length} из {selected.length} бронирований</span><span>{org ? `${org.name} · ${zone}` : zone}</span></div>
  </div>;
}

function ApprovalsPage({ role }: Pick<WorkspacePageProps, 'role'>) {
  const { org } = useWorkspace();
  const cache = useQueryClient();
  const approvalsQuery = useApprovals();
  const resourcesQuery = useResources();
  const [tab, setTab] = useState<'waiting' | 'revision' | 'history'>('waiting');
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState('');
  const [notice, setNotice] = useState('');

  if (approvalsQuery.isPending) return <div className="wp-page"><div className="empty-state" role="status">Загружаем очередь согласования…</div></div>;
  if (approvalsQuery.isError) return <div className="wp-page"><div className="empty-state" role="alert"><p>{errorText(approvalsQuery.error)}</p><button type="button" className="wp-button" data-wp-local onClick={() => void approvalsQuery.refetch()}>Повторить</button></div></div>;

  const zone = org?.timezone ?? 'UTC';
  const data = approvalsQuery.data;
  const responsibleSet = new Set(data.responsibleResourceIds);
  const responsibleNames = (resourcesQuery.data ?? [])
    .filter(r => responsibleSet.has(r.id))
    .map(r => r.name);
  const waiting = data.pendingBookings.filter(b => b.status === 'pending');
  const revision = data.pendingBookings.filter(b => b.status === 'revision');
  const isResponsibleOnly = role === 'responsible';

  async function decide(bookingId: number, resourceId: number, decision: 'APPROVED' | 'REJECTED') {
    if (!org || busyKey) return;
    const key = `${bookingId}-${resourceId}`;
    setBusyKey(key);
    setNotice('');
    try {
      const comment = (comments[key] ?? '').trim();
      await api.post(`/organizations/${org.id}/bookings/${bookingId}/resources/${resourceId}/decision`, {
        decision,
        ...(comment ? { comment } : {}),
      });
      await cache.invalidateQueries({ queryKey: ['approvals', org.id] });
      await cache.invalidateQueries({ queryKey: ['bookings', org.id] });
      await cache.invalidateQueries({ queryKey: ['notifications', org.id] });
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusyKey('');
    }
  }

  return <div className="wp-page">
    {isResponsibleOnly && responsibleNames.length > 0 && <p className="wp-role-context"><Icon name="shield" size={15} />Вы согласуете закреплённые ресурсы: {responsibleNames.join(', ')}.</p>}
    <div className="wp-tabs wp-tabs-border">
      <button type="button" aria-pressed={tab === 'waiting'} onClick={() => setTab('waiting')} className={tab === 'waiting' ? 'wp-tab wp-tab-active' : 'wp-tab'}>Ожидают решения<span>{waiting.length}</span></button>
      <button type="button" aria-pressed={tab === 'revision'} onClick={() => setTab('revision')} className={tab === 'revision' ? 'wp-tab wp-tab-active' : 'wp-tab'}>На исправлении<span>{revision.length}</span></button>
      <button type="button" aria-pressed={tab === 'history'} onClick={() => setTab('history')} className={tab === 'history' ? 'wp-tab wp-tab-active' : 'wp-tab'}>История решений</button>
    </div>

    {notice && <p className="booking-preview-notice" role="alert">{notice}</p>}

    {tab === 'waiting' && <>
      <div className="wp-info-bar"><span className="wp-info-bar-icon"><Icon name="clock" size={18} /></span><div><strong>Время ресурсов уже зарезервировано</strong><p>Решение принимается отдельно по каждому ресурсу с ручным подтверждением до истечения срока.</p></div><span className="wp-info-bar-count">{waiting.length} заявок</span></div>
      {!waiting.length && <div className="wp-empty"><Icon name="check" size={30} /><h3>Нет заявок на согласовании</h3><p>Новые заявки с ручным подтверждением появятся здесь.</p></div>}
      <div className="wp-approval-grid">{waiting.map(booking => {
        const sameDay = localDay(booking.startAt, zone) === localDay(booking.endAt, zone);
        const approvedCount = booking.resources.filter(r => r.approvalStatus === 'approved').length;
        return <article className="wp-panel wp-approval-primary" key={booking.id}>
          <div className="wp-panel-topline"><span className="wp-eyebrow">#{booking.id}{booking.targetBookingId ? ` · Изменение брони #${booking.targetBookingId}` : ''}</span><StatusBadge status={booking.status} /></div>
          <h2>{booking.name}</h2>
          {booking.description && <p className="wp-section-description">{booking.description}</p>}
          <div className="wp-request-author">
            <span className="wp-small-avatar wp-avatar-sand">{initials(booking.author.name)}</span>
            <span>{booking.author.name}<small>Автор заявки</small></span>
            {booking.approvalDeadlineAt && <span className="wp-deadline-pill"><Icon name="clock" size={13} />До {displayDate(booking.approvalDeadlineAt, zone, { day: 'numeric', month: 'short' })}, {localTime(booking.approvalDeadlineAt, zone)}</span>}
          </div>
          <div className="wp-request-interval"><Icon name="calendar" size={17} /><span>{displayDate(booking.startAt, zone)}<strong>{localTime(booking.startAt, zone)}–{sameDay ? '' : displayDate(booking.endAt, zone, { day: 'numeric', month: 'short' }) + ' '}{localTime(booking.endAt, zone)} <small>{zone}</small></strong></span></div>
          <div className="wp-subsection-label"><span>Ресурсы в заявке</span><span>{approvedCount} из {booking.resources.length} согласовано</span></div>
          {booking.resources.map(res => {
            const key = `${booking.id}-${res.id}`;
            const canDecide = res.approvalStatus === 'pending' && (role === 'admin' || responsibleSet.has(res.id));
            return <div key={res.id} style={{ borderBottom: '1px solid var(--line)', paddingBottom: 10 }}>
              <div className={`wp-approval-resource${res.approvalStatus === 'pending' ? ' wp-approval-resource-pending' : ''}`} style={{ borderBottom: 0 }}>
                <span className="wp-resource-icon"><Icon name="layers" size={19} /></span>
                <span><strong>{res.name}</strong><small>{res.approvalStatus === 'approved' ? (res.isAutomatic ? 'Подтверждено автоматически' : `Согласовал: ${res.decidedBy?.name ?? 'Администратор'}`) : canDecide ? 'Ожидает вашего решения' : 'Ожидает решения ответственного'}</small></span>
                {res.approvalStatus === 'approved' ? <span className="wp-decision-check"><Icon name="check" size={13} /></span> : <span className="wp-decision-dot" />}
              </div>
              {canDecide && <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 }}>
                <input className="wp-filter-select" style={{ flex: 1, minWidth: 160 }} placeholder="Комментарий (при отказе)" value={comments[key] ?? ''} onChange={e => setComments(prev => ({ ...prev, [key]: e.target.value }))} />
                <button type="button" className="wp-button wp-button-reject" data-wp-local disabled={busyKey === key} onClick={() => void decide(booking.id, res.id, 'REJECTED')}><Icon name="x" size={15} />Отклонить</button>
                <button type="button" className="wp-button wp-button-brand" data-wp-local disabled={busyKey === key} onClick={() => void decide(booking.id, res.id, 'APPROVED')}><Icon name="check" size={15} />Согласовать</button>
              </div>}
            </div>;
          })}
        </article>;
      })}</div>
    </>}

    {tab === 'revision' && <>
      {!revision.length && <div className="wp-empty"><Icon name="check" size={30} /><h3>Нет заявок на исправлении</h3><p>Заявки с отказом по одному из ресурсов появятся здесь.</p></div>}
      <div className="wp-approval-grid">{revision.map(booking => <article className="wp-panel wp-revision-card" key={booking.id}>
        <div className="wp-panel-topline"><span className="wp-eyebrow">#{booking.id}</span><StatusBadge status="revision" /></div>
        <h2>{booking.name}</h2>
        <div className="wp-request-author"><span className="wp-small-avatar wp-avatar-green">{initials(booking.author.name)}</span><span>{booking.author.name}<small>Автор заявки</small></span></div>
        <div className="wp-request-interval"><Icon name="calendar" size={17} /><span>{displayDate(booking.startAt, zone)}<strong>{localTime(booking.startAt, zone)}–{localTime(booking.endAt, zone)} <small>{zone}</small></strong></span></div>
        {booking.resources.map(res => <div key={res.id} className={`wp-approval-resource${res.approvalStatus === 'rejected' ? ' wp-approval-resource-rejected' : ''}`}>
          <span className={`wp-resource-icon${res.approvalStatus === 'rejected' ? ' wp-resource-icon-red' : ''}`}><Icon name="layers" size={19} /></span>
          <span><strong>{res.name}</strong><small>{res.approvalStatus === 'rejected' ? `${res.decidedBy?.name ?? 'Ответственный'}${res.decisionComment ? ` · ${res.decisionComment}` : ''}` : res.approvalStatus === 'approved' ? 'Согласование и удержание сохранены' : 'Ожидает решения'}</small></span>
          {res.approvalStatus === 'rejected' ? <span className="wp-red-text">Отказ</span> : res.approvalStatus === 'approved' ? <span className="wp-decision-check"><Icon name="check" size={13} /></span> : <span className="wp-decision-dot" />}
        </div>)}
        {booking.revisionDeadlineAt && <div className="wp-info-bar wp-info-bar-amber"><Icon name="clock" size={19} /><div><strong>Исправить до {displayDate(booking.revisionDeadlineAt, zone, { day: 'numeric', month: 'long' })}, {localTime(booking.revisionDeadlineAt, zone)}</strong><p>Автор может заменить или удалить отклонённый ресурс. Одобрения остальных ресурсов сохраняются.</p></div></div>}
      </article>)}</div>
    </>}

    {tab === 'history' && <div className="wp-panel wp-history-panel">
      <h2>Последние решения</h2>
      <p className="wp-section-description">Решения сохраняются отдельно для каждого ресурса, версии и интервала.</p>
      {!data.history.length && <p style={{ marginTop: 16 }}>История решений пока пуста.</p>}
      {data.history.map(item => <div className="wp-history-row" key={item.id}>
        <span className={`wp-history-symbol${item.decision === 'approved' ? '' : ' wp-history-symbol-red'}`}><Icon name={item.decision === 'approved' ? 'check' : 'x'} size={16} /></span>
        <div><h3>#{item.bookingId} · {item.bookingName} (v{item.version})</h3><p>{item.resourceName} · {item.isAutomatic ? 'Автоподтверждение' : (item.actor?.name ?? 'Система')}{item.comment ? ` · ${item.comment}` : ''}</p></div>
        <span className={item.decision === 'approved' ? 'wp-green-text' : 'wp-red-text'}>{item.decision === 'approved' ? 'Согласовано' : 'Отказ по ресурсу'}</span>
        <small>{displayDate(item.createdAt, zone, { day: 'numeric', month: 'short' })} {localTime(item.createdAt, zone)}</small>
      </div>)}
    </div>}
  </div>;
}

function TeamPage() {
  const { org, user } = useWorkspace();
  const isManager = org?.role === 'OWNER' || org?.role === 'ADMIN';
  const cache = useQueryClient();
  const membersQuery = useMembers();
  const requestsQuery = useJoinRequests(isManager);
  const resourcesQuery = useResources();
  const [tab, setTab] = useState<'members' | 'invites' | 'requests'>('members');
  const [query, setQuery] = useState('');
  const [memberRole, setMemberRole] = useState<'all' | Member['role']>('all');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteToken, setInviteToken] = useState('');
  const [removing, setRemoving] = useState<Member | null>(null);
  const [transferToUserId, setTransferToUserId] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  if (membersQuery.isPending) return <div className="wp-page"><div className="empty-state" role="status">Загружаем участников…</div></div>;
  if (membersQuery.isError) return <div className="wp-page"><div className="empty-state" role="alert"><p>{errorText(membersQuery.error)}</p><button type="button" className="wp-button" data-wp-local onClick={() => void membersQuery.refetch()}>Повторить</button></div></div>;

  const zone = org?.timezone ?? 'UTC';
  const members = membersQuery.data ?? [];
  const requests = requestsQuery.data ?? [];
  const resources = resourcesQuery.data ?? [];
  const needle = query.trim().toLocaleLowerCase('ru');
  const visibleMembers = members.filter(member => (memberRole === 'all' || member.role === memberRole)
    && `${member.name} ${member.email}`.toLocaleLowerCase('ru').includes(needle));
  const managersForTransfer = removing
    ? members.filter(m => (m.role === 'OWNER' || m.role === 'ADMIN') && m.userId !== removing.userId)
    : [];

  async function updateRole(memberId: string, nextRole: 'ADMIN' | 'EMPLOYEE') {
    if (!org || busy) return;
    setBusy(true);
    setNotice('');
    try {
      await api.patch(`/organizations/${org.id}/members/${memberId}`, { role: nextRole });
      await cache.invalidateQueries({ queryKey: ['members', org.id] });
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function excludeMember(member: Member, recipient?: string) {
    if (!org || busy) return;
    setBusy(true);
    setNotice('');
    try {
      await api.delete(`/organizations/${org.id}/members/${member.userId}`, {
        params: recipient ? { transferToUserId: recipient } : undefined,
      });
      await cache.invalidateQueries({ queryKey: ['members', org.id] });
      await cache.invalidateQueries({ queryKey: ['resources', org.id] });
      await cache.invalidateQueries({ queryKey: ['bookings', org.id] });
      await cache.invalidateQueries({ queryKey: ['approvals', org.id] });
      await cache.invalidateQueries({ queryKey: ['notifications', org.id] });
      setRemoving(null);
      setTransferToUserId('');
    } catch (err) {
      setNotice(errorText(err));
      setRemoving(member);
    } finally {
      setBusy(false);
    }
  }

  async function decideRequest(requestId: string, decision: 'APPROVED' | 'REJECTED') {
    if (!org || busy) return;
    setBusy(true);
    setNotice('');
    try {
      await api.post(`/organizations/${org.id}/join-requests/${requestId}/decision`, { decision });
      await cache.invalidateQueries({ queryKey: ['join-requests', org.id] });
      await cache.invalidateQueries({ queryKey: ['members', org.id] });
      await cache.invalidateQueries({ queryKey: ['notifications', org.id] });
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function sendInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!org || busy) return;
    setBusy(true);
    setNotice('');
    setInviteToken('');
    try {
      const { data } = await api.post<{ token: string }>(`/organizations/${org.id}/invitations`, { email: inviteEmail.trim() });
      setInviteToken(data.token);
      setInviteEmail('');
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <div className="wp-page">
    <div className="wp-tabs wp-tabs-border">
      <button type="button" aria-pressed={tab === 'members'} className={tab === 'members' ? 'wp-tab wp-tab-active' : 'wp-tab'} onClick={() => setTab('members')}>Участники<span>{members.length}</span></button>
      {isManager && <button type="button" aria-pressed={tab === 'invites'} className={tab === 'invites' ? 'wp-tab wp-tab-active' : 'wp-tab'} onClick={() => setTab('invites')}>Приглашения</button>}
      {isManager && <button type="button" aria-pressed={tab === 'requests'} className={tab === 'requests' ? 'wp-tab wp-tab-active' : 'wp-tab'} onClick={() => setTab('requests')}>Заявки на вступление<span>{requests.length}</span></button>}
    </div>

    {notice && <p className="booking-preview-notice" role="alert">{notice}</p>}

    {tab === 'members' && <>
      <div className="wp-toolbar"><SearchField placeholder="Имя или почта участника" value={query} onChange={setQuery} /><select className="wp-filter-select" aria-label="Роль участника" value={memberRole} onChange={event => setMemberRole(event.target.value as 'all' | Member['role'])}><option value="all">Все роли</option><option value="OWNER">Владелец</option><option value="ADMIN">Администратор</option><option value="EMPLOYEE">Сотрудник</option></select></div>
      {removing && <div className="wp-panel wp-settings-panel" role="region" aria-label="Исключение участника">
        <h2>Исключить {removing.name}?</h2>
        <p className="wp-section-description">Подтверждённые будущие брони перейдут выбранному руководителю, а несогласованные заявки будут отменены.</p>
        {managersForTransfer.length > 1 && <label className="wp-field" style={{ marginTop: 12 }}>Получатель броней (при наличии подтверждённых)
          <select value={transferToUserId} onChange={event => setTransferToUserId(event.target.value)}>
            <option value="">Выберите администратора или владельца</option>
            {managersForTransfer.map(manager => <option key={manager.userId} value={manager.userId}>{manager.name} ({orgRoles[manager.role]})</option>)}
          </select>
        </label>}
        <div className="wp-approval-actions">
          <button type="button" className="wp-button" data-wp-local disabled={busy} onClick={() => { setRemoving(null); setTransferToUserId(''); }}>Отмена</button>
          <button type="button" className="wp-button wp-button-reject" data-wp-local disabled={busy} onClick={() => void excludeMember(removing, transferToUserId || undefined)}>Подтвердить исключение</button>
        </div>
      </div>}
      <div className="wp-member-table">
        <div className="wp-member-heading"><span>Участник</span><span>Роль</span><span>Ответственный за ресурсы</span><span>В команде с</span></div>
        {visibleMembers.map(member => {
          const own = member.userId === user.id;
          const responsibleFor = resources.filter(r => r.responsibleUsers.some(u => u.userId === member.userId)).map(r => r.name);
          const canRemove = isManager && member.role !== 'OWNER' && !own && (org?.role === 'OWNER' || member.role === 'EMPLOYEE');
          return <div className="wp-member-row" key={member.userId}>
            <div className="wp-member-person"><span className={`wp-member-avatar ${own ? 'wp-avatar-green' : member.role === 'OWNER' ? 'wp-avatar-purple' : 'wp-avatar-sand'}`}>{initials(member.name)}</span><span><strong>{member.name}{own && <small>Вы</small>}</strong><span>{member.email}</span></span></div>
            <span>{org?.role === 'OWNER' && member.role !== 'OWNER' ? (
              <select className="wp-filter-select" aria-label={`Роль для ${member.name}`} disabled={busy} value={member.role} onChange={event => void updateRole(member.userId, event.target.value as 'ADMIN' | 'EMPLOYEE')}>
                <option value="ADMIN">Администратор</option>
                <option value="EMPLOYEE">Сотрудник</option>
              </select>
            ) : <span className={`wp-role-badge${member.role === 'OWNER' ? ' wp-role-owner' : member.role === 'ADMIN' ? ' wp-role-admin' : ''}`}>{orgRoles[member.role]}</span>}</span>
            <div className="wp-member-responsibility">{responsibleFor.length > 0 && <Icon name="shield" size={14} />}<span>{responsibleFor.length ? responsibleFor.join(', ') : '—'}</span></div>
            <div className="wp-member-joined" style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
              <span>{displayDate(member.createdAt, zone)}</span>
              {canRemove && <button type="button" className="wp-button wp-button-reject" data-wp-local disabled={busy} onClick={() => { setRemoving(member); setNotice(''); }}>Исключить</button>}
            </div>
          </div>;
        })}
        {visibleMembers.length === 0 && <div className="wp-empty"><Icon name="search" size={26} /><h3>Участники не найдены</h3><p>Измените имя, адрес почты или роль.</p></div>}
      </div>
      <div className="wp-list-footer"><span>Показано {visibleMembers.length} из {members.length} участников</span><span className="wp-footer-note"><Icon name="shield" size={14} />Ответственные согласуют заявки по закреплённым ресурсам</span></div>
    </>}

    {tab === 'invites' && isManager && <>
      <div className="wp-info-bar"><Icon name="mail" size={20} /><div><strong>Приглашения действуют 7 дней</strong><p>Каждое приглашение персональное, привязано к email и используется один раз.</p></div></div>
      <form className="wp-panel wp-settings-panel" onSubmit={sendInvite}>
        <h2>Создать приглашение</h2>
        <div className="wp-form-grid" style={{ marginTop: 12 }}>
          <label className="wp-field wp-field-full">Электронная почта коллеги<input type="email" required value={inviteEmail} onChange={event => setInviteEmail(event.target.value)} placeholder="colleague@company.ru" /></label>
        </div>
        {inviteToken && <label className="wp-field wp-field-full" style={{ marginTop: 14 }}>Токен приглашения (передайте адресату)<input readOnly value={inviteToken} onFocus={e => e.currentTarget.select()} /></label>}
        <div className="wp-approval-actions"><button type="submit" className="wp-button wp-button-brand" data-wp-local disabled={busy}>{busy ? 'Создаём…' : 'Выпустить приглашение'}</button></div>
      </form>
    </>}

    {tab === 'requests' && isManager && <>
      {requestsQuery.isPending && <div className="empty-state" role="status">Загружаем заявки…</div>}
      {requestsQuery.isError && <div className="empty-state" role="alert"><p>{errorText(requestsQuery.error)}</p></div>}
      {!requestsQuery.isPending && !requests.length && <div className="wp-empty"><Icon name="check" size={30} /><h3>Нет ожидающих заявок</h3><p>Когда пользователь подаст заявку на вступление, она появится здесь.</p></div>}
      {requests.map(request => <div className="wp-panel wp-join-request" key={request.id} style={{ marginBottom: 12 }}>
        <span className="wp-member-avatar wp-avatar-rose">{initials(request.user.name)}</span>
        <div><h2>{request.user.name}</h2><p>{request.user.email}</p><span className="wp-section-description">Заявка от {displayDate(request.createdAt, zone)}</span></div>
        <div className="wp-join-actions">
          <button type="button" className="wp-button" data-wp-local disabled={busy} onClick={() => void decideRequest(request.id, 'REJECTED')}>Отклонить</button>
          <button type="button" className="wp-button wp-button-brand" data-wp-local disabled={busy} onClick={() => void decideRequest(request.id, 'APPROVED')}><Icon name="check" size={15} />Принять в команду</button>
        </div>
      </div>)}
    </>}
  </div>;
}

function SettingsPage() {
  const { org } = useWorkspace();
  const isOwner = org?.role === 'OWNER';
  const cache = useQueryClient();
  const scheduleQuery = useOrgSchedule();

  const [tab, setTab] = useState<'general' | 'schedule' | 'booking' | 'notifications'>('general');
  const [name, setName] = useState(org?.name ?? '');
  const [inn, setInn] = useState(org?.inn ?? '');
  const [city, setCity] = useState(org?.city ?? '');
  const [timezone, setTimezone] = useState(org?.timezone ?? 'Asia/Barnaul');
  const [description, setDescription] = useState(org?.description ?? '');
  const [discoverable, setDiscoverable] = useState(org?.discoverable ?? false);
  const [approvalHours, setApprovalHours] = useState(String(org?.approvalDeadlineHours ?? 24));
  const [revisionHours, setRevisionHours] = useState(String(org?.revisionDeadlineHours ?? 24));

  const [scheduleDraft, setScheduleDraft] = useState<{ dayOfWeek: number; enabled: boolean; startTime: string; endTime: string }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [savedMsg, setSavedMsg] = useState('');

  if (!org) return null;

  const scheduleRows = scheduleDraft ?? dayNames.map((_, dayOfWeek) => {
    const slot = scheduleQuery.data?.intervals.find(item => item.dayOfWeek === dayOfWeek);
    return {
      dayOfWeek,
      enabled: !!slot,
      startTime: slot?.startTime ?? '09:00',
      endTime: slot?.endTime ?? '19:00',
    };
  });

  const tzOptions = timezones.some(item => item.value === timezone)
    ? timezones
    : [{ value: timezone, label: timezone }, ...timezones];

  async function saveChanges() {
    if (!org || !isOwner || busy) return;
    setBusy(true);
    setNotice('');
    setSavedMsg('');
    try {
      if (tab === 'schedule') {
        const intervals = scheduleRows
          .filter(row => row.enabled)
          .map(({ dayOfWeek, startTime, endTime }) => ({ dayOfWeek, startTime, endTime }));
        await api.put(`/organizations/${org.id}/schedule`, { intervals });
        await cache.invalidateQueries({ queryKey: ['org-schedule', org.id] });
        await cache.invalidateQueries({ queryKey: ['resources', org.id] });
        setScheduleDraft(null);
      } else if (tab === 'general' || tab === 'booking') {
        const payload: Partial<Organization> & { approvalDeadlineHours?: number; revisionDeadlineHours?: number } = tab === 'general'
          ? {
              name: name.trim(),
              inn: inn.trim() || null,
              city: city.trim() || null,
              timezone,
              description: description.trim() || null,
              discoverable,
            }
          : {
              approvalDeadlineHours: Number(approvalHours),
              revisionDeadlineHours: Number(revisionHours),
            };
        await api.patch(`/organizations/${org.id}`, payload);
        await cache.invalidateQueries({ queryKey: ['organizations'] });
      }
      setSavedMsg('Изменения сохранены.');
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <div className="wp-page wp-settings-layout">
    <nav className="wp-settings-nav" aria-label="Разделы настроек">{[
      { id: 'general' as const, title: 'Общие настройки', icon: 'building' },
      { id: 'schedule' as const, title: 'Рабочее время', icon: 'clock' },
      { id: 'booking' as const, title: 'Правила бронирования', icon: 'calendar' },
      { id: 'notifications' as const, title: 'Уведомления', icon: 'mail' },
    ].map(item => <button type="button" key={item.id} aria-pressed={tab === item.id} className={tab === item.id ? 'wp-settings-nav-active' : ''} onClick={() => { setTab(item.id); setNotice(''); setSavedMsg(''); }}><Icon name={item.icon} size={17} />{item.title}<Icon name="arrow-right" size={13} /></button>)}</nav>
    <div className="wp-settings-content">
      {!isOwner && <p className="wp-role-context"><Icon name="shield" size={15} />Изменять настройки организации может только её владелец.</p>}
      {tab === 'general' && <>
        <section className="wp-panel wp-settings-panel">
          <h2>Информация об организации</h2>
          <p className="wp-section-description">Эти данные видят участники вашей команды.</p>
          <div className="wp-form-grid" style={{ marginTop: 16 }}>
            <label className="wp-field wp-field-full">Название организации<input value={name} disabled={!isOwner} maxLength={200} required onChange={event => setName(event.target.value)} /></label>
            <label className="wp-field">ИНН <span className="wp-optional">необязательно</span><input value={inn} disabled={!isOwner} pattern="(?:[0-9]{10}|[0-9]{12})" placeholder="10 или 12 цифр" onChange={event => setInn(event.target.value)} /></label>
            <label className="wp-field">Город<input value={city} disabled={!isOwner} maxLength={100} placeholder="Например, Барнаул" onChange={event => setCity(event.target.value)} /></label>
            <label className="wp-field wp-field-full">Часовой пояс<select value={timezone} disabled={!isOwner} onChange={event => setTimezone(event.target.value)}>{tzOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select><small>Время во всех календарях организации показывается в этом часовом поясе.</small></label>
            <label className="wp-field wp-field-full">Описание<textarea rows={3} value={description} disabled={!isOwner} maxLength={4000} onChange={event => setDescription(event.target.value)} /></label>
          </div>
        </section>
        <section className="wp-panel wp-settings-panel">
          <h2>Доступность организации</h2>
          <p className="wp-section-description">Выберите, как новые участники смогут найти вашу команду.</p>
          <Toggle title="Показывать в поиске" description="Организацию можно найти по названию или ИНН. Вступление требует одобрения администратора." checked={discoverable} disabled={!isOwner} onChange={setDiscoverable} />
          <div className="wp-subtle-note"><Icon name="shield" size={15} /><span>Ресурсы и бронирования доступны только действующим участникам.</span></div>
        </section>
      </>}
      {tab === 'schedule' && <section className="wp-panel wp-settings-panel">
        <h2>Рабочее время организации</h2>
        <p className="wp-section-description">Ресурсы наследуют этот график, если для них не указан индивидуальный.</p>
        <div className="wp-timezone-note"><Icon name="clock" size={15} />{org.timezone}</div>
        {scheduleQuery.isPending ? <p style={{ marginTop: 16 }}>Загружаем график…</p> : <div className="wp-working-days">
          {scheduleRows.map((row, index) => <WorkingDay
            key={row.dayOfWeek}
            day={dayNames[index]}
            enabled={row.enabled}
            start={row.startTime}
            end={row.endTime}
            disabled={!isOwner}
            onChange={patch => setScheduleDraft(scheduleRows.map((item, idx) => idx === index ? { ...item, ...patch } : item))}
          />)}
        </div>}
        <div className="wp-subtle-note"><Icon name="calendar" size={15} /><span>Обслуживание, ремонт и другие исключения задаются в карточке ресурса.</span></div>
      </section>}
      {tab === 'booking' && <>
        <section className="wp-panel wp-settings-panel">
          <h2>Согласование и исправление</h2>
          <p className="wp-section-description">Два независимых срока для заявок вашей организации.</p>
          <div className="wp-rule-setting"><span className="wp-rule-icon"><Icon name="clock" size={21} /></span><div><h3>Первоначальное согласование</h3><p>Сколько времени есть у ответственных на решение по ресурсам.</p></div><label className="wp-hours-input"><input type="number" min="1" max="720" disabled={!isOwner} value={approvalHours} onChange={event => setApprovalHours(event.target.value)} aria-label="Срок первоначального согласования в часах" /><span>ч</span></label></div>
          <div className="wp-rule-setting"><span className="wp-rule-icon wp-rule-icon-purple"><Icon name="settings" size={21} /></span><div><h3>Исправление после отказа</h3><p>Сколько времени есть у автора на замену или удаление отклонённого ресурса.</p></div><label className="wp-hours-input"><input type="number" min="1" max="720" disabled={!isOwner} value={revisionHours} onChange={event => setRevisionHours(event.target.value)} aria-label="Срок исправления в часах" /><span>ч</span></label></div>
          <div className="wp-info-bar wp-info-bar-amber"><Icon name="clock" size={20} /><div><strong>После истечения срока заявка отменяется</strong><p>Удержания ресурсов освобождаются. Несогласованная заявка также отменяется при наступлении времени начала.</p></div></div>
        </section>
      </>}
      {tab === 'notifications' && <section className="wp-panel wp-settings-panel"><h2>Уведомления в приложении</h2><p className="wp-section-description">События появляются в центре уведомлений и отмечаются счётчиком.</p><div className="wp-subtle-note"><Icon name="mail" size={15} /><span>Внешние почтовые уведомления не отправляются в первой версии; подтверждение email используется только для учётной записи.</span></div></section>}
      {notice && <p className="booking-preview-notice" role="alert">{notice}</p>}
      {savedMsg && <p className="availability-result" role="status">{savedMsg}</p>}
      {isOwner && tab !== 'notifications' && <div className="wp-settings-footer"><span>Изменения применяются к текущей организации</span><button type="button" className="wp-button wp-button-brand" data-wp-local disabled={busy} onClick={event => {
        const inputs = event.currentTarget.closest('.wp-settings-content')?.querySelectorAll<HTMLInputElement>('input');
        for (const input of inputs ?? []) {
          if (!input.reportValidity()) { event.preventDefault(); event.stopPropagation(); return; }
        }
        void saveChanges();
      }}>{busy ? 'Сохраняем…' : 'Сохранить изменения'}</button></div>}
    </div>
  </div>;
}

function WorkingDay({
  day, enabled, start, end, disabled, onChange,
}: {
  day: string; enabled: boolean; start: string; end: string; disabled: boolean;
  onChange: (patch: { enabled?: boolean; startTime?: string; endTime?: string }) => void;
}) {
  return <div className={`wp-day-row${enabled ? '' : ' wp-day-weekend'}`}>
    <label><input type="checkbox" checked={enabled} disabled={disabled} onChange={event => onChange({ enabled: event.target.checked })} />{day}</label>
    {enabled ? <div className="wp-day-times">
      <TimeInput label={`${day}, начало рабочего дня`} value={start} onChange={value => onChange({ startTime: value })} required hideLabel />
      <span className="time-range-dash">—</span>
      <TimeInput label={`${day}, окончание рабочего дня`} value={end} onChange={value => onChange({ endTime: value })} after={start} required hideLabel />
    </div> : <span>Выходной</span>}
  </div>;
}

function Toggle({
  title, description, checked, disabled, onChange,
}: {
  title: string; description: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void;
}) {
  return <div className="wp-toggle-row"><div><h3>{title}</h3><p>{description}</p></div><button type="button" role="switch" aria-checked={checked} aria-label={title} disabled={disabled} onClick={() => onChange(!checked)} className={`wp-toggle${checked ? ' wp-toggle-checked' : ''}`}><span /></button></div>;
}

export function WorkspacePage({ page, role, onCancelBooking, onEditBooking }: WorkspacePageProps) {
  let content;
  switch (page) {
    case 'resources': content = <ResourcesPage role={role} />; break;
    case 'bookings': content = <BookingsPage key={role} role={role} onCancelBooking={onCancelBooking} onEditBooking={onEditBooking} />; break;
    case 'approvals': content = <ApprovalsPage key={role} role={role} />; break;
    case 'team': content = <TeamPage />; break;
    case 'settings': content = <SettingsPage />; break;
  }
  return <div className="wp-page-host">{content}</div>;
}
