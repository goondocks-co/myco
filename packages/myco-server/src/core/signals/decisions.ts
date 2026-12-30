/**
 * Where a person decides about a signal that needs them: have Myco repair it, leave it as it is, or turn off what raises
 * it for its Project. Which of these a signal offers is its declaration's; who decided what, and when, is kept here once
 * for all of them. A decision never ends a signal: a repair that worked makes its check pass, and one left alone is told
 * again once it got worse.
 */
import type { DecisionsAnswer, SignalChoice, SignalFacts, SignalKind } from '@goondocks/myco-shared/signals';
import { readCapabilityOn } from '../../db/settings/admission.js';
import { settingsRevisions } from '../settings.js';
import { decisionById, dropDecision, keepDecision, latestDecisions, newestDecisions, settleDecision, STARTING, undoDecision } from '../../db/signals/decisions.js';
import type { ServerEnv } from '../adapters.js';
import { writerFor } from '../settings-writer.js';
import { projectKey, type ReadScope } from '../../auth/authorization.js';
import { openOf } from './answer.js';
import type { SignalDeclaration } from './contract.js';
import { SIGNALS } from './registry.js';
import { outcomesOf, type Decider, type Started } from './repairs.js';

const DECISIONS_LISTED = 20;

type Refusal = { refused: 'not_open' | 'not_offered' | 'not_done'; message: string };
const NOT_OPEN: Refusal = { refused: 'not_open', message: 'This is no longer open.' };
const NOT_OFFERED: Refusal = { refused: 'not_offered', message: 'That can’t be decided about this now.' };
const SWITCH = 'switch:';

/** The Project a request admitted. A decision about a signal of a Project is taken under that one, and any other under none. */
const admittedProject = (scope: ReadScope | null): string | null => scope === null ? null : projectKey(scope).projectId;

/** Turns off the work that raises a signal for its Project, where its switch still stands at the revision `from`. */
async function turnOff({ env, memberId, now }: Decider, projectId: string, capability: string, from: number): Promise<Started> {
  const written = await writerFor(env).setCapability(projectId, capability, false, memberId, now, from);
  return written.applied ? { ref: `${SWITCH}${from + 1}` } : { refused: 'The switch changed meanwhile, so nothing was done. Look at it again.' };
}

/** The facts a decision keeps: the ones that name its signal, and those its declaration keeps beside them. */
const kept = <K extends SignalKind>({ about, keeps = [] }: SignalDeclaration<K>, facts: SignalFacts[K]): Record<string, unknown> =>
  Object.fromEntries([...about, ...keeps].map((name) => [name, facts[name]]));

/**
 * Takes one decision. It is kept before its effect starts, and only while it is the next one about its signal, so of two
 * people who decide at once one does and the other is told, and nothing is ever started that is not on record.
 */
export async function decide<K extends SignalKind>(by: Decider, { kind, key, choice }: { kind: K; key: string; choice: SignalChoice }): Promise<{ id: string } | Refusal> {
  const { env: { db } } = by, declared: SignalDeclaration<K> = SIGNALS[kind];
  const [latest] = await latestDecisions(db, [{ kind, key }]);
  const open = (await openOf(by.env, kind, by.now)).find(({ signal }) => signal.key === key);
  if (open === undefined) return NOT_OPEN;
  const { facts, signal } = open;
  const projectId = 'projectId' in facts ? facts.projectId as string : null;
  if (admittedProject(by.scope) !== projectId) return NOT_OPEN;
  if (!signal.choices?.includes(choice)) return NOT_OFFERED;
  const id = crypto.randomUUID(), capability = choice === 'turn_off' ? declared.turnsOff!(facts)! : null;
  const from = capability === null ? 0 : (await settingsRevisions(db, `capability:${projectId}`))[capability] ?? 0;
  // What turning off leaves the switch at is known before, so the record holds however the write after it ends.
  const ref = choice === 'leave' ? null : capability === null ? STARTING : `${SWITCH}${from + 1}`;
  const first = await keepDecision(db, { id, projectId, kind, key, facts: kept(declared, facts), choice, ref, at: by.now, by: by.memberId }, latest?.id ?? null);
  if (!first) return { refused: 'not_open', message: 'Somebody else decided about this meanwhile. Look at it again.' };
  if (choice === 'leave') return { id };
  const done: Started = capability === null ? await declared.approve!.run(by, facts) : await turnOff(by, projectId!, capability, from);
  if ('refused' in done) {
    await dropDecision(db, id, ref!);
    return { refused: 'not_done', message: done.refused };
  }
  if (capability === null) await settleDecision(db, id, done.ref);
  return { id };
}

/**
 * Takes back a no, so its signal asks again. What a yes started has run, so it is not taken back here. Work is turned on
 * again only while its switch is as this decision left it: what somebody turned off since stays off. Work that is on
 * already needs only the record.
 */
export async function undo(by: Decider, id: string): Promise<{ id: string } | Refusal> {
  const { env, memberId, now } = by;
  const decision = await decisionById(env.db, id);
  if (decision === null || decision.undoneAt !== null || admittedProject(by.scope) !== decision.projectId || !Object.hasOwn(SIGNALS, decision.kind)) return NOT_OPEN;
  const [latest] = await latestDecisions(env.db, [decision]);
  if (latest?.id !== id) return NOT_OPEN;
  if (decision.choice === 'approve') return NOT_OFFERED;
  if (decision.choice === 'turn_off') {
    const capability = (SIGNALS[decision.kind] as SignalDeclaration<SignalKind>).turnsOff?.(decision.facts as never) ?? null;
    if (capability === null || decision.projectId === null || !decision.ref?.startsWith(SWITCH)) return NOT_OFFERED;
    const written = await writerFor(env).setCapability(decision.projectId, capability, true, memberId, now, Number(decision.ref.slice(SWITCH.length)));
    if (!written.applied && !await readCapabilityOn(env.db, decision.projectId, capability)) return { refused: 'not_done', message: 'Somebody changed this switch since, so it stays as it is. It can be changed in the project’s settings.' };
  }
  return await undoDecision(env.db, id, memberId, now) ? { id } : NOT_OPEN;
}

/** The newest decisions, each with what came of it: every one, or those about one Project's signals. */
export async function readDecisions(env: ServerEnv, scope: ReadScope | null, now: number): Promise<DecisionsAnswer> {
  const decisions = await newestDecisions(env.db, admittedProject(scope), DECISIONS_LISTED);
  const outcomes = await outcomesOf(env, decisions, now);
  return { decisions: decisions.map(({ id, kind, key, projectId, facts, choice, at, byLabel, undoneAt, follows }) => ({
    id, kind, key, projectId, facts, choice, at, by: byLabel, undone: undoneAt !== null, latest: follows, canUndo: follows && choice !== 'approve',
    ...(choice === 'approve' ? { outcome: outcomes.get(id)! } : {}),
  })) };
}
