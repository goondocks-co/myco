import { expect } from 'bun:test';
import { uuidv5 } from '@myco-server-worker/hash.js';
import { A as END_COMMIT, B as START_COMMIT } from '../../myco-server/helpers/github-fake.ts';
import { client, deviceMachine, registerRunner, selectOwner } from '../clients/identity.ts';
import { allowWorkerClaims, event, mcp, owner, putCapability, putSetting, runTool, untilPublished, type ClaimedRun, type RouteTarget } from '../clients/requests.ts';
import { LEGACY_IMPORT_ADAPTER } from '@goondocks/myco-shared/member-protocol';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { offeredHarness } from '../../myco-server/helpers/offered-harness.ts';
import { MAP_ACTION } from '@goondocks/myco-shared/canopy';
import { blob, context, transcript } from '../clients/capture.ts';
import { curationMembers, offerCurationGroup } from '../clients/curation.ts';
import { asMember, askTitle, dispatch, report, repository } from '../clients/runs.ts';
import { wordVectorProvider } from '../embedding/word-vectors.ts';
import { PARITY_OPERATOR } from '../github-fixture.ts';
import { revisionHeaders } from '../settings-revision.ts';
import { ageRows, documentsPublished, lit, type ParityTarget } from '../harness.ts';
import { telemetryBatch, telemetrySpan } from '../../myco-server/helpers/telemetry.ts';

const DAY = 86_400_000;
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=='), char => char.charCodeAt(0));

/** What one Project holds, by the ids the Deployment answered. A route or tool argument takes its value from here by name. */
export interface Held {
  projectId: string;
  /** A word its sessions, spores and plans carry, for search. */
  word: string;
  sessions: string[]; prompts: string[]; responses: string[]; toolCalls: string[]; plans: string[]; spores: string[];
  attachmentId: string; blobKey: string;
  /** A release its first session reported. */
  outcome: string;
  /** Where the first prompt's text stands in its session's document. */
  promptAt: Record<string, string>;
  transcriptSession: string; deletedSession: string;
  /** A session brought in from an earlier version, and the event that carried its prompt. */
  importedSession: string; eventId: string;
  /** A finished run, a failed one, one a runner holds, and one waiting. */
  runs: { finished: string; failed: string; held: string; queued: string };
  live: ClaimedRun;
  /** The remote its repository is known by. */
  remote: string;
  /** A live run of each task whose tools the walk calls, in a Project that was given them. */
  work?: Work;
  grant: { id: string; key: string };
  /** The decision that merged one spore into another, and the spore it kept. */
  unit: { id: string; sporeId: string };
  /** A previewed curation run, in a Project that was given enough notes to curate. */
  curationRun: string;
}

/** One live run of each task, each on a runner of its own, and what it was assigned. */
export interface Work { runs: Record<Task, ClaimedRun>; learnedSession: string; learnedTurn: string; cardTurn: string; stalePlan: string; group: string[] }
interface CardMaterial { revision: string; turns: Array<{ turn_key: string }> }
export const TASKS = ['title-summary', 'extract-curate', 'turn-cards', 'canopy-map', 'curate-plans', 'curate-spores'] as const;
export type Task = typeof TASKS[number];

export interface Runner { runnerId: string; token: string }

/** What the Deployment itself holds, shared by every Project. */
export interface Deployment {
  machineId: string; machineToken: string; machineTokenId: string;
  /** Every credential of that machine, for requests beyond what one may send in a minute. */
  tokens: string[];
  rootKey: string; runnerId: string;
  /** The runner that ends what it takes, and those that each keep one run: a runner holds one at a time. */
  worker: Runner; holders: Runner[];
  /** The runs those keep, whose leases the walk renews while it reads. */
  kept: Array<{ runner: Runner; projectId: string; run: ClaimedRun }>;
  telemetryKeyId: string; telemetryKey: string; installationId: string; accountId: string; backupId: string; restoreId: string; rereadJobId: string; switchId: string;
}

/** An address for quick jobs with no model to ask there leaves titles to a runner, on a server that has models of its own as on one that has none. */
export const TITLES_ON_RUNNERS = ['single_turn.base_url', 'https://models.example.test/v1'] as const;
/** A task given to an agent no runner of the walk has, so a run of it waits for as long as the walk reads. */
const WAITS = 'vault-seed', WAITING = { [WAITS]: { harness: 'codex' } };

/** The Project `projectId` as the parity member's own client names it. */
export const inProject = (target: ParityTarget, projectId: string): ParityTarget => ({ ...target, projectId,
  memberHeaders: (extra = {}) => target.memberHeaders({ 'x-myco-project': projectId, ...extra }) });

/** The same names, each changed to one of its shape that nothing ever had. */
export function strangely<T>(named: T): T {
  // A word keeps its shape too: a search reads a query of one word and a query of five differently.
  const strange = (id: string): string => /^[a-z]+[0-9a-f]{8}(old)?$/.test(id) ? id.replace(/[0-9a-f]{8}(old)?$/, `${crypto.randomUUID().slice(0, 8)}$1`) : /^[0-9a-f]{12,64}$/.test(id) ? crypto.randomUUID().replaceAll('-', '').repeat(2).slice(0, id.length)
    : /^[0-9a-f]{8}-/.test(id) ? crypto.randomUUID() : `never-${crypto.randomUUID()}`;
  const change = (value: unknown): unknown => value === undefined ? undefined : typeof value === 'string' ? strange(value) : Array.isArray(value) ? value.map(change)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, change(inner)])) : value;
  return change(named) as T;
}
/** What a Project that never was would hold. */
export const neverHeld = (like: Held): Held => ({ ...strangely(like), live: { ...like.live, id: `never-${crypto.randomUUID()}` } });

/** One address may start ten sign-ins a minute, so a machine's settled ones are aged past that minute. */
export const settledSignIn = (target: ParityTarget, machineId: string) => ageRows(target, { table: 'device_requests', column: 'created_at', byMs: 61_000, match: { machine_id: machineId } });

/** Lets go of every sign-in nobody answered, and of the minute the settled ones were begun in. */
export async function settleSignIns(target: ParityTarget): Promise<void> {
  // No client sees the address a sign-in was begun from, which is what the server counts sign-ins by.
  for (const { source } of await target.sql('SELECT DISTINCT source_ip AS source FROM device_requests'))
    for (const column of ['created_at', 'expires_at']) await ageRows(target, { table: 'device_requests', column, byMs: 3_600_000, match: { source_ip: String(source) } });
}

/** The settings, machines and senders every world shares. They are in place before the first world is recorded. */
export async function deploymentOf(target: ParityTarget, holders = 3): Promise<Deployment> {
  await selectOwner(target);
  await allowWorkerClaims(target);
  for (const [leaf, value] of [['agent.budget.daily_usd', 1000], ['agent.limits.concurrent_runs', 24], ['agent.limits.task_concurrent_runs', 24], ['agent.scheduled_tasks_enabled', false], ['agent.tasks', WAITING], TITLES_ON_RUNNERS] as const)
    expect({ leaf, status: (await putSetting(target, leaf, value)).status }).toEqual({ leaf, status: 200 });
  const register = async () => {
    const name = `walk-runner-${crypto.randomUUID().slice(0, 8)}`, registered = await registerRunner(target, target.ownerHeaders(), name);
    await settledSignIn(target, name);
    return registered;
  };
  const working = await register(), waiting: Runner[] = [];
  for (let index = 0; index < holders; index += 1) waiting.push(await register());
  const machine = await deviceMachine(target, target.ownerHeaders());
  const rootKey = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const mine = { ...target.memberHeaders({ 'content-type': 'application/json' }), authorization: `Bearer ${machine.token}` };
  for (const [path, body] of [['/members/uncaptured', { rootKey, label: 'scratch', reason: 'outside_folders' }],
    ['/members/harnesses/report', { harnesses: [{ id: 'codex', provisioned: true, state: 'ready', ranAt: Date.now() }] }]] as const)
    expect((await fetch(`${target.url}${path}`, { method: 'POST', headers: mine, body: JSON.stringify(body) })).status).toBe(200);
  const issued = await owner(target, '/api/telemetry/keys', { method: 'POST', body: JSON.stringify({ label: 'walk sender' }) });
  expect(issued.status).toBe(201);
  expect((await owner(target, '/api/github-app/accounts', { method: 'POST', body: JSON.stringify({ installationId: PARITY_OPERATOR.installationId }) })).status).toBe(200);
  return { machineId: machine.machineId, machineToken: machine.token, machineTokenId: machine.tokenId, tokens: [machine.token], rootKey, runnerId: working.runnerId, worker: working, holders: waiting, kept: [], telemetryKeyId: issued.body.id, telemetryKey: issued.body.key,
    installationId: String(PARITY_OPERATOR.installationId), accountId: String(PARITY_OPERATOR.account.id), switchId: 'sw_never', ...await operated(target) };
}

/** A backup, a restore of it and a transcript reread, as an administrator's pages list them. */
async function operated(target: ParityTarget): Promise<Pick<Deployment, 'backupId' | 'restoreId' | 'rereadJobId'>> {
  const ask = async (path: string, body: unknown = {}) => owner(target, path, { method: 'POST', body: JSON.stringify(body) });
  const created = await ask('/api/backups');
  expect(created.status).toBe(200);
  const backupId = String(created.body.backup.id);
  let restore = await ask(`/api/backups/${backupId}/restore`);
  const restoreId = String(restore.body.job.id);
  for (let pass = 0; pass < 40 && restore.status === 202; pass += 1) restore = await ask(`/api/backups/restores/${restoreId}/continue`);
  const reread = await ask('/api/transcripts/reread', { agent: 'cursor' });
  expect(reread.status).toBe(202);
  const rereadJobId = String(reread.body.job.id);
  await untilPublished(target, () => owner(target, `/api/transcripts/reread/${rereadJobId}`), answer => answer.body.job.state === 'complete');
  return { backupId, restoreId, rereadJobId };
}

/** Makes meaning searchable, as an administrator's embedding choice does. The returned function ends what serves it. */
export async function embedding(target: ParityTarget): Promise<() => void> {
  const provider = target.name === 'selfhosted' ? wordVectorProvider() : null;
  const choice = provider === null ? { provider: 'workers-ai', model: '@cf/baai/bge-m3' } : { provider: 'ollama', model: 'parity-words', endpoint: provider.origin };
  expect((await owner(target, '/api/embedding', { method: 'PUT', headers: await revisionHeaders(target, '/api/embedding'), body: JSON.stringify(choice) })).status).toBe(200);
  return () => provider?.stop();
}

/** What the server hands a runner that asks for work. */
export const offer = async (target: ParityTarget, runner: Runner): Promise<{ claimed: boolean; reason?: string; run?: ClaimedRun & { projectId: string } }> =>
  (await client(target, '/worker/claim', { harnesses: [offeredHarness('claude-code')], capabilities: [...WORKER_CAPABILITIES] }, runner.token)).body;
/** The run `id`, taken by `runner` from the queue. */
export async function claim(target: ParityTarget, runner: Runner, id: string): Promise<ClaimedRun> {
  const answer = await offer(target, runner);
  expect({ claimed: answer.claimed, reason: answer.reason, id: answer.run?.id }).toEqual({ claimed: true, reason: undefined, id });
  return answer.run as ClaimedRun;
}
async function end(target: ParityTarget, runner: Runner, run: ClaimedRun, status: 'completed' | 'failed' = 'completed'): Promise<void> {
  expect((await client(target, '/worker/end', { projectId: target.projectId, runId: run.id, attemptId: run.attemptId, status, ...(status === 'failed' ? { error: 'the worker stopped before completing the task' } : {}),
    usage: { inputTokens: 7, outputTokens: 7, costUsd: 0.25 } }, runner.token)).body).toMatchObject({ ended: true, status });
}

/** How much a Project is given, and when. `at` is the instant its newest session started. */
interface Filling { word: string; count: number; at: number; agent?: string; repository: string; curated?: boolean }

/** Fills a Project with `count` of everything, all through the routes a member, an administrator and a runner use. */
export async function fill(base: ParityTarget, projectId: string, { word, count, at, agent = 'claude-code', repository: named, curated = false }: Filling, deployment: Deployment): Promise<Held> {
  const { telemetryKey, machineToken, worker } = deployment;
  const target = inProject(base, projectId);
  const project = `/api/projects/${projectId}`;
  const held = { projectId, word, sessions: [], prompts: [], responses: [], toolCalls: [], plans: [], spores: [] } as unknown as Held;
  for (const capability of ['vault_evolution', 'cortex', 'canopy'])
    expect((await putCapability(target, capability, true)).status).toBe(200);
  const image = new Uint8Array([...PNG, ...new TextEncoder().encode(word)]);
  held.blobKey = await blob(target, image, 'image/png');
  for (let index = 0; index < count; index += 1) {
    const sessionId = crypto.randomUUID(), start = at - index * DAY;
    const promptId = crypto.randomUUID(), responseId = crypto.randomUUID(), toolCallId = crypto.randomUUID();
    const lead = index === 0 ? {} : { launchParentSessionId: held.sessions[0] };
    await event(target, sessionId, 'session.start', { agent, branch: `${word}-branch`, headSha: START_COMMIT, startedAt: start, ...lead }, start);
    await event(target, sessionId, 'prompt', { promptId, text: `Ask about the ${word} delivery ${index}`, origin: 'user' }, start + 1);
    await event(target, sessionId, 'tool.use', { toolCallId, promptId, toolName: 'Write', input: { file_path: `src/${word}-${index}.ts`, content: word }, output: `wrote ${word}`, success: true }, start + 2);
    await event(target, sessionId, 'response', { responseId, promptId, text: `The ${word} delivery is done.` }, start + 3);
    const path = `docs/plans/${word}-${index}.md`, planKey = await uuidv5('plan', projectId, path);
    await event(target, sessionId, 'plan', { planKey, promptId, title: `Plan ${word} ${index}`, content: `# ${word}\n\n- [ ] deliver ${word}`, originPath: path, status: 'active' }, start + 4);
    if (index === 0) {
      held.attachmentId = crypto.randomUUID();
      await event(target, sessionId, 'attachment', { attachmentId: held.attachmentId, promptId, blob: held.blobKey, description: `a ${word} screenshot` }, start + 5);
    }
    await event(target, sessionId, 'session.end', { endedAt: start + 6, headSha: END_COMMIT, dirty: false }, start + 6);
    held.sessions.push(sessionId); held.prompts.push(promptId); held.responses.push(responseId); held.toolCalls.push(toolCallId); held.plans.push(planKey);
    const spore = await mcp(target, 'myco_spores', { op: 'save', type: 'gotcha', content: `Note ${index}: the ${word} queue waits for its lease.`,
      agent_line: `When ${word} stalls, check lease ${index}.`, session_id: sessionId, tags: [word] });
    held.spores.push(String(spore.id));
  }
  held.outcome = crypto.randomUUID();
  for (const name of ['', '/second']) expect(await mcp(target, 'myco_outcomes', { op: 'report', session_id: held.sessions[0]!, kind: 'release', artifact_id: `${held.outcome}${name}`, url: `https://example.test/${word}${name}` })).toBeDefined();
  held.transcriptSession = crypto.randomUUID();
  await transcript(asMember(target, machineToken), held.transcriptSession, ['user', 'assistant'].map(role => `${JSON.stringify({ role, message: { content: [{ type: 'text', text: `A ${word} question` }] } })}\n`).join(''));
  held.importedSession = crypto.randomUUID(); held.eventId = crypto.randomUUID();
  await imported(asMember(target, machineToken) as ParityTarget, held, at + 20);
  held.deletedSession = crypto.randomUUID();
  await event(target, held.deletedSession, 'session.start', { agent, startedAt: at + 10 }, at + 10);
  await event(target, held.deletedSession, 'prompt', { promptId: crypto.randomUUID(), text: `Forget ${word}`, origin: 'user' }, at + 11);
  const spans = { trace: crypto.getRandomValues(new Uint32Array(1))[0]!, at: Date.now() };
  const traced = await fetch(`${target.url}/v1/traces`, { method: 'POST', headers: { authorization: `Bearer ${telemetryKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(telemetryBatch([telemetrySpan(1, { ...spans, conversation: held.sessions[0]! }), telemetrySpan(2, { ...spans, parent: 1, conversation: held.sessions[1]!, operation: 'invoke_agent', agent: word })])) });
  expect(traced.status).toBe(200);
  for (const sessionId of [...held.sessions, held.transcriptSession, held.importedSession, held.deletedSession]) await documentsPublished(target, sessionId);
  expect((await owner(target, `${project}/sessions/${held.deletedSession}/tombstone`, { method: 'POST', body: '{}' })).status).toBe(202);
  await untilPublished(target, () => owner(target, `${project}/sessions/${held.deletedSession}/deletion`), answer => answer.body.deletion.state === 'complete', 60);
  await untilPublished(target, () => owner(target, `${project}/sessions/${held.sessions[1]}/invocations`), answer => answer.body.rows.length > 0);
  const { locator } = (await owner(target, `${project}/sessions/${held.sessions[0]}/turns/${held.prompts[0]}`)).body.prompt;
  held.promptAt = { session: held.sessions[0]!, generation: String(locator.generation), owner: locator.owner, page: String(locator.page), revision: locator.revision };
  const merged: string[] = [];
  for (const name of ['one', 'two']) merged.push(String((await mcp(target, 'myco_spores', { op: 'save', type: 'gotcha', content: `Merged ${name} ${word}`, agent_line: `When ${word} merges, keep ${name}.` })).id));
  expect(await mcp(target, 'myco_spores', { op: 'consolidate', id: merged[0], new_spore_id: merged[1], reason: 'Same situation.' })).toMatchObject({ status: 'consolidated' });
  held.unit = { id: String((await owner(target, `${project}/spores/${merged[0]}/curation`)).body.curation.unit.id), sporeId: merged[1]! };

  const finished = await claim(target, worker, await askTitle(target, held.sessions[0]!));
  await runTool(target, finished, 'myco_run_sessions', { op: 'material' });
  await runTool(target, finished, 'myco_run_sessions', { op: 'title', title: `Title ${word}`, summary: `Summary of ${word}.` });
  await report(target, finished, 'summary', `Titled ${word}`);
  await end(target, worker, finished);
  const failed = await claim(target, worker, await askTitle(target, held.sessions[1]!));
  await end(target, worker, failed, 'failed');
  held.remote = await mapped(target, worker, word, named);
  await context(target, 'session', { kind: 'start', sessionId: held.sessions[0], remote: `https://${held.remote}` });
  held.curationRun = curated ? await previewedCuration(target, worker) : 'run_never';
  held.live = await keep(target, deployment, async runner => claim(target, runner, await askTitle(target, held.sessions[Math.min(2, count - 1)]!)));
  const queued = await dispatch(target, WAITS);
  held.runs = { finished: finished.id, failed: failed.id, held: held.live.id, queued: queued.runId };

  const grant = await owner(target, `${project}/grants`, { method: 'POST', body: JSON.stringify({ label: `key ${word}` }) });
  expect(grant.status).toBe(201);
  held.grant = { id: String(grant.body.id), key: String(grant.body.key) };
  return held;
}

/** A repository connected through the App, and the map a run wrote of it. */
async function mapped(target: ParityTarget, worker: Runner, word: string, named: string): Promise<string> {
  const { url } = await repository(target, named);
  await writeMap(target, worker, word, 'a'.repeat(40));
  const connected = await owner(target, `/api/projects/${target.projectId}/repository/remote`, { method: 'POST', body: '{}' });
  expect({ status: connected.status, body: connected.status === 200 ? null : connected.body }).toEqual({ status: 200, body: null });
  return url.replace('https://', '');
}

/** The map run of a Project, taken by `runner` at `commit`. */
async function mapRun(target: ParityTarget, runner: Runner, commit: string): Promise<ClaimedRun> {
  const { url, branch } = (await owner(target, `/api/projects/${target.projectId}/repository`)).body.repository;
  const run = await claim(target, runner, (await dispatch(target, 'canopy-map')).runId);
  expect((await client(target, '/worker/repository', { projectId: target.projectId, runId: run.id, attemptId: run.attemptId, url, branch, commit }, runner.token)).body.pin).toEqual({ url, branch, commit });
  return run;
}
/** A map artifact about `word`. */
export function mapOf(word: string) {
  const evidence = { path: `src/${word}.ts`, sha256: 'c'.repeat(64) };
  return { directories: [{ path: 'src', annotation: `Source of ${word}.`, groundedIn: [evidence] }], domains: [{ id: 'main', title: word, files: [{ path: evidence.path, annotation: `Starts ${word}.`, groundedIn: [evidence] }] }] };
}
async function writeMap(target: ParityTarget, worker: Runner, word: string, commit: string): Promise<void> {
  const run = await mapRun(target, worker, commit);
  expect(await runTool(target, run, 'myco_run_map', { op: 'write', artifact: mapOf(word) })).toMatchObject({ written: true });
  await report(target, run, MAP_ACTION, `mapped ${word}`);
  await end(target, worker, run);
}

/** A curation run that answered for a group of notes without applying it. */
async function previewedCuration(target: ParityTarget, worker: Runner): Promise<string> {
  await offerCurationGroup(target, { discovery: 'preview' });
  const run = await claim(target, worker, (await dispatch(target, 'curate-spores', { dryRun: true })).runId);
  expect(await runTool(target, run, 'myco_run_curation', { op: 'answer', ...curationAnswer(curationMembers(run).map(({ id }) => id)) })).toMatchObject({ completed: true, applied: false });
  await end(target, worker, run);
  return run.id;
}

/** An answer for an offered group: its first note is rewritten, and the rest stand. */
export const curationAnswer = ([rewritten, ...keep]: readonly string[]) => ({ keep, retire: [], reason: 'One note is rewritten; the rest stay distinct.',
  notes: [{ sources: [rewritten], observation_type: 'gotcha', agent_line: 'When a delivery waits, keep its written date.', content: 'Rewritten by a curation run.' }] });

/** One live run of every task in a Project, each held by a runner of its own and given what its tools read. */
export async function working(base: ParityTarget, held: Held, at: Deployment): Promise<Work> {
  const target = inProject(base, held.projectId);
  const work = { runs: { 'title-summary': held.live } } as Work;
  expect((await putCapability(target, 'spore_curation', true)).status).toBe(200);
  const ended = work.learnedSession = await quietSession(target, held.word);
  // The schedule offers cards and learning alone while they are taken; the other tasks are dispatched by name below.
  expect((await putSetting(target, 'agent.tasks', { ...WAITING, ...Object.fromEntries(['title-summary', 'canopy-map', 'curate-plans'].map(task => [task, { schedule: { maxRunsPerDay: 0 } }])) })).status).toBe(200);
  expect((await putSetting(target, 'agent.scheduled_tasks_enabled', true)).status).toBe(200);
  // Every due turn is carded before anything is learned, so a runner cards until extraction is what it is handed.
  work.runs['extract-curate'] = await keep(target, at, async runner => {
    for (let pass = 0; pass < 12; pass += 1) {
      const run = await pulled(target, runner, ended);
      if (run.task === 'extract-curate') return run;
      expect(run.task).toBe('turn-cards');
      const served = await runTool<CardMaterial>(target, run, 'myco_run_cards', { op: 'material' });
      work.learnedTurn ??= served.turns[0]!.turn_key;
      expect(await runTool(target, run, 'myco_run_cards', { op: 'write', revision: served.revision, cards: served.turns.flatMap(turn => cardsOf(turn.turn_key, held.word)) })).toMatchObject({ written: served.turns.length });
      await report(target, run, 'carded', 'Carded the turns.');
      await end(target, runner, run);
    }
    throw new Error('the cards never ended, so nothing was learned');
  });
  await runTool(target, work.runs['extract-curate'], 'myco_run_learning', { op: 'material' });
  expect(await runTool(target, work.runs['extract-curate'], 'myco_run', { op: 'state_set', key: STATE_KEY, value: `${held.word} was reached` })).toMatchObject({ applied: true });
  // Its turns come due only now: a due card is always taken before anything is learned.
  const carded = await quietSession(target, held.word);
  work.runs['turn-cards'] = await keep(target, at, runner => pulled(target, runner, carded));
  expect(work.runs['turn-cards'].task).toBe('turn-cards');
  work.cardTurn = (await runTool<CardMaterial>(target, work.runs['turn-cards'], 'myco_run_cards', { op: 'material' })).turns[0]!.turn_key;
  expect((await putSetting(target, 'agent.scheduled_tasks_enabled', false)).status).toBe(200);
  expect((await putSetting(target, 'agent.tasks', WAITING)).status).toBe(200);
  work.runs['canopy-map'] = await keep(target, at, runner => mapRun(target, runner, 'b'.repeat(40)));
  await ageRows(target, { table: 'plans', column: 'updated_at', byMs: 30 * DAY, match: { project_id: held.projectId, plan_key: held.plans[0]! } });
  work.stalePlan = held.plans[0]!;
  work.runs['curate-plans'] = await keep(target, at, async runner => claim(target, runner, (await dispatch(target, 'curate-plans')).runId));
  if (held.curationRun === 'run_never') await offerCurationGroup(target, { discovery: 'preview' });
  work.runs['curate-spores'] = await keep(target, at, async runner => claim(target, runner, (await dispatch(target, 'curate-spores', { dryRun: true })).runId));
  work.group = curationMembers(work.runs['curate-spores']).map(({ id }) => id);
  return work;
}
export const cardsOf = (turn: string, text: string) => [{ turns: [turn], signal: 'high', card: { asked: text, done: text, outcome: 'done', decisions: [], rejected: [], errors: [], corrections: [], files: [], commands: [], open_questions: [] } }];

/** A session that ended an hour ago, quiet enough to be carded. */
async function quietSession(target: ParityTarget, word: string): Promise<string> {
  const sessionId = crypto.randomUUID(), promptId = crypto.randomUUID(), at = Date.now() - 3_600_000;
  await event(target, sessionId, 'session.start', { agent: 'claude-code', startedAt: at }, at);
  await event(target, sessionId, 'prompt', { promptId, text: `Learn from ${word}`, origin: 'user' }, at + 1);
  await event(target, sessionId, 'response', { responseId: crypto.randomUUID(), promptId, text: `Learned ${word}.` }, at + 2);
  await event(target, sessionId, 'session.end', { endedAt: at + 3 }, at + 3);
  await documentsPublished(target, sessionId);
  return sessionId;
}

/** The run a runner is handed for the Project once the session's cards are due. */
async function pulled(target: ParityTarget, runner: Runner, cardsDue: string): Promise<ClaimedRun> {
  // No client sees when a card falls due; one already due is left as the server timed it.
  if (Number((await target.sql(`SELECT COUNT(*) AS n FROM turn_cards WHERE session_id = ${lit(cardsDue)} AND due_at > ${Date.now()}`))[0]?.n) > 0) {
    await ageRows(target, { table: 'turn_cards', column: 'due_at', byMs: 3_600_000, match: { project_id: target.projectId, session_id: cardsDue } });
    expect((await owner(target, `/api/work/now?project=${target.projectId}`)).status).toBe(200);
  }
  const answer = await offer(target, runner);
  expect({ claimed: answer.claimed, reason: answer.reason, projectId: answer.run?.projectId }).toEqual({ claimed: true, reason: undefined, projectId: target.projectId });
  return answer.run as ClaimedRun;
}

/** Gives the next free runner a run to keep: a runner holds one at a time. */
async function keep(target: ParityTarget, at: Deployment, take: (runner: Runner) => Promise<ClaimedRun>): Promise<ClaimedRun> {
  const runner = at.holders.shift();
  if (runner === undefined) throw new Error('every runner keeps a run already: ask deploymentOf for more');
  const run = await take(runner);
  at.kept.push({ runner, projectId: target.projectId, run });
  return run;
}
/** Renews the lease of every kept run, so none ends while the walk reads. */
export async function renew(target: ParityTarget, { kept }: Deployment): Promise<void> {
  for (const { runner, projectId, run } of kept)
    expect({ run: run.id, ...(await client(target, '/worker/lease', { projectId, runId: run.id, attemptId: run.attemptId }, runner.token)).body }).toMatchObject({ held: true });
}

/** A session an earlier version of Myco captured, as the import sends it. */
async function imported(target: ParityTarget, { importedSession, eventId, word }: Held, at: number): Promise<void> {
  const producer = { adapter: LEGACY_IMPORT_ADAPTER, version: '1' };
  await event(target, importedSession, 'session.start', { agent: 'claude-code', startedAt: at }, at, target.projectId, { channel: 'import', producer });
  const response = await fetch(`${target.url}/events`, { method: 'POST', headers: { ...target.memberHeaders(), 'content-type': 'application/json' },
    body: JSON.stringify({ eventId, sessionId: importedSession, kind: 'prompt', createdAt: at + 1, channel: 'import', producer, payload: { promptId: crypto.randomUUID(), text: `Imported ${word}`, origin: 'user' } }) });
  expect(await response.json() as unknown).toMatchObject({ persisted: true });
}
/** The state key a run reads and moves. */
export const STATE_KEY = 'walk';
