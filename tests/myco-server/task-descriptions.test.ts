import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import worker from '@myco-server-worker/index.js';
import { MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';
import {
  RETAINED_TASKS,
} from '@myco-server-worker/core/task-catalogue.js';

describe('task description registry gates', () => {
  it('read authority: members read every visible project or a named project and inaccessible projects reveal no descriptions', async () => {
    const f = sqliteEnv();
    try {
      seedMemberRoleAccount(f.sqlite);
      const env = { ...f.env, ...OWNER_ENV };
      const headers = { cookie: await ownerCookie(f.db, Date.now(), MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4' };
      for (const [path, status] of [['/api/tasks', 200], ['/api/tasks?project=missing', 404], ['/api/tasks?project=proj_1', 200], ['/api/tasks/names', 200], ['/api/tasks/names?project=missing', 404], ['/api/tasks/names?project=proj_1', 200]] as const) {
        const response = await worker.fetch(new Request(`https://s${path}`, { headers }), env);
        expect(response.status).toBe(status);
        if (status === 200) expect((await response.json() as { tasks: unknown[] }).tasks).toHaveLength(RETAINED_TASKS.length);
      }
    } finally { f.sqlite.close(); }
  });
});
