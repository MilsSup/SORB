import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Icon } from '../ui';
import { Brand } from './Brand';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorText, initials, orgRoles, setSession, type Organization } from '../api/client';
import { displayDate } from '../api/dates';
import { useWorkspace } from '../api/workspace';
import './account-pages.css';

type AccountPageName = 'login' | 'register' | 'organizations' | 'profile';
type OrganizationDialog = 'create' | 'find' | 'invite' | 'accept' | null;

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="ac-field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

function ServiceNotice({ children }: { children: ReactNode }) {
  return <div className="ac-notice" role="alert"><Icon name="info" size={17} /><span>{children}</span></div>;
}

function EmailVerificationForm({ onVerified }: { onVerified?: () => void }) {
  const queryClient = useQueryClient();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await api.post('/auth/verify-email', { code: code.trim() });
      await queryClient.invalidateQueries({ queryKey: ['me'] });
      setCode('');
      onVerified?.();
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={submit} className="ac-dialog-form" style={{ marginTop: 12 }}>
    <Field label="6-значный код подтверждения email" hint="Почтовый сервис пока не подключён — введите любые 6 цифр.">
      <input
        type="text"
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={code}
        onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
        placeholder="Например, 123456"
      />
    </Field>
    {notice && <ServiceNotice>{notice}</ServiceNotice>}
    <button type="submit" className="ac-button ac-button-primary" disabled={busy || code.length !== 6}>
      {busy ? 'Проверяем…' : 'Подтвердить email'}
      <Icon name="check" size={16} />
    </button>
  </form>;
}

function AuthPage({ register }: { register: boolean }) {
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setNotice('');
    try {
      if (register) {
        const { data } = await api.post<{ token: string }>('/auth/register', {
          name: String(form.get('name') ?? '').trim(),
          email: String(form.get('email') ?? '').trim(),
          password: String(form.get('password') ?? ''),
        });
        setSession(data.token, true);
      } else {
        const { data } = await api.post<{ token: string }>('/auth/login', {
          email: String(form.get('email') ?? '').trim(),
          password: String(form.get('password') ?? ''),
        });
        setSession(data.token, form.has('remember'));
      }
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return <main className="ac-auth">
    <section className="ac-auth-story" aria-label="О Резервике">
      <Link to="/calendar" className="ac-auth-brand" aria-label="Резервика — открыть календарь"><Brand inverse /></Link>
      <div className="ac-story-content">
        <span className="ac-story-eyebrow">РЕСУРСЫ ОРГАНИЗАЦИИ</span>
        <h1>Календарь<br /><em>вашей команды</em></h1>
        <p>Бронируйте помещения, оборудование<br className="ac-desktop-break" /> и время специалистов.</p>
        <div className="ac-story-art" aria-hidden="true">
          <div className="ac-art-card ac-art-calendar">
            <div className="ac-art-card-head"><span>Октябрь 2026</span><Icon name="calendar" size={18} /></div>
            <div className="ac-art-week"><span>ПН</span><span>ВТ</span><span>СР</span><span>ЧТ</span><span>ПТ</span></div>
            <div className="ac-art-days">{[12, 13, 14, 15, 16].map(day => <span key={day} className={day === 14 ? 'ac-art-day-current' : ''}>{day}</span>)}</div>
            <div className="ac-art-booking"><span className="ac-art-booking-line" /><div><b>Съемка нового проекта</b><span>10:00 – 12:00 · Фотостудия</span></div><span className="ac-art-avatar">КП</span></div>
            <div className="ac-art-booking ac-art-booking-muted"><span className="ac-art-booking-line" /><div><b>Встреча команды</b><span>14:00 – 15:00 · Переговорная</span></div></div>
          </div>
          <div className="ac-art-card ac-art-resource"><span className="ac-art-resource-icon"><Icon name="camera" size={21} /></span><div><b>Камера Sony A7 IV</b><span><i /> Доступна для бронирования</span></div></div>
        </div>
      </div>
      <div className="ac-story-footer"><span>© Резервика, 2026</span></div>
    </section>
    <section className="ac-auth-form-side">
      <div className="ac-auth-top">{register ? 'Уже есть аккаунт?' : 'Первый раз здесь?'} <Link to={register ? '/login' : '/register'}>{register ? 'Войти' : 'Создать аккаунт'} <Icon name="arrow-up-right" size={15} /></Link></div>
      <div className="ac-auth-form-wrap">
        <span className="ac-auth-welcome"><Icon name={register ? 'users' : 'user'} size={20} /></span>
        <h2>{register ? 'Создать аккаунт' : 'Вход в аккаунт'}</h2>
        <p className="ac-auth-description">{register ? 'Укажите свои данные для регистрации.' : 'Введите почту и пароль.'}</p>
        <form onSubmit={submit} className="ac-auth-form">
          {register && <Field label="Имя и фамилия"><div className="ac-input-icon"><Icon name="user" size={18} /><input name="name" autoComplete="name" maxLength={120} placeholder="Как к вам обращаться" required /></div></Field>}
          <Field label="Электронная почта"><div className="ac-input-icon"><Icon name="mail" size={18} /><input type="email" name="email" autoComplete="email" placeholder="you@company.ru" required /></div></Field>
          <Field label="Пароль" hint={register ? 'Не менее 8 символов' : undefined}><div className="ac-input-icon"><Icon name="lock" size={18} /><input type="password" name="password" autoComplete={register ? 'new-password' : 'current-password'} placeholder={register ? 'Придумайте надежный пароль' : 'Введите пароль'} minLength={register ? 8 : undefined} required /></div></Field>
          {!register && <div className="ac-login-options"><label className="ac-checkbox"><input name="remember" type="checkbox" defaultChecked /><span>Запомнить меня</span></label><button type="button" onClick={() => setNotice('Восстановление пароля пока недоступно.')}>Забыли пароль?</button></div>}
          {register && <label className="ac-checkbox ac-auth-consent"><input type="checkbox" required /><span>Я согласен с условиями использования и обработкой персональных данных</span></label>}
          <button type="submit" disabled={busy} className="ac-button ac-button-primary ac-auth-submit">{busy ? (register ? 'Регистрируем…' : 'Входим…') : register ? 'Создать аккаунт' : 'Войти в аккаунт'}<Icon name="arrow-right" size={18} /></button>
          {notice && <ServiceNotice>{notice}</ServiceNotice>}
        </form>
        {register && <p className="ac-auth-email-note"><Icon name="mail" size={15} /> После регистрации можно подтвердить email 6-значным кодом в профиле или при принятии приглашения.</p>}
      </div>
    </section>
  </main>;
}

function OrganizationForm({ mode, close }: { mode: Exclude<OrganizationDialog, null>; close: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const queryClient = useQueryClient();
  const { user, org, selectOrg } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [matches, setMatches] = useState<Pick<Organization, 'name' | 'id'>[]>([]);
  const [inviteToken, setInviteToken] = useState('');
  const [acceptToken, setAcceptToken] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');

  const titles = {
    create: 'Новая организация',
    find: 'Найти свою команду',
    invite: 'Пригласить участника',
    accept: 'Вступить по приглашению',
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus = document.activeElement;
    dialog?.showModal();
    dialog?.querySelector<HTMLInputElement>('input')?.focus();
    return () => {
      dialog?.close();
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setNotice('');
    try {
      if (mode === 'create') {
        const { data } = await api.post<Organization>('/organizations', {
          name: form.get('organization'),
          inn: form.get('inn') || null,
          timezone: form.get('timezone'),
          discoverable: form.has('discoverable'),
        });
        await queryClient.invalidateQueries({ queryKey: ['organizations'] });
        selectOrg(data.id);
        close();
      } else if (mode === 'find') {
        const { data } = await api.get<Pick<Organization, 'name' | 'id'>[]>('/organizations/search', { params: { q: query } });
        setMatches(data);
        if (!data.length) setNotice('Организации не найдены.');
      } else if (mode === 'accept') {
        const { data } = await api.post<{ organizationId: string }>('/organizations/invitations/accept', {
          token: acceptToken.trim(),
        });
        await queryClient.invalidateQueries({ queryKey: ['organizations'] });
        selectOrg(data.organizationId);
        close();
      } else if (org) {
        const { data } = await api.post<{ token: string }>('/organizations/' + org.id + '/invitations', { email: form.get('invite-email') });
        setInviteToken(data.token);
      }
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function apply(id: string) {
    setBusy(true);
    try {
      await api.post('/organizations/' + id + '/join-requests');
      setNotice('Заявка отправлена администратору.');
      setMatches(rows => rows.filter(row => row.id !== id));
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialogRef} className="ac-dialog" aria-labelledby="ac-dialog-title" onCancel={event => { event.preventDefault(); close(); }} onClick={event => {
    if (event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
  }}>
    <div className="ac-dialog-head"><span className="ac-section-symbol"><Icon name={mode === 'find' ? 'search' : mode === 'invite' || mode === 'accept' ? 'mail' : 'building'} size={23} /></span><button className="ac-icon-button" type="button" aria-label="Закрыть" onClick={close}><Icon name="x" size={20} /></button></div>
    <h2 id="ac-dialog-title">{titles[mode]}</h2>
    <p>{mode === 'create'
      ? 'Укажите название и часовой пояс организации.'
      : mode === 'find'
        ? 'Введите название или ИНН организации. Для вступления потребуется одобрение администратора.'
        : mode === 'accept'
          ? 'Вставьте токен персонального приглашения, выданный администратором организации.'
          : 'Приглашенный участник присоединится без дополнительного согласования.'}</p>

    {mode === 'accept' && !user.emailVerifiedAt ? (
      <div>
        <ServiceNotice>Перед принятием приглашения подтвердите адрес электронной почты ({user.email}).</ServiceNotice>
        <EmailVerificationForm />
      </div>
    ) : (
      <form onSubmit={submit} className="ac-dialog-form">
        {mode === 'create' && <>
          <Field label="Название организации"><input name="organization" placeholder="Например, Медиацентр «Среда»" required /></Field>
          <Field label="ИНН" hint="Необязательно. Если указан, должен быть уникальным."><input name="inn" placeholder="10 или 12 цифр" inputMode="numeric" pattern="(?:[0-9]{10}|[0-9]{12})" /></Field>
          <Field label="Часовой пояс"><select name="timezone" defaultValue="Asia/Barnaul"><option value="Asia/Barnaul">Барнаул · UTC+7</option><option value="Europe/Moscow">Москва · UTC+3</option><option value="Asia/Novosibirsk">Новосибирск · UTC+7</option><option value="Asia/Krasnoyarsk">Красноярск · UTC+7</option><option value="Asia/Yekaterinburg">Екатеринбург · UTC+5</option><option value="UTC">UTC</option></select></Field>
          <label className="ac-checkbox ac-discovery-check"><input name="discoverable" type="checkbox" defaultChecked /><span>Разрешить поиск организации<small>Пользователи смогут найти вас по названию или ИНН</small></span></label>
        </>}
        {mode === 'find' && <><Field label="Название или ИНН" hint="Для поиска введите не менее 3 символов."><div className="ac-input-icon"><Icon name="search" size={18} /><input value={query} onChange={event => setQuery(event.target.value)} name="query" placeholder="Название вашей организации" minLength={3} required /></div></Field><div className="ac-find-info"><Icon name="lock" size={19} /><span>Закрытые организации доступны только по персональному приглашению.</span></div></>}
        {mode === 'invite' && <><Field label="Электронная почта"><input type="email" name="invite-email" placeholder="colleague@company.ru" required /></Field><div className="ac-find-info"><Icon name="clock" size={19} /><span>Приглашение привязано к этому email, действует 7 дней и используется один раз.</span></div></>}
        {mode === 'accept' && <Field label="Токен приглашения"><input value={acceptToken} onChange={event => setAcceptToken(event.target.value)} placeholder="43 символа" pattern="[A-Za-z0-9_-]{43}" required /></Field>}
        {notice && <ServiceNotice>{notice}</ServiceNotice>}
        {matches.map(row => <div className="ac-find-match" key={row.id}><span>{row.name}</span><button className="ac-button ac-button-outline" type="button" disabled={busy} onClick={() => void apply(row.id)}>Подать заявку</button></div>)}
        {inviteToken && <Field label="Токен персонального приглашения"><input readOnly value={inviteToken} onFocus={e => e.currentTarget.select()} /></Field>}
        <div className="ac-dialog-actions">
          <button className="ac-button ac-button-outline" type="button" onClick={close}>Отмена</button>
          <button
            className="ac-button ac-button-primary"
            type="submit"
            disabled={busy || (mode === 'find' && query.trim().length < 3) || !!inviteToken}
          >
            {mode === 'create' ? 'Создать организацию' : mode === 'find' ? 'Найти организацию' : mode === 'accept' ? 'Принять приглашение' : 'Создать приглашение'}
            <Icon name="arrow-right" size={16} />
          </button>
        </div>
      </form>
    )}
  </dialog>;
}

function OrganizationsPage() {
  const { org, organizations, selectOrg } = useWorkspace();
  const [dialog, setDialog] = useState<OrganizationDialog>(null);
  const navigate = useNavigate();
  return <div className="ac-account-content">
    <div className="ac-organizations-toolbar">
      <div><h2>Ваши организации</h2><p>Выберите организацию для работы с её ресурсами.</p></div>
      <div className="ac-toolbar-buttons">
        <button className="ac-button ac-button-outline" onClick={() => setDialog('accept')}>Вступить по приглашению</button>
        <button className="ac-button ac-button-outline" onClick={() => setDialog('find')}>Найти организацию</button>
        <button className="ac-button ac-button-primary" onClick={() => setDialog('create')}>Создать организацию</button>
      </div>
    </div>
    <div className="ac-organizations-grid">{organizations.map(o => <article key={o.id} className={'ac-org-card' + (o.id === org?.id ? ' ac-org-card-current' : '')}><div className="ac-org-card-top"><span className="ac-org-avatar">{initials(o.name)}</span>{o.id === org?.id && <span className="ac-current-badge">Текущая организация</span>}</div><h3>{o.name}</h3><p className="ac-org-description">{o.timezone}</p><div className="ac-org-card-bottom"><span className="ac-role-badge">{orgRoles[o.role]}</span><button className="ac-org-open-link" onClick={() => { selectOrg(o.id); navigate('/calendar'); }}>Открыть календарь<Icon name="arrow-up-right" size={16} /></button></div></article>)}</div>
    {!organizations.length && <p>У вас пока нет организаций.</p>}
    {org && org.role !== 'EMPLOYEE' && <div className="ac-team-banner"><Icon name="users" /><div className="ac-team-banner-copy"><h3>{org.name}</h3></div><button className="ac-button ac-button-outline" onClick={() => setDialog('invite')}>Пригласить коллегу</button></div>}
    {dialog && <OrganizationForm key={dialog} mode={dialog} close={() => setDialog(null)} />}
  </div>;
}

function ProfilePage() {
  const { user, org } = useWorkspace();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  async function logout() {
    setBusy(true);
    try { await api.post('/auth/logout'); setSession(null); }
    catch (err) { setNotice(errorText(err)); } finally { setBusy(false); }
  }
  return <div className="ac-account-content ac-profile-layout">
    <aside className="ac-profile-summary">
      <div className="ac-profile-cover" />
      <div className="ac-profile-summary-body">
        <span className="ac-profile-avatar">{initials(user.name)}</span>
        <h2>{user.name}</h2>
        <p>{user.email}</p>
        {org && <><div className="ac-summary-divider" /><p className="ac-summary-label">ТЕКУЩАЯ ОРГАНИЗАЦИЯ</p><b>{org.name}</b><p>{orgRoles[org.role]}</p></>}
        <Link to="/organizations" className="ac-profile-org-link">Мои организации<Icon name="arrow-up-right" size={16} /></Link>
      </div>
    </aside>
    <section className="ac-profile-panel">
      <h3>Учётная запись</h3>
      <p>{user.email} · {user.emailVerifiedAt
        ? `Email подтверждён (${displayDate(user.emailVerifiedAt, org?.timezone ?? 'UTC')})`
        : 'Email не подтверждён'}</p>
      {!user.emailVerifiedAt && <EmailVerificationForm />}
      <div style={{ marginTop: 20 }}>
        <button className="ac-button ac-button-outline" disabled={busy} onClick={() => void logout()}>Выйти из аккаунта</button>
      </div>
      {notice && <ServiceNotice>{notice}</ServiceNotice>}
    </section>
  </div>;
}

export function AccountPage({ page }: { page: AccountPageName }) {
  if (page === 'login' || page === 'register') return <AuthPage key={page} register={page === 'register'} />;
  return page === 'profile' ? <ProfilePage /> : <OrganizationsPage />;
}
