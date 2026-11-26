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
  if (token && config.url !== '/auth/login') config.headers.Authorization = 'Bearer ' + token;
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
export interface Organization { id: string; name: string; inn: string | null; timezone: string; discoverable: boolean; role: 'OWNER' | 'ADMIN' | 'EMPLOYEE' }
export interface Account { id: string; name: string; email: string }
export const orgRoles = { OWNER: 'Владелец', ADMIN: 'Администратор', EMPLOYEE: 'Сотрудник' };
export interface Resource { id: number; name: string; description: string | null; location: string | null; category: 'room' | 'equipment' | 'specialist' | 'zone'; requiresApproval: boolean }
export const resourceTypes = {
  room: { group: 'rooms', label: 'Помещение', icon: 'building', artwork: 'studio' },
  equipment: { group: 'equipment', label: 'Оборудование', icon: 'camera', artwork: 'camera' },
  specialist: { group: 'people', label: 'Специалист', icon: 'users', artwork: 'photographer' },
  zone: { group: 'zones', label: 'Спецзона', icon: 'layers', artwork: 'quiet' },
} as const;
export interface Booking {
  id: number; name: string; description: string | null; startAt: string; endAt: string;
  status: 'confirmed' | 'pending' | 'cancelled' | 'completed'; author: { id: string; name: string };
  assignedUserId: string | null; resources: {id: number; name: string}[]; resourceIds: number[];
  canCancel: boolean; cancellationReason: string | null;
}
export function initials(name: string) { return name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase(); }
