import axios from 'axios';
import { useSyncExternalStore } from 'react';

export const api = axios.create({ baseURL: import.meta.env.VITE_API_URL || 'http://localhost:3000', timeout: 12000 });
const storageKey = 'rezervika-session-v1';
function readToken() {
  try { return sessionStorage.getItem(storageKey) ?? localStorage.getItem(storageKey); }
  catch { return null; }
}
let token = readToken();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function setSession(value: string | null, remember = false) {
  try {
    sessionStorage.removeItem(storageKey);
    localStorage.removeItem(storageKey);
    if (value) (remember ? localStorage : sessionStorage).setItem(storageKey, value);
  } catch { /* A memory-only session works when storage is unavailable. */ }
  token = value;
  listeners.forEach(listener => listener());
}
export const useToken = () => useSyncExternalStore(subscribe, () => token);
window.addEventListener('storage', event => {
  if (event.key !== storageKey && event.key !== null) return;
  token = readToken();
  listeners.forEach(listener => listener());
});
api.interceptors.request.use(config => {
  if (token && config.url !== '/auth/login' && config.url !== '/auth/register') {
    config.headers.Authorization = 'Bearer ' + token;
  }
  return config;
});
api.interceptors.response.use(response => response, error => {
  if (token && error.response?.status === 401 && error.config?.headers?.Authorization === 'Bearer ' + token) setSession(null);
  return Promise.reject(error);
});
export function errorText(error: unknown) {
  if (axios.isAxiosError(error)) return String(error.response?.data?.error ?? 'Не удалось связаться с сервером. Попробуйте ещё раз.');
  return error instanceof Error ? error.message : 'Не удалось выполнить запрос.';
}

export interface Organization {
  id: string;
  name: string;
  inn: string | null;
  city: string | null;
  timezone: string;
  description: string | null;
  discoverable: boolean;
  hasCustomSchedule: boolean;
  approvalDeadlineHours: number;
  revisionDeadlineHours: number;
  role: 'OWNER' | 'ADMIN' | 'EMPLOYEE';
}
export interface Account { id: string; name: string; email: string; emailVerifiedAt?: string | null }
export const orgRoles = { OWNER: 'Владелец', ADMIN: 'Администратор', EMPLOYEE: 'Сотрудник' };

export interface ScheduleSlot { dayOfWeek: number; startTime: string; endTime: string }
export interface OrgSchedule { timezone: string; hasCustomSchedule: boolean; intervals: ScheduleSlot[] }
export interface ResourceGroup { id: number; name: string }
export interface ResourceResponsible { userId: string; name: string; email: string }
export interface ResourceException {
  id: number;
  resourceId: number;
  kind: 'holiday' | 'maintenance' | 'repair' | 'absence';
  reason: string | null;
  startAt: string;
  endAt: string;
  createdById: string;
  createdAt: string;
}
export const MAX_RESOURCE_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_RESOURCE_IMAGES = 10;
export const ACCEPTED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export interface ResourceMedia {
  id: string;
  resourceId: number;
  fileName: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
  sizeBytes: number;
  sortOrder: number;
  createdAt: string;
}
export interface Resource {
  id: number;
  name: string;
  description: string | null;
  characteristic: string | null;
  location: string | null;
  category: 'room' | 'equipment' | 'specialist' | 'zone';
  requiresApproval: boolean;
  roomId: number | null;
  mobility: 'stationary' | 'portable' | null;
  serviceMode: 'office' | 'remote' | 'hybrid' | null;
  useOrganizationSchedule: boolean;
  schedule: ScheduleSlot[];
  groups: ResourceGroup[];
  responsibleUsers: ResourceResponsible[];
  exceptions: ResourceException[];
  media: ResourceMedia[];
}

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: 'OWNER' | 'ADMIN' | 'EMPLOYEE';
  createdAt: string;
}

export interface JoinRequestItem {
  id: string;
  organizationId: string;
  userId: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  createdAt: string;
  user: { id: string; name: string; email: string };
}

export const resourceTypes = {
  room: { group: 'rooms', label: 'Помещение', icon: 'building', artwork: 'studio' },
  equipment: { group: 'equipment', label: 'Оборудование', icon: 'camera', artwork: 'camera' },
  specialist: { group: 'people', label: 'Специалист', icon: 'users', artwork: 'photographer' },
  zone: { group: 'zones', label: 'Спецзона', icon: 'layers', artwork: 'quiet' },
} as const;

export const exceptionKindLabels = {
  holiday: 'Выходной',
  maintenance: 'Обслуживание',
  repair: 'Ремонт',
  absence: 'Отсутствие специалиста',
} as const;

export interface BookingResource {
  id: number;
  name: string;
  approvalStatus: 'pending' | 'approved' | 'rejected';
  isAutomatic: boolean;
  decidedBy: { id: string; name: string } | null;
  decidedAt: string | null;
  decisionComment: string | null;
}

export interface Booking {
  id: number;
  name: string;
  description: string | null;
  startAt: string;
  endAt: string;
  status: 'confirmed' | 'pending' | 'revision' | 'cancelled' | 'completed';
  version: number;
  targetBookingId: number | null;
  activeEditId: number | null;
  approvalDeadlineAt: string | null;
  revisionDeadlineAt: string | null;
  author: { id: string; name: string };
  assignedUserId: string | null;
  resources: BookingResource[];
  resourceIds: number[];
  canCancel: boolean;
  canEdit: boolean;
  cancellationReason: string | null;
  cancelledAt: string | null;
  cancelledById: string | null;
}

export interface BookingDecisionLog {
  id: number;
  bookingId: number;
  bookingName: string;
  version: number;
  resourceId: number;
  resourceName: string;
  timeStart: string;
  timeEnd: string;
  decision: 'pending' | 'approved' | 'rejected';
  isAutomatic: boolean;
  actor: { id: string; name: string } | null;
  comment: string | null;
  createdAt: string;
}

export interface ApprovalsResponse {
  responsibleResourceIds: number[];
  pendingBookings: Booking[];
  history: BookingDecisionLog[];
}

export interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  bookingId: number | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationsResponse {
  unreadCount: number;
  items: NotificationItem[];
}

export function initials(name: string) { return name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase(); }
