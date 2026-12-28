import { afterEach, beforeEach, describe, expect, it } from 'bun:test'; import fs from 'node:fs'; import path from 'node:path'; import { legacyMigrationState, readCutoverState } from '@myco/member/legacy-migration.js'; import { openCutoverProjects, PROJECT, SERVER, sha, type CutoverProjects, type Machine } from './cutover-machine.js'; import { type MemberRig } from '../member/helpers/server.js'; import { execFileSync } from 'node:child_process'; import { readRegistryEntry } from '@myco/member/registry.js';

describe('personal and work cutover destinations', () => {
  let m: Machine; let personal: MemberRig; let fetchBoth: MemberRig['fetch']; let projectsOn: CutoverProjects['projectsOn']; let HOMELAB: string; let PERSONAL: string; let release: () => void;
  beforeEach(async () => { ({ m, personal, fetchBoth, projectsOn, HOMELAB, PERSONAL, release } = await openCutoverProjects()); });
  afterEach(() => release());

  it('previews first, then places homelab only on personal and every other project only on work', async () => {
    const requests: string[] = [];
    const fetch: MemberRig['fetch'] = (input, init) => { requests.push(new URL(new Request(input, init).url).pathname); return fetchBoth(input, init); };
    const before = sha(m.vault);
    const dry = await m.run(['--dry-run'], { fetch, agents: [] });
    expect(dry.ok).toBe(true); expect(new Set(requests)).toEqual(new Set(['/import/legacy-history', '/members/status', '/tokens/refresh'])); expect(sha(m.vault)).toBe(before);
    expect(dry.out.join('\n')).toContain(`${HOMELAB} from ${m.vault}: to ${PERSONAL}`);
    expect(dry.out.join('\n')).toContain(`${PROJECT} from ${m.vault}: to ${SERVER}`);
    expect(fs.existsSync(path.join(m.mycoHome, 'member', 'cutover.json'))).toBe(false);
    const result = await m.run([], { fetch, agents: [] });
    expect(result.err).toEqual([]); expect(result.ok).toBe(true);
    for (const table of ['sessions', 'spores', 'events']) {
      expect(projectsOn(personal, table)).toEqual([{ project_id: HOMELAB }]);
      expect(projectsOn(m.rig, table)).toEqual([{ project_id: PROJECT }]);
    }
    expect(legacyMigrationState(m.mycoHome).state).toBe('moved');
    const state = readCutoverState(m.mycoHome);
    expect(state.version).toBe(2);
    expect(state.migrations![m.vault].projects[HOMELAB].destination).toMatchObject({ serverUrl: PERSONAL });
    expect(state.migrations![m.vault].projects[PROJECT].destination).toMatchObject({ serverUrl: SERVER });
    expect(sha(m.vault)).toBe(before);
  });

  /** The server never held this Project. */
  const without = (rig: MemberRig, id: string) => {
    const { sqlite } = rig.env;
    sqlite.run('PRAGMA foreign_keys=OFF'); sqlite.run('DELETE FROM projects WHERE project_id=?', [id]); sqlite.run('PRAGMA foreign_keys=ON');
  };
  const held = (rig: MemberRig) => rig.env.sqlite.query('SELECT p.project_id AS id, r.remote FROM projects p LEFT JOIN project_remotes r ON r.project_id=p.project_id ORDER BY p.project_id').all() as { id: string; remote: string | null }[];
  const settings = () => fs.readFileSync(path.join(m.home, '.claude', 'settings.json'), 'utf8');
  const vaultBytes = () => sha(m.vault);
  let vault: string;
  beforeEach(() => { vault = vaultBytes(); });
  const untouched = (before: string) => expect({ vault: vaultBytes(), settings: settings(), routed: readRegistryEntry(m.root, m.mycoHome), receipts: fs.existsSync(path.join(m.mycoHome, 'member', 'cutover.json')), done: m.done })
    .toEqual({ vault, settings: before, routed: null, receipts: false, done: [] });

  const probe = '/import/legacy-history', status = '/members/status';
  const answers: Record<string, { says: string; arrange?: () => void; answer?: (route: string, request: Request) => Promise<Response> | undefined }> = {
    'is slow': { says: 'took too long to answer', answer: (route, { signal }) => route !== probe ? undefined : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true })) },
    'cannot be reached': { says: 'could not be reached', answer: route => route === status ? Promise.reject(new Error('offline')) : undefined },
    'fails': { says: 'could not be reached, or could not answer', answer: async route => route === probe ? new Response('busy', { status: 503 }) : undefined! },
    'ended the sign-in': { says: `Run myco login ${SERVER}`, arrange: () => { m.rig.env.sqlite.run('UPDATE member_credentials SET revoked_at=1'); } },
    'is too old to create it': { says: 'Update that server', arrange: () => without(m.rig, PROJECT), answer: async route => route === status ? Response.json({ persisted: true, deploymentId: 'older' }) : undefined! },
    'archived the Project': { says: 'is archived', arrange: () => { m.rig.env.sqlite.run('UPDATE projects SET archived_at=1 WHERE project_id=?', [PROJECT]); } },
    'is not administered by this person': { says: 'An administrator must run the move', arrange: () => { without(m.rig, PROJECT); m.rig.env.sqlite.run("UPDATE members SET role='member'"); } },
  };
  for (const [server, { says, arrange, answer }] of Object.entries(answers)) it(`changes nothing when a server ${server}`, async () => {
    arrange?.();
    const before = settings(), projects = held(m.rig);
    const fetch: MemberRig['fetch'] = async (input, init) => {
      const request = new Request(input, init), { origin, pathname } = new URL(request.url);
      return (origin === SERVER ? await answer?.(pathname, request) : undefined) ?? fetchBoth(request);
    };
    const result = await m.run([], { fetch });
    expect(result.ok).toBe(false);
    expect(result.err.join('\n')).toContain(says); expect(result.err.at(-1)).toContain('Nothing was changed.');
    expect(held(m.rig)).toEqual(projects); untouched(before);
  }, 15_000);

  const unclear = 'It may have been created all the same';
  const stops: Record<string, { says: string[]; lands: boolean; answer: () => Response }> = {
    refused: { says: ['this server holds as many projects as it may', 'the project was not created on'], lands: false, answer: () => Response.json({ persisted: false, code: 'refused', reason: 'this server holds as many projects as it may' }) },
    lost: { says: [unclear, 'did not confirm'], lands: true, answer: () => { throw new Error('connection lost'); } },
    'answered by a gateway': { says: [unclear, 'did not confirm'], lands: true, answer: () => Response.json({ error: 'bad_gateway' }, { status: 502 }) },
    unreadable: { says: [unclear, 'did not confirm'], lands: true, answer: () => Response.json({ persisted: true }) },
  };
  for (const [stopped, { says, lands, answer }] of Object.entries(stops)) it(`creates the missing Projects before anything changes here, and finishes on the next run after one creation was ${stopped}`, async () => {
    without(m.rig, PROJECT); without(personal, HOMELAB);
    for (const [root, name] of [[m.root, 'app'], [path.join(m.home, 'Repos', 'homelab'), 'homelab']]) execFileSync('git', ['-C', root!, 'remote', 'add', 'origin', `git@github.com:acme/${name}.git`]);
    personal.env.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_captured','Captured here',1)");
    personal.env.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/homelab','proj_captured',1)");
    const before = settings(), holding = [held(m.rig), held(personal)], dry = await m.run(['--dry-run'], { fetch: fetchBoth });
    expect({ ok: dry.ok, err: dry.err }).toEqual({ ok: true, err: [] });
    expect(dry.out.join('\n')).toContain(`would create the project app (${PROJECT}) on ${SERVER}, with the repository address github.com/acme/app, unless another project on that server already has it`);
    expect(dry.out.join('\n')).toContain(`would create the project homelab (${HOMELAB}) on ${PERSONAL}, without its repository's address, which the project Captured here (proj_captured) already has`);
    expect([held(m.rig), held(personal)]).toEqual(holding);
    let made = 0;
    const first = await m.run([], { fetch: async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== '/members/projects' || (made += 1) < 2) return fetchBoth(request);
      untouched(before);
      if (lands) await fetchBoth(request);
      return answer();
    } });
    const said = first.err.join('\n'), created = made === 2 && held(m.rig).some(({ id }) => id === PROJECT);
    expect({ ok: first.ok, created }).toEqual({ ok: false, created: true });
    expect(said).toContain(`Created before it stopped, and still empty: app (${PROJECT}) on ${SERVER}.`);
    for (const words of says) expect(said).toContain(words);
    expect(said.includes(unclear)).toBe(lands);
    untouched(before);
    const second = await m.run([], { fetch: fetchBoth, agents: [] });
    expect({ ok: second.ok, err: second.err }).toEqual({ ok: true, err: [] });
    expect(held(m.rig)).toContainEqual({ id: PROJECT, remote: 'github.com/acme/app' });
    expect(held(personal)).toEqual(expect.arrayContaining([{ id: HOMELAB, remote: null }, { id: 'proj_captured', remote: 'github.com/acme/homelab' }]));
    expect(projectsOn(m.rig, 'sessions')).toEqual([{ project_id: PROJECT }]); expect(projectsOn(personal, 'sessions')).toEqual([{ project_id: HOMELAB }]);
  });

  it('refuses to route a bound personal repository to the work default', async () => {
    const result = await m.run(['--route', `${HOMELAB}=${SERVER}`], { fetch: fetchBoth, agents: [] });
    expect(result.ok).toBe(false); expect(result.err.join('\n')).toContain(`routes to ${PERSONAL}`);
    expect(personal.rows('events')).toBe(0); expect(m.rig.rows('events')).toBe(0);
  });
});
