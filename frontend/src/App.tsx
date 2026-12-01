import { useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Icon } from './ui';
import { Brand } from './components/Brand';
import { CalendarPage } from './components/CalendarPage';
import { WorkspacePage } from './components/WorkspacePages';
import { AccountPage } from './components/AccountPages';
import { PreviewDialog, type DialogState } from './components/PreviewDialog';
import { CancellationDialog } from './components/CancellationDialog';
import { api, errorText, useToken, type Organization, type Account, type Booking, orgRoles, initials, setSession } from './api/client';
import { WorkspaceContext, useNotifications, useResources, useWorkspace } from './api/workspace';
import { localDay } from './api/dates';

const pages = [
  { page:'calendar', title:'Календарь ресурсов', label:'Календарь',icon:'calendar' },
  { page:'resources', title:'Ресурсы', label:'Ресурсы',icon:'grid' },
  { page:'bookings', title:'Мои бронирования', label:'Мои бронирования',icon:'clipboard' },
  { page:'approvals', title:'Согласование', label:'Согласование',icon:'approvals' },
  { page:'team', title:'Участники', label:'Участники',icon:'users' },
  { page:'settings', title:'Настройки организации', label:'Настройки',icon:'settings' },
] as const;
export function App() {
  const token = useToken();
  return <Session key={token ?? 'guest'} signedIn={!!token} />;
}
function Session({ signedIn }: { signedIn: boolean }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={client}>{signedIn ? <Authenticated /> : <Routes><Route path="/register" element={<AccountPage page="register" />} /><Route path="/login" element={<AccountPage page="login" />} /><Route path="*" element={<Navigate to="/login" replace />} /></Routes>}</QueryClientProvider>;
}
function Authenticated() {
  const me = useQuery({ queryKey: ['me'], queryFn: async ({ signal }) => (await api.get<Account>('/auth/me', { signal })).data });
  const organizations = useQuery({ queryKey: ['organizations'], queryFn: async ({ signal }) => (await api.get<Organization[]>('/organizations', { signal })).data });
  const [picked, setPicked] = useState<string | null>(null);
  const [dates, setDates] = useState<Record<string, string>>({});
  if (me.isError || organizations.isError) return <main className="empty-state" role="alert"><p>{errorText(me.error ?? organizations.error)}</p><button className="button" onClick={() => { void me.refetch(); void organizations.refetch(); }}>Повторить</button><button className="button" onClick={() => setSession(null)}>Вернуться ко входу</button></main>;
  if (!me.data || !organizations.data) return <main className="empty-state" role="status">Загружаем рабочее пространство…</main>;
  const user = me.data, storageKey = 'rezervika-organization-' + user.id;
  let preferred = picked;
  if (!preferred) { try { preferred = localStorage.getItem(storageKey); } catch { /* optional storage */ } }
  const org = organizations.data.find(row => row.id === preferred) ?? organizations.data[0] ?? null;
  const selectOrg = (id: string) => { setPicked(id); try { localStorage.setItem(storageKey, id); } catch { /* optional storage */ } };
  const day = (org && dates[org.id]) ?? localDay(new Date(), org?.timezone ?? 'UTC');
  const changeDay = (value: string) => { if (org && value) setDates(previous => ({ ...previous, [org.id]: value })); };
  return <WorkspaceContext.Provider value={{ user, org, organizations: organizations.data, selectOrg, day, changeDay }}><Shell key={org?.id ?? 'none'} /></WorkspaceContext.Provider>;
}
function Shell() {
  const location = useLocation();
  const { user, org, organizations, selectOrg } = useWorkspace();
  const resourcesQuery = useResources();
  const notificationsQuery = useNotifications();
  const [theme, setTheme] = useState(() => { try { return localStorage.getItem('rezervika-theme') === 'dark' ? 'dark' : 'light'; } catch { return 'light'; } });
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [cancellation, setCancellation] = useState<Booking | null>(null);
  const isAdmin = org?.role === 'ADMIN' || org?.role === 'OWNER';
  const isResponsible = (resourcesQuery.data ?? []).some(r => r.responsibleUsers.some(u => u.userId === user.id));
  const workspaceRole = isAdmin ? 'admin' : isResponsible ? 'responsible' : 'employee';
  const unreadCount = notificationsQuery.data?.unreadCount ?? 0;
  const name = org?.name ?? 'Выбрать организацию', role = org ? orgRoles[org.role] : 'Нет организации';
  const page = location.pathname.slice(1), isCalendar = page === 'calendar' || page === '';
  const title = pages.find(p => p.page === page)?.title ?? (page === 'profile' ? 'Мой профиль' : page === 'organizations' ? 'Мои организации' : 'Календарь ресурсов');
  useEffect(() => {
    document.documentElement.dataset.theme = theme; document.documentElement.style.colorScheme = theme;
    try { localStorage.setItem('rezervika-theme', theme); } catch { /* optional storage */ }
  }, [theme]);
  useEffect(() => { document.title = title + ' — Резервика'; window.scrollTo(0, 0); }, [title]);
  const close = () => setSidebarOpen(false);
  const cancel = (booking: Booking) => { if (booking.canCancel) { setDialog(null); setCancellation(booking); } };
  const editBooking = (booking: Booking) => { if (booking.canEdit) setDialog({ type: 'booking', booking }); };
  if (['register','login',''].includes(page)) return <Navigate to={org ? '/calendar' : '/organizations'} replace />;
  if (!org && !['profile','organizations'].includes(page)) return <Navigate to="/organizations" replace />;
  const nav = (list: typeof pages[number][]) => list.map(item => <NavLink key={item.page} to={'/'+item.page} onClick={close}><Icon name={item.icon} size={19}/><span>{item.label}</span></NavLink>);
  return <div className={'app-shell' + (isCalendar ? ' is-calendar' : '')}>
    <a className="skip-link" href="#main-content">Перейти к содержимому</a>
    {sidebarOpen && <button className="sidebar-scrim" aria-label="Закрыть навигацию" onClick={close}/>}
    <aside id="main-sidebar" className={'app-sidebar'+(sidebarOpen?' open':'')} onKeyDown={e=>{ if(e.key==='Escape')close(); }}>
      <Link className="brand" to="/calendar" onClick={close} aria-label="Резервика — календарь"><Brand/></Link>
      <details className="organization-switcher"><summary><span className="organization-avatar"><Icon name="building" size={19}/></span><span><strong>{name}</strong><small>Организация</small></span><Icon name="chevron-down" size={15}/></summary><div className="organization-menu">{organizations.map(o=><Link key={o.id} to="/calendar" onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');selectOrg(o.id);close();}}>{o.name}{o.id===org?.id&&<Icon name="check" size={16}/>}</Link>)}<Link to="/organizations" onClick={e=>{e.currentTarget.closest('details')?.removeAttribute('open');close();}}>Мои организации<Icon name="arrow-up-right" size={16}/></Link></div></details>
      <span className="nav-label">ПРОСТРАНСТВО</span><nav className="sidebar-navigation" aria-label="Основная навигация">{nav(pages.slice(0, isAdmin || isResponsible ? 4 : 3))}</nav>
      {isAdmin&&<><span className="nav-label management-label">УПРАВЛЕНИЕ</span><nav className="sidebar-navigation" aria-label="Управление организацией">{nav(pages.slice(4))}</nav></>}
      <div className="sidebar-bottom"><div className="sidebar-utility"><button onClick={()=>setDialog({type:'help'})}><Icon name="help" size={18}/>Помощь</button><button className="theme-switch" aria-label="Сменить тему" onClick={()=>setTheme(theme==='light'?'dark':'light')}><Icon name={theme==='light'?'moon':'sun'} size={18}/></button></div>
      <Link className="sidebar-profile" to="/profile" onClick={close}><span className="avatar profile-avatar">{initials(user.name)}</span><span><strong>{user.name}</strong><small>{role}</small></span><Icon name="chevron-right" size={15}/></Link></div></aside>
    <div className="app-workspace"><header className="topbar"><div className="topbar-location"><button className="icon-button mobile-menu" aria-label="Открыть навигацию" aria-expanded={sidebarOpen} onClick={()=>setSidebarOpen(!sidebarOpen)}><Icon name="menu"/></button><Icon name="building" size={17}/><span>{name}</span><span className="breadcrumb-separator">/</span><strong>{title}</strong></div><div className="topbar-actions"><span className="role-picker"><Icon name="user" size={15}/>{role}</span>{org&&<button className="icon-button notification-button" aria-label={`Уведомления (${unreadCount})`} onClick={()=>setDialog({type:'notifications'})}><Icon name="bell" size={19}/>{unreadCount>0&&<span/>}</button>}<button className="icon-button" aria-label="Поиск ресурсов" onClick={()=>setDialog({type:'search'})}><Icon name="search" size={19}/></button><Link to="/profile" className="avatar topbar-avatar" aria-label="Мой профиль">{initials(user.name)}</Link></div></header>
      <main id="main-content" className="main-content"><div className="page-heading"><div className={isCalendar?'calendar-heading-copy':undefined}><h1>{title}</h1>{isCalendar&&<p>Помещения, техника и команда — в одном расписании.</p>}</div>{org&&['calendar','resources','bookings'].includes(page)&&<button className="button button-primary new-booking-button" onClick={()=>setDialog({type:'booking'})}><Icon name="plus" size={18}/>Новое бронирование</button>}</div>
      <Routes><Route path="/calendar" element={<CalendarPage onEvent={event=>setDialog({type:'event',event})}/>}/>
      {(['resources','bookings','approvals','team','settings'] as const).map(p=><Route key={p} path={'/'+p} element={<WorkspacePage page={p} role={workspaceRole} onCancelBooking={cancel} onEditBooking={editBooking}/>}/>)}
      <Route path="/organizations" element={<AccountPage page="organizations"/>}/><Route path="/profile" element={<AccountPage page="profile"/>}/><Route path="*" element={<Navigate to="/calendar" replace/>}/></Routes></main></div>
    {dialog&&<PreviewDialog key={dialog.type==='booking'&&dialog.booking?`edit-${dialog.booking.id}`:dialog.type} state={dialog} onClose={()=>setDialog(null)} onCancelBooking={cancel} onEditBooking={editBooking}/>}
    {cancellation&&<CancellationDialog booking={cancellation} onClose={()=>setCancellation(null)}/>}
  </div>;
}

