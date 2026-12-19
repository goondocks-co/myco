import { expect } from 'bun:test';
import { CURATION_DAILY_LIMIT_LEAF } from '@myco-server-worker/core/settings.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { RUN_AUDIT } from '../../helpers/run-audit.ts';
import { offeredHarness } from '../../myco-server/helpers/offered-harness.ts';
import { telemetryBatch, telemetrySpan } from '../../myco-server/helpers/telemetry.ts';
import { promptContext } from '../clients/capture.ts';
import { accountSession, assignRole, browser, client, joinMember, memberView, person, registerRunner, runnerBearer } from '../clients/identity.ts';
import { event, mcp, owner, putSetting, resetSetting, runTool } from '../clients/requests.ts';
import { askTitle, cancelRun, dispatch, repository } from '../clients/runs.ts';
import { PARITY_OPERATOR } from '../github-fixture.ts';
import { documentsPublished, MEMBER_ID, memberHeadersFor, type ParityTarget } from '../harness.ts';
import { revisionHeaders } from '../settings-revision.ts';
import type { Case } from './cases.ts';
import type { Answer } from './compare.ts';
import { reportRepository, standing, type PersonaName } from './personas.ts';
import type { Ask, Asked } from './values.ts';
import { cardsOf, curationAnswer, inProject, mapOf, offer, settledSignIn, STATE_KEY, TITLES_ON_RUNNERS, type Runner } from './worlds.ts';

/** What a request needed and was given: the records it names. Each is a name, so a request can be made again with names no Project ever held. */
export type Needed = Record<string, string>;

/** One write: the one request it is, whoever sends it and whichever Project it names. */
export interface Write {
  /** Makes, through routes, what the request acts on in the Project it names. */
  needs?: (asked: Asked) => Promise<Needed>;
  ask: (asked: Asked, needed: Needed) => Ask | Promise<Ask>;
  /** Leaves the Deployment as the walk goes on needing it. */
  undo?: (asked: Asked, needed: Needed, answer: Answer) => Promise<unknown>;
  /** Persons the case admits and this request refuses for what they are, with the code each is told. */
  refuses?: Partial<Record<PersonaName, string>>;
  /** Answers what to do and stores nothing when it succeeds. */
  storesNothing?: true;
  /** Counts what it refuses against its sender, so its own write is the one request it is sent in its own Project. */
  counted?: true;
  /** A gap the design hands to commit 8: a confined persona is admitted today, and gaps.ts holds the answer. */
  owed?: true;
  /** What everyone is told on a Deployment that was set up without what the case works. */
  absent?: RegExp;
}

const post = async (asked: Asked, path: string, body: unknown = {}) => {
  const answer = await owner(asked.target, path, { method: 'POST', body: JSON.stringify(body) });
  expect({ path, status: answer.status, body: answer.status < 300 ? null : answer.body }).toEqual({ path, status: answer.status < 300 ? answer.status : 200, body: null });
  return answer.body;
};
let sent = 0;
/** The Project as the owner's machine names it. */
const in_ = ({ target, project, at }: Asked): ParityTarget => ({ ...inProject(target, project), memberHeaders: (extra = {}) => memberHeadersFor(at.tokens[(sent += 1) % at.tokens.length]!, project, extra) });
/** The Project as the sender's own machine names it. */
const by = (asked: Asked): ParityTarget => ({ ...inProject(asked.target, asked.project), memberHeaders: (extra = {}) => ({ ...asked.persona.bearer!(asked.project, ANY), ...extra }) });
const ANY = { projects: 'one' } as Case;
const project = (asked: Asked): string => `/api/projects/${asked.project}`;
const revised = (asked: Asked, path: string, body: unknown): Promise<Ask> => revisionHeaders(asked.target, path, body).then(headers => ({ headers, body }));
/** A note saved in the Project, for a request that retires, replaces or erases one. */
const note = async (asked: Asked): Promise<string> => String((await mcp(asked.persona.name === 'run' ? in_(asked) : by(asked), 'myco_spores', { op: 'save', type: 'gotcha', content: `A note ${crypto.randomUUID()} to act on`, agent_line: 'When a note is acted on, read it again.' })).id);
/** A session with one prompt, for a request that ends, titles or deletes one. */
async function session(asked: Asked, target = in_(asked), promptId: string = crypto.randomUUID()): Promise<string> {
  const sessionId = crypto.randomUUID(), at = Date.now() - 7_200_000;
  await event(target, sessionId, 'session.start', { agent: 'claude-code', startedAt: at }, at);
  await event(target, sessionId, 'prompt', { promptId, text: 'Act on this session', origin: 'user' }, at + 1);
  await documentsPublished(target, sessionId);
  return sessionId;
}
/** A session the sender's own machine began, for a request that adds to one. */
const begun = async (asked: Asked): Promise<Needed> => { const promptId = crypto.randomUUID(); return { promptId, sessionId: await session(asked, by(asked), promptId) }; };
/** The same for a person's machine; an access key and a run have no session of their own to name. */
const cited = async (asked: Asked): Promise<Needed> => presentsMachine(asked) ? begun(asked) : {};
const presentsMachine = ({ persona }: Asked): boolean => persona.kinds.includes('member');
/** The session a run was assigned, which is the only one it may write from. */
const assigned = ({ persona, held }: Asked) => persona.name === 'run' ? { session_id: held.work!.learnedSession } : {};
const ended = async ({ target, at }: Asked, run: { projectId: string; runId: string; attemptId: string }) =>
  expect((await client(target, '/worker/end', { projectId: run.projectId, runId: run.runId, attemptId: run.attemptId, status: 'failed', error: 'the walk is done with it' }, at.worker.token)).body).toMatchObject({ ended: true });
/** The run `id`, taken by the walk's free runner, which puts aside whatever else the writes before it left in the queue. */
async function taken(asked: Asked, id: string) {
  for (let pass = 0; pass < 12; pass += 1) {
    const { run, reason } = await offer(asked.target, asked.at.worker);
    if (run === undefined) throw new Error(`no run was handed over: ${reason}`);
    if (run.id === id) return run;
    await ended(asked, { projectId: run.projectId, runId: run.id, attemptId: run.attemptId });
  }
  throw new Error(`run ${id} never came up`);
}
/** A run of the Project that the walk's free runner holds. */
async function driven(asked: Asked): Promise<Needed> {
  const run = await taken(asked, await askTitle(in_(asked), await session(asked)));
  return { projectId: asked.project, runId: run.id, attemptId: run.attemptId };
}
const stopped = (asked: Asked, run: Needed) => ended(asked, { projectId: run.projectId!, runId: run.runId!, attemptId: run.attemptId! });
const bearer = (asked: Asked, token: string) => ({ ...asked.target.memberHeaders(), authorization: `Bearer ${token}` });
const spared = async ({ persona }: Asked): Promise<Needed> => ({ ...await persona.spare!() });

/** A sign-in a machine began, which a browser is asked about. */
async function beginning({ target }: Asked): Promise<Needed> {
  const machineId = `machine_${crypto.randomUUID()}`, { status, body } = await client(target, '/auth/device/start', { machineId, machineName: 'walk', os: 'linux' });
  expect(status).toBe(200);
  await settledSignIn(target, machineId);
  return { user_code: body.user_code, device_code: body.device_code };
}
/** A runner that asked to join, and the code an administrator approves it by. */
async function applying({ target }: Asked, replacing?: Needed): Promise<Needed> {
  const machineId = `walk-applicant-${crypto.randomUUID().slice(0, 8)}`, { status, body } = await client(target, '/auth/runner/start', { name: replacing?.name ?? machineId, machineId, machineName: machineId, os: 'linux', candidate: runnerBearer(), ...(replacing === undefined ? {} : { replace: true, runnerId: replacing.runnerId }) });
  expect(status).toBe(200);
  await settledSignIn(target, machineId);
  return { user_code: body.user_code, device_code: body.device_code };
}
async function runner({ target }: Asked): Promise<Needed> {
  const name = `walk-spare-${crypto.randomUUID().slice(0, 8)}`, registered: Runner = await registerRunner(target, target.ownerHeaders(), name);
  await settledSignIn(target, name);
  return { ...registered, name };
}
const onRunner = (body: Record<string, unknown> = {}): Write => ({ needs: runner, ask: (_, { runnerId }) => ({ path: { runnerId }, body }) });
const coded = (needs: (asked: Asked) => Promise<Needed>): Write => ({ needs, ask: (_, { user_code }) => ({ body: { user_code } }) });
const telemetryKey = async (asked: Asked): Promise<Needed> => ({ keyId: String((await post(asked, '/api/telemetry/keys', { label: 'walk spare' })).id) });
const joined = async ({ target }: Asked): Promise<Needed> => ({ memberId: (await joinMember(target)).id });
let accounts = 830_000_000;
const linked = async ({ target }: Asked): Promise<Needed> => ({ memberId: (await person(target, String(accounts += 1))).id });
const grant = async (asked: Asked): Promise<Needed> => ({ grantId: String((await post(asked, `${project(asked)}/grants`, { label: 'walk spare' })).id) });
/** A restore the store interrupted, which waits to be continued or stopped. */
const restoring = async (asked: Asked): Promise<Needed> => {
  expect((await fetch(`${asked.target.url}/__parity/stop-race/arm`, { method: 'POST', body: JSON.stringify({ memberId: 'nobody', write: 'INTO machine_claims', fail: true }) })).status).toBe(200);
  const answer = await owner(asked.target, `/api/backups/${asked.at.backupId}/restore`, { method: 'POST', body: '{}' });
  expect(answer.status).toBe(202);
  return { restoreId: String(answer.body.job.id) };
};
/** A repository the sender's own machine reported. */
async function reported(asked: Asked): Promise<Needed> {
  const machine = await asked.persona.spare!(), rootKey = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  await reportRepository(asked.target, machine.token, rootKey);
  return { machineId: machine.machineId, rootKey, token: machine.token };
}
const revisionOf = async (asked: Asked, path: string): Promise<string | null> => (await owner(asked.target, `${project(asked)}/${path}`)).body[path === 'repository' ? 'repository' : 'releaseProvenance']?.revision ?? null;
const reconnect = (asked: Asked) => repository(in_(asked), asked.held.remote.replace('github.com/', ''));
const ownership = async ({ target }: Asked): Promise<string> => String((await owner(target, '/api/ownership')).body.revision);
/** Returns the Deployment to the owner the walk began with, whom only its present owner can name. */
async function returned(asked: Asked, { memberId, sub }: Needed): Promise<void> {
  const back = await browser(asked.target, '/api/ownership/transfer', await accountSession(asked.target, sub!), { member_id: asked.persona.own.memberId, expected_revision: await ownership(asked) });
  expect({ memberId, status: back.status }).toEqual({ memberId, status: 200 });
}
async function successor({ target }: Asked): Promise<Needed> {
  const sub = String(accounts += 1), joined = await person(target, sub);
  expect((await assignRole(target, joined.id, 'admin')).status).toBe(200);
  return { memberId: joined.id, sub };
}
const role: Pick<Write, 'needs' | 'ask'> = { needs: linked, ask: async ({ target }, { memberId }) => ({ path: { memberId }, body: { member_id: memberId, role: 'admin', expected_revision: (await memberView(target, memberId!))?.roleRevision ?? '0' } }) };
const placed: Write = { needs: linked, ask: (_, { memberId }) => ({ path: { memberId }, body: {} }) };
const SWITCH = ({ target }: Asked) => target.name === 'selfhosted' ? { provider: 'ollama', model: 'parity-words-next' } : { provider: 'workers-ai', model: '@cf/baai/bge-large-en-v1.5' };
const switching = async (asked: Asked): Promise<Needed> => {
  const path = '/api/embedding/switch', started = await owner(asked.target, path, { method: 'POST', body: JSON.stringify({ ...SWITCH(asked), confirm: true }) });
  expect({ status: started.status, body: started.body.switch?.state ?? started.body }).toEqual({ status: 200, body: 'building' });
  return { switchId: String(started.body.switch.id) };
};
const unswitch = async ({ target }: Asked) => { const held = (await owner(target, '/api/embedding/switch')).body.switch; if (held !== null) expect((await owner(target, `/api/embedding/switch/${held.id}`, { method: 'DELETE' })).status).toBe(200); };
const leaves = async ({ target }: Asked) => (await owner(target, '/api/settings')).body.leaves as Array<{ leaf: string; revision: string; value: unknown }>;
/** The people who run the Deployment and have signed in, for a request that only a Deployment nobody signed in to admits. */
const unlinked = async ({ target }: Asked): Promise<Needed> => {
  // No answer carries an account's number, and it has to be put back exactly.
  const held = await target.sql("SELECT id, github_id AS account FROM members WHERE role = 'admin' AND github_id IS NOT NULL");
  for (const { id } of held) await standing(target, { change: 'account', memberId: String(id), githubId: null });
  return Object.fromEntries(held.map(({ id, account }) => [String(id), String(account)]));
};
const relinked = async ({ target }: Asked, held: Needed) => { for (const [memberId, githubId] of Object.entries(held)) await standing(target, { change: 'account', memberId, githubId }); };
const embeddingRun = async (asked: Asked): Promise<Needed> => {
  const response = await fetch(`${asked.target.url}/__parity/dispatched`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projectId: asked.project, task: 'embedding-reconcile' }) });
  expect(response.status).toBe(200);
  return await response.json() as Needed;
};
const claimed = async (asked: Asked): Promise<Needed> => {
  const run = await embeddingRun(asked), response = await fetch(`${asked.target.url}/runs/claim`, { method: 'POST', headers: { ...bearer(asked, run.token!), 'content-type': 'application/json' }, body: JSON.stringify(claimOf(run)) });
  expect(await response.json() as unknown).toMatchObject({ claimed: true });
  return run;
};
const claimOf = ({ runId }: Needed) => ({ id: runId, agentId: 'myco-agent', task: 'embedding-reconcile', captureDriven: true, harness: 'myco', provider: 'ollama', model: null });
const hosted = (needs: Write['needs'], body: (run: Needed) => unknown): Write => ({ needs, ask: (asked, run) => ({ headers: bearer(asked, run.token!), body: body(run) }) });
const step = (attemptId: string) => ({ attemptId, page: 0, pages: 1, total: 1, overflow: 0, unrecognized: { total: 0, shapes: {} }, steps: [{ seq: 0, callId: null, kind: 'command', tool: 'Bash', target: 'ls', outcome: 'ok', exitCode: 0, startedAt: 1, endedAt: 2 }] });
const NO_RECOVERY = /this server cannot make automatic backups|recovery_configuration_unavailable/;
const reason = 'The walk is done with it.', LINE = 'When a walk writes, say what it wrote.';

/** Every write, by its route or operation. A case that is not here fails by that name. */
export const WRITES: Record<string, Write> = {
  'POST /v1/traces': { ask: ({ held, now }) => ({ body: telemetryBatch([telemetrySpan(9, { trace: crypto.getRandomValues(new Uint32Array(1))[0]!, at: now, conversation: held.sessions[0]! })]) }) },
  'POST /v1/logs': { ask: () => ({ body: {} }) },
  'POST /v1/metrics': { ask: () => ({ body: {} }) },
  'POST /api/telemetry/keys': { ask: () => ({ body: { label: 'walk again' } }) },
  'DELETE /api/telemetry/keys/{keyId}': { needs: async asked => { const key = await telemetryKey(asked); await post(asked, `/api/telemetry/keys/${key.keyId}/revoke`); return key; }, ask: (_, { keyId }) => ({ path: { keyId } }) },
  'POST /api/telemetry/keys/{keyId}/revoke': { needs: telemetryKey, ask: (_, { keyId }) => ({ path: { keyId } }) },
  'POST /api/telemetry/keys/{keyId}/rotate': { needs: telemetryKey, ask: (_, { keyId }) => ({ path: { keyId } }) },

  'POST /auth/device/start': { ask: () => ({ body: { machineId: `machine_${crypto.randomUUID()}`, machineName: 'walk', os: 'linux' } }) },
  'POST /auth/device/poll': { needs: async asked => { const code = await beginning(asked); await post(asked, '/api/device/approve', { user_code: code.user_code }); return code; }, ask: (_, { device_code }) => ({ body: { device_code } }) },
  'POST /api/device/preview': coded(beginning),
  'POST /api/device/approve': coded(beginning),
  'POST /api/device/deny': coded(beginning),
  'POST /api/device/approve-runner': coded(applying),
  'POST /auth/runner/start': { ask: () => { const name = `walk-${crypto.randomUUID().slice(0, 8)}`; return { body: { name, machineId: name, machineName: name, os: 'linux', candidate: runnerBearer() } }; } },
  'POST /auth/runner/poll': { needs: async asked => { const code = await applying(asked); await post(asked, '/api/device/approve-runner', { user_code: code.user_code }); return code; }, ask: (_, { device_code }) => ({ body: { device_code } }) },
  'POST /runners/contact': { needs: runner, ask: (asked, { token }) => ({ headers: bearer(asked, token!), body: {} }) },
  'POST /runners/rotate': { needs: runner, ask: (asked, { token }) => ({ headers: bearer(asked, token!), body: { candidate: runnerBearer() } }) },
  'POST /api/runners/sign-in': { ask: () => ({ body: { agent: 'claude-code', choice: 'stored-first' } }) },
  'POST /api/runners/{runnerId}/sign-in': onRunner({ agent: 'claude-code', choice: 'stored-first' }),
  'POST /api/runners/{runnerId}/update': { ...onRunner(), needs: async asked => {
    const held = await runner(asked), heard = await client(asked.target, '/runners/contact', { update: { observedOrder: 1, channel: 'alpha', currentVersion: '2.0.0-alpha.2', latestVersion: '2.0.0-alpha.3', lastCheckAt: asked.now } }, held.token);
    expect(heard.body).toMatchObject({ persisted: true });
    return held;
  } },
  'POST /api/runners/{runnerId}/rename': { needs: runner, ask: (_, { runnerId }) => ({ path: { runnerId }, body: { name: `walk-renamed-${crypto.randomUUID().slice(0, 8)}` } }) },
  'POST /api/runners/{runnerId}/recredential': { needs: async asked => { const held = await runner(asked); return { ...held, ...await applying(asked, held) }; }, ask: (_, { runnerId, user_code }) => ({ path: { runnerId }, body: { user_code } }) },
  'POST /api/runners/{runnerId}/pause': onRunner(),
  'POST /api/runners/{runnerId}/resume': { needs: async asked => { const held = await runner(asked); await post(asked, `/api/runners/${held.runnerId}/pause`); return held; }, ask: (_, { runnerId }) => ({ path: { runnerId }, body: {} }) },
  'POST /api/runners/{runnerId}/remove': onRunner(),

  'POST /api/projects/{projectId}/runs/{runId}/cancel': { needs: async asked => { const asking = await browser(asked.target, '/api/harness/dispatch', asked.persona.session!, { task: 'vault-seed', projectId: asked.project }); expect(asking.status).toBe(200); return { runId: String(asking.body.runId) }; }, ask: (_, { runId }) => ({ path: { runId }, body: {} }) },
  'POST /api/harness/dispatch': { ask: asked => ({ body: { task: 'vault-seed', projectId: asked.project } }), undo: (asked, _, answer) => cancelRun(in_(asked), String((answer.pages[0] as { runId: string }).runId)) },
  'POST /api/wake': { ask: () => ({ body: {} }) },
  'PATCH /api/storage-cleanup': { ask: () => ({ body: { paused: true } }), undo: ({ target }) => owner(target, '/api/storage-cleanup', { method: 'PATCH', body: JSON.stringify({ paused: false }) }) },
  'POST /api/maintenance/{check}/run': { ask: () => ({ path: { check: 'optimize' }, body: {} }) },
  'PUT /api/titling-backfill': { ask: asked => revised(asked, '/api/titling-backfill', { enabled: true }), undo: ({ target }) => putSetting(target, 'agent.tasks', { 'vault-seed': { harness: 'codex' } }) },
  'POST /api/transcripts/reread': { ask: ({ held, project }) => ({ body: { projectId: project, sessionId: held.transcriptSession } }) },

  'POST /events': { needs: begun, ask: ({ now }, { sessionId }) => ({ body: { eventId: crypto.randomUUID(), sessionId, kind: 'prompt', createdAt: now, channel: 'cli', producer: { adapter: 'claude-code', version: '1' }, payload: { promptId: crypto.randomUUID(), text: 'One more question', origin: 'user' } } }) },
  'POST /blobs/{sha256}': { ask: async () => { const bytes = new TextEncoder().encode(`a blob ${crypto.randomUUID()}`); return { path: { sha256: await sha256HexOf(bytes) }, bytes, headers: { 'content-type': 'text/plain', 'content-length': String(bytes.byteLength) } }; } },
  'POST /tokens/refresh': { needs: spared, ask: (asked, { token }) => ({ headers: bearer(asked, token!), body: {} }) },
  'POST /members/credential/revoke': { needs: spared, ask: (asked, { token }) => ({ headers: bearer(asked, token!), body: {} }) },
  'POST /import/plan': { storesNothing: true, ask: ({ held, now }) => ({ body: { windowDays: 3650, sessions: [held.importedSession, held.sessions[0]], candidates: [{ sessionId: held.sessions[0], transcriptId: `tx_${'e'.repeat(32)}`, agent: 'claude-code', sizeBytes: 10, modifiedAt: now, headHash: null }] } }) },
  'POST /runs/claim': hosted(embeddingRun, claimOf),
  'POST /runs/update': hosted(claimed, ({ runId }) => ({ runId, update: { tokens_used: 7 } })),
  'POST /runs/report': hosted(claimed, ({ runId }) => ({ runId, agentId: 'myco-agent', action: 'embedding', summary: 'Embedded a step', audit: RUN_AUDIT })),
  'POST /runs/embedding-step': hosted(claimed, ({ runId }) => ({ runId })),
  'POST /spores/save': { ask: () => ({ body: { id: crypto.randomUUID(), agentId: 'user', observationType: 'gotcha', content: 'Kept by a machine', agentLine: LINE } }) },
  'POST /spores/resolve': { needs: async asked => ({ sporeId: await note(asked) }), ask: (_, { sporeId }) => ({ body: { eventId: crypto.randomUUID(), agentId: 'user', sporeId, action: 'obsolete', status: 'obsolete', reason, createdAt: 1_000 } }) },
  'POST /context/discard': {
    needs: async asked => {
      const sessionId = crypto.randomUUID();
      return { sessionId, receiptId: String((await promptContext(by(asked), sessionId, crypto.randomUUID(), 'What does the queue wait for when delivery stalls?')).receiptId) };
    },
    ask: (_, { sessionId, receiptId }) => ({ body: { sessionId, receiptId } }),
  },
  'POST /worker/claim': {
    needs: async asked => ({ runId: await askTitle(in_(asked), await session(asked)) }), ask: () => ({ body: { harnesses: [offeredHarness('claude-code')], capabilities: [...WORKER_CAPABILITIES] } }),
    undo: async (asked, _, answer) => { const { run } = answer.pages[0] as { run: { id: string; attemptId: string; projectId: string } }; await stopped(asked, { projectId: run.projectId, runId: run.id, attemptId: run.attemptId }); },
  },
  'POST /worker/lease': { needs: driven, ask: (_, run) => ({ body: run }), undo: stopped },
  'POST /worker/end': { needs: driven, ask: (_, run) => ({ body: { ...run, status: 'failed', error: reason } }) },
  'POST /worker/steps': { needs: driven, ask: (_, run) => ({ body: { ...run, ...step(run.attemptId!) } }), undo: stopped },
  'POST /worker/repository': {
    needs: async asked => { const target = in_(asked), { url, branch } = (await owner(target, `${project(asked)}/repository`)).body.repository, run = await taken(asked, (await dispatch(target, 'canopy-map')).runId); return { projectId: asked.project, runId: run.id, attemptId: run.attemptId, url, branch }; },
    ask: (_, run) => ({ body: { ...run, commit: 'd'.repeat(40) } }), undo: stopped,
  },
  'POST /worker/models': { ask: ({ now }) => ({ body: { catalog: { observedOrder: 1, harness: 'opencode', source: { kind: 'command', command: 'opencode models' }, signIn: 'worker-login', fetchedAt: now, models: [{ id: 'openai/gpt-6', label: 'GPT-6', provider: 'openai' }] } } }) },
  'POST /mcp': { ask: () => ({ body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }) },

  'POST /members/join': { needs: async asked => ({ key: String((await post(asked, '/api/enrollment', { role: 'member' })).key) }), ask: (_, { key }) => ({ body: { key, machineId: `machine_${crypto.randomUUID()}` } }) },
  'POST /members/link-github': { needs: unlinked, ask: () => ({ body: {} }), undo: relinked, refuses: { member: 'link_requires_admin', 'bound credential': 'non_rotating' } },
  'POST /members/projects': { ask: () => ({ body: { name: `made-${crypto.randomUUID()}` } }), refuses: { 'bound credential': 'not_admin' } },
  'POST /members/projects/resolve': { owed: true, ask: () => ({ body: { rootKey: crypto.randomUUID().replaceAll('-', '').slice(0, 16), label: `met-${crypto.randomUUID()}`, remote: `https://github.com/parity/${crypto.randomUUID()}.git` } }) },
  'POST /members/uncaptured': { ask: () => ({ body: { rootKey: crypto.randomUUID().replaceAll('-', '').slice(0, 16), label: 'scratch', reason: 'no_remote' } }) },
  'POST /members/uncaptured/state': { needs: reported, ask: (asked, { token, rootKey }) => ({ headers: bearer(asked, token!), body: { rootKey, state: 'withdrawn' } }) },
  'POST /members/harnesses/report': { ask: ({ now }) => ({ body: { harnesses: [{ id: 'cursor', provisioned: true, state: 'ready', ranAt: now }] } }) },
  'POST /members/raw-claims': { ask: async ({ target }) => ({ body: { revision: String((await owner(target, '/api/raw-claims')).body.revision) } }) },
  'POST /members/ownership': { ask: async asked => ({ body: { ownerMemberId: MEMBER_ID, revision: await ownership(asked) } }) },
  'POST /members/ownership/transfer': { needs: successor, ask: async (asked, { memberId }) => ({ body: { member_id: memberId, expected_revision: await ownership(asked) } }), undo: returned },
  'POST /members/roles': role,
  'PUT /members/projects/{projectId}/members/{memberId}': placed,
  'PUT /api/projects/{projectId}/members/{memberId}': placed,
  'POST /api/placement/dismiss': { needs: async ({ target }) => { await standing(target, { change: 'place' }); return {}; }, ask: async ({ target }) => ({ body: { generation: (await owner(target, '/api/placement')).body.generation } }) },
  'POST /api/ownership/transfer': { needs: successor, ask: async (asked, { memberId }) => ({ body: { member_id: memberId, expected_revision: await ownership(asked) } }), undo: returned },
  'POST /api/members/{memberId}/role': role,
  'POST /api/raw-claims': { ask: async ({ target }) => ({ body: { revision: String((await owner(target, '/api/raw-claims')).body.revision) } }) },
  'POST /api/ownership': { ask: async asked => ({ body: { ownerMemberId: MEMBER_ID, revision: await ownership(asked) } }) },
  'POST /auth/link': {
    needs: async asked => ({ key: String((await post(asked, `/api/members/${(await joinMember(asked.target)).id}/link-github`)).key), sub: String(accounts += 1) }),
    ask: async ({ target }, { key, sub }) => ({ headers: await accountSession(target, sub!), body: { key, confirm: true } }),
  },

  'POST /api/projects': { ask: () => ({ body: { projectId: `p-${crypto.randomUUID()}`, name: `made-${crypto.randomUUID()}` } }) },
  'POST /api/projects/{projectId}/archive': { ask: () => ({ body: {} }), undo: asked => post(asked, `${project(asked)}/unarchive`) },
  'POST /api/projects/{projectId}/unarchive': { needs: async asked => { await post(asked, `${project(asked)}/archive`); return {}; }, ask: () => ({ body: {} }) },
  'PATCH /api/projects/{projectId}': { ask: () => ({ body: { name: `renamed-${crypto.randomUUID()}` } }) },
  'POST /api/projects/{projectId}/sessions/{sessionId}/plans/{planKey}/status': { ask: ({ held, persona }) => ({ path: { planKey: held.plans[1]!, sessionId: held.sessions[1]! }, body: { status: persona.name === 'owner' ? 'completed' : persona.name === 'administrator' ? 'in_progress' : persona.name === 'member' ? 'abandoned' : 'active' } }) },
  'POST /api/projects/{projectId}/sessions/{sessionId}/title': { needs: async asked => ({ sessionId: await session(asked) }), ask: (_, { sessionId }) => ({ path: { sessionId }, body: {} }), undo: (asked, _, answer) => cancelRun(in_(asked), String((answer.pages[0] as { runId: string }).runId)) },
  'POST /api/projects/{projectId}/sessions/{sessionId}/tombstone': { needs: async asked => ({ sessionId: await session(asked) }), ask: (_, { sessionId }) => ({ path: { sessionId }, body: {} }) },
  'POST /api/projects/{projectId}/sessions/{sessionId}/end': { needs: async asked => ({ sessionId: await session(asked) }), ask: (_, { sessionId }) => ({ path: { sessionId }, body: {} }) },
  'POST /api/members/{memberId}/revoke': { needs: joined, ask: (_, { memberId }) => ({ path: { memberId }, body: {} }) },
  'POST /api/members/{memberId}/link-github': { needs: joined, ask: (_, { memberId }) => ({ path: { memberId }, body: {} }) },
  'POST /api/enrollment': { ask: () => ({ body: { role: 'member' } }) },
  'POST /api/enrollment/{id}/revoke': { needs: async asked => ({ id: String((await post(asked, '/api/enrollment', { role: 'member' })).id) }), ask: (_, { id }) => ({ path: { id }, body: {} }) },
  'POST /api/credentials/{id}/revoke': { needs: spared, ask: (_, { tokenId }) => ({ path: { id: tokenId }, body: {} }) },
  'POST /api/projects/{projectId}/grants': { ask: () => ({ body: { label: 'walk again' } }) },
  'POST /api/projects/{projectId}/grants/{grantId}/rotate': { needs: grant, ask: (_, { grantId }) => ({ path: { grantId }, body: {} }) },
  'POST /api/projects/{projectId}/grants/{grantId}/revoke': { needs: grant, ask: (_, { grantId }) => ({ path: { grantId }, body: {} }) },
  'PUT /api/agents/{agentId}': { ask: () => ({ body: { name: 'Walk agent' } }) },
  'POST /api/projects/{projectId}/curation/{unitId}/undo': {
    needs: async asked => {
      const [from, into] = [await note(asked), await note(asked)];
      expect(await mcp(in_(asked), 'myco_spores', { op: 'consolidate', id: from, new_spore_id: into, reason })).toMatchObject({ status: 'consolidated' });
      return { unitId: String((await owner(asked.target, `${project(asked)}/spores/${from}/curation`)).body.curation.unit.id) };
    },
    ask: (_, { unitId }) => ({ path: { unitId }, body: {} }),
  },
  'POST /api/projects/{projectId}/spores/{sporeId}/retire': { needs: async asked => ({ sporeId: await note(asked) }), ask: (_, { sporeId }) => ({ path: { sporeId }, body: { revision: 0, reason } }) },
  'POST /api/projects/{projectId}/spores/{sporeId}/restore': { needs: async asked => { const sporeId = await note(asked); await post(asked, `${project(asked)}/spores/${sporeId}/retire`, { revision: 0, reason }); return { sporeId }; }, ask: (_, { sporeId }) => ({ path: { sporeId }, body: { revision: 1 } }) },
  'POST /api/projects/{projectId}/spores/{sporeId}/erase': { needs: async asked => ({ sporeId: await note(asked) }), ask: (_, { sporeId }) => ({ path: { sporeId }, body: { revision: 0 } }) },

  'POST /api/recovery/exports': { absent: NO_RECOVERY, ask: () => ({ body: {} }) },
  'POST /api/recovery/exports/forget-unsettled': { absent: NO_RECOVERY, ask: () => ({ body: {} }) },
  'POST /api/backups': { ask: () => ({ body: {} }) },
  'POST /api/backups/{backupId}/restore-preview': { ask: () => ({ body: {} }) },
  // A backup that carries people is the owner's alone to restore, which only the backup itself tells.
  'POST /api/backups/{backupId}/restore': { ask: () => ({ body: {} }), refuses: { administrator: 'not_owner' } },
  'POST /api/backups/{backupId}/pin': { ask: () => ({ body: { pinned: true } }) },
  'POST /api/backups/{backupId}/verify': { ask: () => ({ body: {} }) },
  'POST /api/backups/restores/{restoreId}/stop': { needs: restoring, ask: (_, { restoreId }) => ({ path: { restoreId }, body: {} }) },
  'POST /api/backups/restores/{restoreId}/continue': { needs: restoring, ask: (_, { restoreId }) => ({ path: { restoreId }, body: {} }) },
  'POST /api/backups/restore-upload': {
    needs: async ({ target, at }) => {
      const response = await fetch(`${target.url}/api/backups/${at.backupId}/artifact`, { headers: { ...target.ownerHeaders(), origin: target.url } });
      expect(response.status).toBe(200);
      return { artifact: `${JSON.stringify({ ...JSON.parse((await response.text()).split('\n')[0]!) as object, producer: 'parity', counts: {} })}\n` };
    },
    ask: (_, { artifact }) => ({ body: { artifact } }),
  },
  'POST /api/github-app/connect': { ask: () => ({ body: {} }) },
  'POST /api/github-app/accounts': { ask: () => ({ body: { installationId: PARITY_OPERATOR.installationId } }) },
  'DELETE /api/github-app/accounts/{accountId}': { ask: () => ({}), undo: asked => post(asked, '/api/github-app/accounts', { installationId: PARITY_OPERATOR.installationId }) },

  'PUT /api/settings/{leaf}': { ask: async asked => ({ path: { leaf: CURATION_DAILY_LIMIT_LEAF }, ...await revised(asked, `/api/settings/${CURATION_DAILY_LIMIT_LEAF}`, { value: 20, project_id: asked.project }) }) },
  'POST /api/settings/agent.tasks/repair': { ask: asked => revised(asked, '/api/settings/agent.tasks/repair', {}) },
  'PATCH /api/settings/agent.tasks': { ask: asked => revised(asked, '/api/settings/agent.tasks', { task: 'title-summary', tier: 'high' }) },
  'PUT /api/embedding': { ask: async asked => {
    const held = await leaves(asked), valueOf = (name: string) => held.find(({ leaf }) => leaf === `embedding.${name}`)?.value ?? undefined;
    return revised(asked, '/api/embedding', { provider: valueOf('provider'), model: valueOf('model'), endpoint: valueOf('base_url') });
  } },
  'PUT /api/quick-jobs/answerer': { ask: async asked => {
    const held = await leaves(asked);
    return { body: { provider: null }, headers: { 'if-match': JSON.stringify(Object.fromEntries(['single_turn.provider', 'single_turn.base_url', 'single_turn.model'].map(name => [name, Number(held.find(row => row.leaf === name)?.revision ?? 0)]))) } };
  }, undo: ({ target }) => putSetting(target, ...TITLES_ON_RUNNERS) },
  'POST /api/embedding/switch': { ask: asked => ({ body: { ...SWITCH(asked), confirm: true } }), undo: unswitch },
  'POST /api/embedding/switch/estimate': { ask: asked => ({ body: SWITCH(asked) }) },
  'DELETE /api/embedding/switch/{switchId}': { needs: switching, ask: (_, { switchId }) => ({ path: { switchId } }) },
  'POST /api/embedding/switch/{switchId}/resume': { needs: async asked => { const held = await switching(asked); await standing(asked.target, { change: 'pauseSwitch', switchId: held.switchId! }); return held; }, ask: (_, { switchId }) => ({ path: { switchId }, body: {} }), undo: unswitch },
  'DELETE /api/settings/{leaf}': { needs: async ({ target }) => { expect((await putSetting(target, 'agent.limits.task_runs_per_hour', 500)).status).toBe(200); return {}; }, ask: async asked => ({ path: { leaf: 'agent.limits.task_runs_per_hour' }, headers: await revisionHeaders(asked.target, '/api/settings/agent.limits.task_runs_per_hour') }), undo: ({ target }) => resetSetting(target, 'agent.limits.task_runs_per_hour') },
  'PUT /api/secrets/{name}': { ask: () => ({ body: { value: 'fixture-value' } }) },
  'DELETE /api/secrets/{name}': { needs: async ({ target }) => { expect((await owner(target, '/api/secrets/openai', { method: 'PUT', body: JSON.stringify({ value: 'fixture-value' }) })).status).toBe(200); return {}; }, ask: () => ({}) },

  'POST /api/projects/{projectId}/repository/remote': { needs: async asked => { expect((await owner(asked.target, `${project(asked)}/repository`, { method: 'DELETE', body: JSON.stringify({ revision: await revisionOf(asked, 'repository') }) })).status).toBe(200); return {}; }, ask: () => ({ body: {} }), undo: reconnect },
  'PUT /api/projects/{projectId}/repository': { needs: async asked => ({ ...(await owner(asked.target, `${project(asked)}/repository`)).body.repository }), ask: (_, { repositoryId, branch, revision }) => ({ body: { installationId: PARITY_OPERATOR.installationId, repositoryId: Number(repositoryId), branch, revision } }) },
  'DELETE /api/projects/{projectId}/repository': { needs: async asked => ({ revision: String(await revisionOf(asked, 'repository')) }), ask: (_, { revision }) => ({ body: { revision } }), undo: reconnect },
  'PUT /api/projects/{projectId}/release-provenance': { ask: async asked => ({ body: { revision: await revisionOf(asked, 'release-provenance'), enabled: true, productionRefs: ['refs/tags/a/v*'], integrationRefs: ['origin/main'], packageMap: [], includeUnknown: true, maxLookups: 20 } }) },
  'POST /api/projects/{projectId}/release-provenance/check': { ask: () => ({ body: {} }) },
  'PUT /api/projects/{projectId}/capabilities/{capability}': { ask: asked => revised(asked, `${project(asked)}/capabilities/canopy`, { enabled: true }) },

  'POST /api/machines/{machineId}/stop': { needs: spared, ask: (_, { machineId }) => ({ path: { machineId }, body: {} }) },
  'PATCH /api/machines/{machineId}': { ask: () => ({ body: { label: 'walk renamed' } }) },
  'PUT /api/machines/{machineId}/settings/{leaf}': { ask: () => ({ path: { leaf: 'capture.plan_dirs' }, body: { value: ['~/walk'] } }) },
  'POST /api/uncaptured/{machineId}/{rootKey}/connect': { needs: reported, ask: (asked, { machineId, rootKey }) => ({ path: { machineId, rootKey }, body: { projectId: asked.project } }) },
  'POST /api/uncaptured/{machineId}/{rootKey}/dismiss': { needs: reported, ask: (_, { machineId, rootKey }) => ({ path: { machineId, rootKey }, body: {} }) },
  'POST /api/uncaptured/{machineId}/{rootKey}/restore': { needs: reported, ask: (_, { machineId, rootKey }) => ({ path: { machineId, rootKey }, body: {} }) },
  'POST /auth/logout': { ask: () => ({ body: {} }) },

  'myco_plans save': { needs: begun, ask: (_, { sessionId, promptId }) => ({ args: { session_id: sessionId, prompt_id: promptId, tags: ['walk'], plan_key: `walk-${crypto.randomUUID()}`, title: 'A walked plan', content: '# Walk\n\n- [ ] write', status: 'active' } }) },
  'myco_spores save': { needs: cited, ask: (asked, { sessionId, promptId }) => ({ args: { ...(sessionId === undefined ? {} : { session_id: sessionId, prompt_id: promptId }), ...assigned(asked), tags: ['walk'], type: 'gotcha', content: `Saved by a walk ${crypto.randomUUID()}`, agent_line: LINE } }) },
  'myco_spores supersede': { needs: async asked => ({ old: await note(asked), next: await note(asked) }), ask: (asked, { old, next }) => ({ args: { ...assigned(asked), old_spore_id: old, new_spore_id: next, expect_revision: 0, reason } }) },
  'myco_spores consolidate': { needs: async asked => ({ one: await note(asked), two: await note(asked) }), ask: (asked, { one, two }) => ({ args: { ...assigned(asked), source_spore_ids: [{ id: one, revision: 0 }, { id: two, revision: 0 }], consolidated_content: 'Two notes as one.', agent_line: LINE, observation_type: 'gotcha', reason } }) },
  'myco_spores obsolete': { needs: async asked => ({ id: await note(asked) }), ask: (asked, { id }) => ({ args: { ...assigned(asked), id, expect_revision: 0, expect_status: 'active', provenance_kind: 'commit', provenance_ref: 'abcdef1', reason } }) },
  'myco_spores erase': { needs: async asked => ({ id: await note(asked) }), ask: (_, { id }) => ({ args: { id, expect_revision: 0 } }) },
  'myco_outcomes report': { needs: begun, ask: (_, { sessionId }) => ({ args: { session_id: sessionId, kind: 'tag', artifact_id: `v-${crypto.randomUUID()}`, url: 'https://example.test/tag' } }) },
  'myco_run state_set': { needs: async asked => ({ version: String((await runTool<{ version: string }>(in_(asked), asked.held.work!.runs['extract-curate'], 'myco_run', { op: 'state_get', key: STATE_KEY })).version) }), ask: (_, { version }) => ({ args: { key: STATE_KEY, value: 'walked', version } }) },
  'myco_run_sessions title': { needs: async asked => { await runTool(in_(asked), asked.held.work!.runs['title-summary'], 'myco_run_sessions', { op: 'material' }); return {}; }, ask: () => ({ args: { title: 'A walked title', summary: 'A walked summary.' } }) },
  'myco_run_map write': { ask: () => ({ args: { artifact: mapOf('walked') } }) },
  'myco_run_curation answer': { counted: true, ask: ({ held }) => ({ args: curationAnswer(held.work!.group) }) },
  'myco_run_plans resolve': { ask: ({ held }) => ({ args: { plan_id: held.work!.stalePlan, decision: 'open', evidence: ['progress'], superseded_by: held.plans[1], note: reason } }) },
  'myco_run_cards write': { needs: async asked => ({ revision: (await runTool<{ revision: string }>(in_(asked), asked.held.work!.runs['turn-cards'], 'myco_run_cards', { op: 'material' })).revision }), ask: ({ held }, { revision }) => ({ args: { revision, cards: cardsOf(held.work!.cardTurn, 'walked') } }) },
  'myco_run_learning complete': { ask: () => ({ args: { handoff: 'Nothing is left to learn.' } }) },
  'myco_run report': { ask: () => ({ args: { action: 'extract', summary: 'Extracted the cards.', details: JSON.stringify({ cards: 1 }), audit: RUN_AUDIT } }) },
};

/** A run's own tools first, since they act on what the Project was when the run was given it; its report and a browser's sign-out end what comes before them. */
export const inOrder = (cases: readonly Case[]): Case[] => {
  const place = ({ name, tool }: Case): number => name === 'POST /auth/logout' ? 4 : name === 'myco_run report' ? 2 : tool === undefined ? 3 : tool.surface === 'run' ? 1 : 0;
  return [...cases].sort((left, right) => place(left) - place(right));
};
