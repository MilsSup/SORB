import { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type Account, type Organization, type Booking, type Resource } from './client';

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
export function useBookings(from?: string, to?: string) {
  const { org } = useWorkspace();
  return useQuery({ queryKey: ['bookings', org?.id, from, to], enabled: !!org, queryFn: async ({ signal }) =>
    (await api.get<Booking[]>('/organizations/' + org!.id + '/bookings', { params: { from, to }, signal })).data });
}
