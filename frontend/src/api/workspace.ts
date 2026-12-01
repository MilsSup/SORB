import { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  api, type Account, type ApprovalsResponse, type Booking, type JoinRequestItem, type Member,
  type NotificationsResponse, type OrgSchedule, type Organization, type Resource, type ResourceGroup,
} from './client';

interface Workspace {
  user: Account; organizations: Organization[]; org: Organization | null;
  selectOrg: (id: string) => void; day: string; changeDay: (day: string) => void;
}
export const WorkspaceContext = createContext<Workspace | null>(null);
export function useWorkspace() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('Не выбрана рабочая область');
  return workspace;
}
export function useResources() {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['resources', org?.id], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<Resource[]>('/organizations/' + org!.id + '/resources', { signal })).data });
}
export function useGroups() {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['groups', org?.id], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<ResourceGroup[]>('/organizations/' + org!.id + '/groups', { signal })).data });
}
export function useOrgSchedule() {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['org-schedule', org?.id], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<OrgSchedule>('/organizations/' + org!.id + '/schedule', { signal })).data });
}
export function useMembers() {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['members', org?.id], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<Member[]>('/organizations/' + org!.id + '/members', { signal })).data });
}
export function useJoinRequests(enabled: boolean) {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['join-requests', org?.id], enabled: !!org && enabled, queryFn: async ({ signal }) =>
    (await api.get<JoinRequestItem[]>('/organizations/' + org!.id + '/join-requests', { signal })).data });
}
export function useBookings(from?: string, to?: string) {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['bookings', org?.id, from, to], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<Booking[]>('/organizations/' + org!.id + '/bookings', { params: { from, to }, signal })).data });
}
export function useApprovals(enabled = true) {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['approvals', org?.id], enabled: !!org && enabled, queryFn: async ({ signal }) =>
    (await api.get<ApprovalsResponse>('/organizations/' + org!.id + '/approvals', { signal })).data });
}
export function useNotifications() {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['notifications', org?.id], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<NotificationsResponse>('/organizations/' + org!.id + '/notifications', { signal })).data });
}
