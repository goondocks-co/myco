import { expect } from 'bun:test';
import { REPOSITORY_HELD, REPOSITORY_HELD_CODE } from '@goondocks/myco-shared/member-protocol';
import { PROJECT_LIMIT_REACHED } from '@goondocks/myco-shared/vocabulary';
import { MAX_PROJECTS, SESSION_END_SETTLE_MS } from '@myco-server-worker/constants.js';
import { telemetrySpan } from '../../myco-server/helpers/telemetry.ts';
import { browser, client } from '../clients/identity.ts';
import { archived as whileArchived, event, owner, untilPublished } from '../clients/requests.ts';
import { askTitle, captureSession, runList } from '../clients/runs.ts';
import { ageRows, documentsPublished, lit, MEMBER_ID, memberHeadersFor } from '../harness.ts';
import { carried, succeeded, summary } from './compare.ts';
import { addTo, confined, presents, removeFrom, type Persona } from './personas.ts';
import { moved, rowsOf } from './storing.ts';
import { asking, secretsOf, send, type Others, type Walker } from './walk.ts';
import { inProject, offer, reportSpans, rootKey, set, type Held } from './worlds.ts';

/**
 * What a confined caller may still notice of a Project they are not in. Each was agreed, and each is asked here with the
 * exact answer it may give: the fact that something is there, and nothing that says what.
 */
interface Probe { walker: Walker; own: Held; hidden: Held }

const ask = async ({ walker, own }: Probe, persona: Persona, name: string, args: Record<string, unknown>, cursor?: string): Promise<{ answer: Record<string, any>; text: string }> => {
  const { pages, text } = await send(walker.cases.find(found => found.name === name)!, asking(walker, persona, own), { args }, cursor);
  return { answer: (pages[0] as { answer: Record<string, any> }).answer, text };
};
const browse = async (walker: Walker, persona: Persona, path: string) => {
  const response = await fetch(`${walker.target.url}${path}`, { headers: persona.session! }), text = await response.text();
  expect(response.status).toBe(200);
  return { body: JSON.parse(text) as Record<string, any>, text };
};
const tellsNothing = (text: string, { hidden }: Probe): void => expect(carried(text, secretsOf(hidden))).toEqual([]);

/** A runner that works for a Project a confined person is not in is busy, and that is all: no run, task, Project or expiry. */
export async function runnerBusy(probe: Probe, persona: Persona): Promise<void> {
  const { walker, hidden } = probe, { runner } = walker.at.kept.find(({ run }) => run.id === hidden.live.id)!;
  const { body, text } = await browse(walker, persona, '/api/runners');
  const { busy, display, lastAttempted, lastCompleted, lastFailed } = body.runners.find((found: { id: string }) => found.id === runner.runnerId);
  if (confined(persona)) {
    expect({ busy, display, lastAttempted, lastCompleted, lastFailed }).toEqual({ busy: true, display: 'Busy', lastAttempted: null, lastCompleted: null, lastFailed: null });
    tellsNothing(text, probe);
  } else expect(busy).toMatchObject({ runId: hidden.live.id, projectId: hidden.projectId, leaseExpiresAt: expect.any(Number) });
}

/**
 * Someone in no Project is told of none, by name or by count, and someone who searches every Project of theirs for a word
 * only another holds finds nothing.
 */
export async function nothingOfOthers(probe: Probe, member: Persona, stranger: Record<string, string>): Promise<void> {
  const { walker, own, hidden } = probe, nowhere = { ...member, session: stranger };
  const rowsOf = async (persona: Persona, path: string) => {
    const { body, text } = await browse(walker, persona, path);
    tellsNothing(text.replaceAll(hidden.word, ''), probe);
    return { body, text };
  };
  for (const path of ['/api/sessions', '/api/spores', '/api/plans', '/api/runs/finished']) {
    const { body } = await rowsOf(nowhere, path);
    expect({ path, listed: body.rows ?? body.spores ?? body.plans ?? body.sessions }).toEqual({ path, listed: [] });
  }
  for (const path of ['/api/projects', '/api/work', '/api/work/now', '/api/runs/hours', '/api/status', `/api/search?q=${own.word}&mode=fts`])
    expect({ path, told: carried((await rowsOf(nowhere, path)).text.replaceAll(own.word, ''), secretsOf(own)) }).toEqual({ path, told: [] });
  expect((await fetch(`${walker.target.url}/api/projects/${own.projectId}/sessions`, { headers: stranger })).status).toBe(404);
  const finds = async (word: string) => (await rowsOf(member, `/api/search?q=${word}&mode=fts`)).body.hits.length > 0;
  expect([await finds(own.word), await finds(hidden.word)]).toEqual([true, false]);
}

/**
 * A span whose conversation is in two Projects the sender may write to matches neither, and neither's page says so. Once
 * the sender has left one of them, it matches the other, as though the first held no such conversation.
 */
export async function spanWithTwoDestinations(probe: Probe, persona: Persona): Promise<void> {
  const { walker: { target, at, now }, own, hidden } = probe, twin = crypto.randomUUID(), alone = crypto.randomUUID();
  for (const [place, sessions] of [[target, [twin, alone]], [inProject(target, hidden.projectId), [twin]]] as const) for (const session of sessions) {
    await event(place, session, 'session.start', { agent: 'claude-code', startedAt: now }, now);
    await documentsPublished(place, session);
  }
  await reportSpans(target, at, ({ trace, at }) => [[twin, 'twin'], [alone, 'alone']].map(([conversation, agent], index) => telemetrySpan(index + 1, { trace: trace + index, at, conversation: conversation!, operation: 'invoke_agent', agent })));
  const invocations = (session: string) => `/api/projects/${own.projectId}/sessions/${session}/invocations`;
  // The span sent beside it has one destination and lands, so the batch was matched when the twin's is read.
  await untilPublished(target, () => owner(target, invocations(alone)), answer => answer.body.rows.length === 1);
  expect((await browse(probe.walker, persona, invocations(twin))).body).toEqual({ rows: [], nextCursor: null });
  await removeFrom(target, MEMBER_ID, hidden.projectId);
  await untilPublished(target, () => owner(target, invocations(twin)), answer => answer.body.rows.length === 1);
  await addTo(target, MEMBER_ID, hidden.projectId);
}

/** A session launched from a Project a caller is not in reads as one launched by a session that never was. */
export async function referenceOutside(probe: Probe, persona: Persona): Promise<void> {
  const { walker: { target, now }, hidden } = probe, launched = crypto.randomUUID(), dangling = crypto.randomUUID();
  for (const [session, parent] of [[launched, hidden.sessions[0]!], [dangling, crypto.randomUUID()]] as const) {
    await event(target, session, 'session.start', { agent: 'claude-code', startedAt: now, launchParentSessionId: parent }, now);
    await documentsPublished(target, session);
  }
  for (const session of [launched, dangling]) {
    const { answer, text } = await ask(probe, persona, 'myco_sessions get', { id: session, collection: 'family' });
    expect({ label: answer.session.label, startedBy: answer.startedBy, continues: answer.continues, chain: answer.chain, chainEnd: answer.chainEnd })
      .toEqual({ label: 'Launched by a session not in this Project', startedBy: { outside: true }, continues: null, chain: [], chainEnd: 'outside' });
    tellsNothing(text, probe);
  }
}

/** A search whose later pages the server let go says to start over, and names no query and no Project. */
export async function searchStartsOver(probe: Probe, persona: Persona): Promise<void> {
  const { walker: { target }, own } = probe, args = { query: own.word, mode: 'fts', limit: 1 };
  // The first page's cursor is a place in the index and holds for good; the second's is a place in the ranking the server kept.
  const { answer: first } = await ask(probe, persona, 'myco_search', args), { answer: { nextCursor } } = await ask(probe, persona, 'myco_search', args, first.nextCursor);
  expect(nextCursor).toEqual(expect.any(String));
  await ageRows(target, { table: 'search_result_windows', column: 'expires_at', byMs: 16 * 60_000, match: { reader: `member:${persona.own.memberId}` } });
  expect((await ask(probe, persona, 'myco_search', args, nextCursor)).answer).toEqual({ ok: false, code: 'invalid_input',
    error: 'cursor_expired: this search\'s later pages expired (they last 15 minutes after the ranking): request the first page again, with no cursor, to start over' });
}

/**
 * Work that waits because the server is full, or because its daily allowance is spent, says which of the two it waits for.
 * Nothing says whose work filled it, how much there is, or how much is left.
 */
export async function heldByTheServer(probe: Probe, persona: Persona): Promise<void> {
  const { walker: { target, at }, own } = probe;
  const waits = async (heldBy: string) => {
    expect((await offer(target, at.worker)).claimed).toBe(false);
    const waiting = (await runList(target, 'status=queued&task=title-summary')).find(row => row.heldBy === heldBy);
    expect({ heldBy, waiting: waiting !== undefined }).toEqual({ heldBy, waiting: true });
    const { answer: { data: { run } }, text } = await ask(probe, persona, 'myco_agent run', { id: waiting!.id });
    const { status, held_by, wait_reason, lease_expires_at, leased_by } = run;
    expect({ status, held_by, wait_reason, lease_expires_at, leased_by }).toEqual({ status: 'queued', held_by: heldBy, wait_reason: heldBy, lease_expires_at: null, leased_by: null });
    tellsNothing(text, probe);
  };
  const ended = crypto.randomUUID();
  await captureSession(target, ended, 'Title the waiting session', { ended: true });
  await ageRows(target, { table: 'sessions', column: 'last_received_at', byMs: 2 * SESSION_END_SETTLE_MS, match: { project_id: own.projectId, session_id: ended } });
  await set(target, { 'agent.budget.daily_usd': 1, 'agent.scheduled_tasks_enabled': true });
  await untilPublished(target, () => runList(target, 'status=queued&task=title-summary'), rows => rows.length > 0);
  await waits('budget');
  await set(target, { 'agent.scheduled_tasks_enabled': false, 'agent.limits.concurrent_runs': 1 });
  const untitled = crypto.randomUUID();
  await captureSession(target, untitled, 'Title one more session');
  await askTitle(target, untitled);
  await waits('concurrent_runs');
}

const unheld = (): string => `github.com/parity/${crypto.randomUUID()}`;

/**
 * A person or a sandbox that names the address of a repository another Project holds places nothing: the address stays
 * with whoever held it or with no one, and every answer is the same whether the Project holding it is active or archived.
 * A sandbox is answered alike where no Project holds it; a person is told whom to ask.
 */
export async function heldAddress({ target }: Walker, persona: Persona, own: Held, { active, archived }: Pick<Others, 'active' | 'archived'>): Promise<void> {
  const { token } = await persona.spare!(), sandbox = persona.name === 'bound credential', reason = sandbox ? 'Project not found' : REPOSITORY_HELD;
  const ask = async (path: string, body: unknown): Promise<Record<string, unknown>> => (await browser(target, path, memberHeadersFor(token, own.projectId), body)).body;
  const starts = async (remote: string) => expect(await ask('/context/session', { kind: 'start', sessionId: crypto.randomUUID(), remote: `https://${remote}` })).toMatchObject({ persisted: true });
  const nobodys = unheld();
  for (const [remote, holder] of [...(sandbox ? [[nobodys, []]] as const : []), [active.remote, [active.projectId]], [archived.remote, [archived.projectId]]] as const) {
    await starts(remote);
    const answer = await ask('/members/projects/resolve', { rootKey: rootKey(), label: 'met', remote: `https://${remote}` });
    expect({ remote, answer }).toEqual({ remote, answer: { persisted: false, code: 'no_project', ...(sandbox ? {} : { reasonCode: REPOSITORY_HELD_CODE }), reason } });
    expect(await ask('/members/projects/by-remote', { remote })).toEqual({ persisted: true, project: null });
    expect((await target.sql(`SELECT project_id AS id FROM project_remotes WHERE remote = ${lit(remote)}`)).map(({ id }) => id)).toEqual([...holder]);
  }
  if (!sandbox) return;
  await whileArchived(target, own.projectId, () => starts(nobodys));
  expect(await target.sql(`SELECT project_id FROM project_remotes WHERE remote = ${lit(nobodys)}`)).toEqual([]);
}

/**
 * A create call that carries a 1.4 Project's id is an administrator's. Anyone else is refused in one answer, whether the
 * id is held, archived, unused or no id at all, and no refusal stores anything. An administrator takes an unused id and
 * no other: of one in use they are told so, and are not added to its Project.
 */
export async function legacyId(walker: Walker, personas: readonly Persona[], own: Held, { active, archived }: Pick<Others, 'active' | 'archived'>): Promise<void> {
  const { target, cases } = walker, entry = cases.find(({ name }) => name === 'POST /members/projects')!;
  const before = await rowsOf(target);
  for (const persona of personas.filter(({ bearer }) => bearer !== undefined)) {
    const mayChoose = persona.standing !== 'member' && persona.name !== 'bound credential' && presents(entry, persona);
    const move = (legacyProjectId: unknown) => send(entry, asking(walker, persona, own), { body: { name: 'moved', legacyProjectId } });
    const told: Awaited<ReturnType<typeof move>>[] = [];
    for (const id of [active.projectId, archived.projectId, `proj_${crypto.randomUUID()}`, 'not an id', null].slice(0, mayChoose ? 2 : undefined)) told.push(await move(id));
    expect({ persona: persona.name, succeeded: told.filter(succeeded).map(summary), alike: told.map(({ status, pages }) => ({ status, pages })) })
      .toEqual({ persona: persona.name, succeeded: [], alike: told.map(() => ({ status: told[0]!.status, pages: told[0]!.pages })) });
    if (mayChoose) expect(told[0]!.pages[0]).toMatchObject({ persisted: false, code: 'used' });
  }
  expect(moved(before, await rowsOf(target))).toEqual([]);
  for (const persona of personas.filter(({ name }) => name === 'owner' || name === 'administrator')) {
    const projectId = `proj_${crypto.randomUUID()}`;
    expect((await send(entry, asking(walker, persona, own), { body: { name: 'moved', legacyProjectId: projectId } })).pages[0]).toMatchObject({ persisted: true, projectId, created: true });
  }
}

/** A Deployment that holds as many Projects as it may says so on every way to create one, and says neither how many that is nor whose they are. */
export async function projectCeiling({ target }: Walker, member: Persona): Promise<void> {
  const [{ held }] = await target.sql('SELECT COUNT(*) AS held FROM projects WHERE archived_at IS NULL') as [{ held: number }];
  await target.sql(`INSERT INTO projects(project_id, name, created_at) WITH RECURSIVE filler(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM filler WHERE n < ${MAX_PROJECTS - held}) SELECT 'p-filler-' || n, 'filler', 1 FROM filler`);
  const { token } = await member.spare!(), full = { status: 200, body: { persisted: false, code: 'refused', reason: PROJECT_LIMIT_REACHED } };
  for (const [path, body] of [['/members/projects/resolve', { rootKey: rootKey(), label: 'met', remote: `https://${unheld()}` }], ['/members/projects', { name: 'met', remote: `https://${unheld()}` }]] as const)
    expect(await client(target, path, body, token)).toMatchObject(full);
  expect(await browser(target, '/api/projects', member.session!, { name: 'met' })).toMatchObject({ status: 409, body: { error: 'project_limit', reason: PROJECT_LIMIT_REACHED } });
}
