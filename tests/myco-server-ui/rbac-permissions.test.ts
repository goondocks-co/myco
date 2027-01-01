import type { Me } from '../../packages/myco-server/ui/src/lib/wire';
import { describe, expect, it } from 'bun:test';
import { permissionOf, scopeOf } from '../../packages/myco-server/ui/src/hooks/use-me';
import { dashboardMe } from '../helpers/dashboard-permissions';

const admin: Me = dashboardMe({ sub: '1', login: 'ada', owner: false, member: { id: 'mem_ada', label: 'Ada', role: 'admin' } });

describe('dashboard RBAC projection', () => {

  it('keeps missing permission fields closed', () => {
    const incomplete = { ...admin, permissions: undefined } as unknown as Me;
    expect(permissionOf(incomplete, 'backups').allowed).toBe(false);
    expect(scopeOf(incomplete, 'runsCancel').scope).toBe('none');
  });
});
