import type { Me, Permission, ScopedPermission } from '../lib/wire';
import { useMutation, useQuery, useQueryClient, type UseMutationOptions } from '@tanstack/react-query';
import { ApiError, fetchJson, SignedOutError } from '../lib/api';
import { ME_KEY } from '../lib/query-client';
import { live } from '../lib/live';
import { unlessUpdating } from '../lib/update-wait';

/** The Deployment's permission projection decides whether an action is offered. */
export function permissionOf(me: Me | undefined, key: 'runners' | 'settings' | 'keys' | 'people' | 'roles' | 'projects' | 'backups'): Permission {
  const projected = me?.permissions?.[key];
  if (projected !== undefined) return projected;
  return { allowed: false, reason: 'This permission is unavailable. Refresh the page.' };
}

/** Scope is the server's role permission, then the named resource's owner is checked at the control. */
export function scopeOf(me: Me | undefined, key: 'machines' | 'machineSettings' | 'runsCancel'): ScopedPermission<'all' | 'own' | 'none'> {
  const projected = me?.permissions?.[key];
  if (projected !== undefined) return projected;
  return { scope: 'none', reason: 'This permission is unavailable. Refresh the page.' };
}

/** The gate owns automatic recovery; every other observer shares its session read. */
export function useMe(options: { enabled?: boolean; recover?: true } = {}) {
  const fresh = options.recover
    ? live<Me>({ whileFailed: error => !(error instanceof SignedOutError) && !(error instanceof ApiError && error.code === 'sign_in_unconfigured') })
    : live('still');
  return useQuery({ queryKey: [...ME_KEY], queryFn: ({ signal }) => fetchJson<Me>('/auth/me', signal), enabled: options.enabled ?? true, ...fresh });
}

/** Whether the Deployment permits ordinary administration for this viewer. */
export function useIsAdmin(): boolean {
  return permissionOf(useMe().data, 'settings').allowed;
}

/** Identity-changing writes retain their outcome while the shared identity owns refresh failure, and do not wait for it through an update. */
export function useIdentityMutation<TData, TVariables>(options: Omit<UseMutationOptions<TData, Error, TVariables>, 'mutationFn'> & { mutationFn: (variables: TVariables) => Promise<TData> }) {
  const client = useQueryClient();
  return useMutation({
    ...options,
    mutationFn: async (variables: TVariables) => {
      const result = await options.mutationFn(variables);
      await client.cancelQueries({ queryKey: ME_KEY, exact: true });
      try {
        await unlessUpdating(client.fetchQuery({ queryKey: ME_KEY, queryFn: ({ signal }) => fetchJson<Me>('/auth/me', signal), staleTime: 0 }));
      } catch {
        await client.invalidateQueries({ queryKey: ME_KEY, exact: true, refetchType: 'none' });
      }
      return result;
    },
  });
}
