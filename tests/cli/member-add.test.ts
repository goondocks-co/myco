import { afterEach, expect, it } from 'bun:test';
import { PROJECT_MEMBER_REFUSALS } from '@goondocks/myco-shared/vocabulary';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import type { MemberVerbDeps } from '@myco/cli/deployment-reader.js';
import { run } from '@myco/cli/member.js';

afterEach(() => { process.exitCode = 0; });

const MEMBERS = [{ id: 'mem_lin', label: 'Lin', role: 'member' }];
const PROJECTS = [{ projectId: 'proj_atlas', name: 'Atlas', sessionCount: 2, lastActivityAt: 1 }];
const MEMBERSHIP = { memberId: 'mem_lin', projectId: 'proj_atlas', revision: 1, startRevision: 1, via: 'add', addedBy: 'mem_ada', addedAt: 1 };

async function add(args: string[], put: object = { persisted: true, membership: MEMBERSHIP }, status = 200) {
  const requests: unknown[] = [], out: string[] = [], err: string[] = [];
  const deps: MemberVerbDeps = {
    env: { MYCO_SERVER_URL: 'https://add.invalid', MYCO_MEMBER_TOKEN: MYCO_TOKENS.member.format('a'.repeat(43)) },
    stdout: line => out.push(line), stderr: line => err.push(line),
    fetch: async (input, init) => {
      const request = new Request(input, init), { pathname } = new URL(request.url);
      requests.push([request.method, pathname, await request.text()]);
      if (request.method === 'PUT') return Response.json(put, { status });
      return Response.json(pathname === '/members/roles' ? { persisted: true, members: MEMBERS } : { persisted: true, projects: PROJECTS });
    },
  };
  process.exitCode = 0;
  await run(['add', '--credential', 'env', ...args], deps);
  const exit = process.exitCode;
  return { requests, out: out.map(line => JSON.parse(line)), err: err.join('\n'), exit };
}

it('lists whom and what there is to name, and adds the one person named to the one project named', async () => {
  expect(await add([])).toEqual({ requests: [['GET', '/members/roles', ''], ['POST', '/members/projects/list', '{}']], out: [{ members: MEMBERS, projects: PROJECTS }], err: '', exit: 0 });
  expect(await add(['--member', 'mem_lin', '--project', 'proj_atlas'])).toEqual({ requests: [['PUT', '/members/projects/proj_atlas/members/mem_lin', '{}']], out: [MEMBERSHIP], err: '', exit: 0 });
});

it('says the server’s reason and fails when nothing was added, and sends nothing for half a request', async () => {
  const named = ['--member', 'mem_lin', '--project', 'proj_atlas'];
  const reason = PROJECT_MEMBER_REFUSALS.project_archived;
  expect(await add(named, { persisted: false, code: 'project_archived', reason })).toMatchObject({ out: [], err: `myco member add: ${reason}`, exit: 2 });
  expect(await add(named, { persisted: false, code: 'unavailable', reason: 'unavailable' }, 503)).toMatchObject({ out: [], err: expect.stringContaining('run it again'), exit: 2 });
  expect(await add(['--member', 'mem_lin'])).toMatchObject({ requests: [], out: [], err: expect.stringContaining('--project'), exit: 2 });
});
