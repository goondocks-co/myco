/**
 * Where a person decides about a signal that needs them: have Myco repair it, leave it as it is, or turn off what raises
 * it for its Project. Which of these a signal offers is its declaration's; who decided what, and when, is kept here once
 * for all of them. A decision never ends a signal: a repair that worked makes its check pass, and one left alone is told
 * again once it got worse.
 *
 * A signal of a person's own machine is theirs to decide about, and every other is the administrators' (`whose`). Neither
 * finds the other's here, whoever they are.
 */
import type { DecisionsAnswer, SignalChoice, SignalFacts, SignalKind } from '@goondocks/myco-shared/signals';
import { readCapabilityOn } from '../../db/settings/admission.js';
import { settingsRevisions } from '../settings.js';
import { decidedMeanwhile, decisionById, dropDecision, keepDecision, keptWith, latestDecisions, newestDecisions, settleDecision, STARTING, undoDecision, undoneWith } from '../../db/signals/decisions.js';
import type { ServerEnv } from '../adapters.js';
import { writerFor } from '../settings-writer.js';
import { projectKey, type ReadScope } from '../../auth/authorization.js';
import { openOf, OWNED_KINDS } from './answer.js';
import type { SignalDeclaration } from './contract.js';
import { SIGNALS } from './registry.js';
import { outcomesOf, readAgainAt, type Decider } from './repairs.js';

const DECISIONS_LISTED = 20;

type Refusal = { refused: 'not_open' | 'not_offered' | 'not_done' | 'changed'; message: string };
const NOT_OPEN: Refusal = { refused: 'not_open', message: 'This is no longer open.' };
const NOT_OFFERED: Refusal = { refused: 'not_offered', message: 'That can’t be decided about this now.' };
const CHANGED: Refusal = { refused: 'changed', message: 'This has changed since you looked, so nothing was decided. Look at it again.' };
const DECIDED: Refusal = { refused: 'not_open', message: 'Somebody else decided about this meanwhile. Look at it again.' };
/** The reference of a decision that turned work off: the revision it left the switch at. */
const SWITCH = 'switch:';

/** A change committed together with its decision, or null where somebody else decided meanwhile and neither was made. */
const together = <T>(change: Promise<T>): Promise<T | null> => change.catch((error: unknown) => {
  if (decidedMeanwhile(error)) return null;
  throw error;
});

/** The Project a request admitted. A decision about a signal of a Project is taken under that one, and any other under none. */
const admittedProject = (scope: ReadScope | null): string | null => scope === null ? null : projectKey(scope).projectId;

/** The facts a decision keeps: the ones that name its signal, and those its declaration keeps beside them. */
const kept = <K extends SignalKind>({ about, keeps = [] }: SignalDeclaration<K>, facts: SignalFacts[K]): Record<string, unknown> =>
  Object.fromEntries([...about, ...keeps].map((name) => [name, facts[name]]));

/** Whose machine a decision may be about: the person's own by the machine the request was admitted to, or none, for what is the administrators'. */
export type DecidesFor = { machineId: string } | null;
const mayDecide = <K extends SignalKind>({ whose }: SignalDeclaration<K>, facts: SignalFacts[K], memberId: string, own: DecidesFor): boolean => {
  if (own === null || whose === undefined) return own === null && whose === undefined;
  return whose(facts) === memberId && 'machineId' in facts && facts.machineId === own.machineId;
};

/**
 * Takes one decision about what the person was told (`seen`), while it is the next one about its signal: of two people who decide at once one does and the other
 * is told. Turning work off is one commit with its record. A repair is recorded before it starts, with the reference it
 * will have, so nothing is ever started that is not on record and followed.
 */
export async function decide<K extends SignalKind>(by: Decider, { kind, key, seen, choice }: { kind: K; key: string; seen: string; choice: SignalChoice }, own: DecidesFor = null): Promise<{ id: string } | Refusal> {
  const { env, env: { db }, memberId, now } = by, declared: SignalDeclaration<K> = SIGNALS[kind];
  const [latest] = await latestDecisions(db, [{ kind, key }]);
  const open = (await openOf(env, kind, now, memberId)).find(({ signal }) => signal.key === key);
  if (open === undefined || !mayDecide(declared, open.facts, memberId, own)) return NOT_OPEN;
  const { facts, signal } = open;
  const projectId = 'projectId' in facts ? facts.projectId as string : null;
  if (admittedProject(by.scope) !== projectId) return NOT_OPEN;
  if (!signal.choices?.includes(choice)) return NOT_OFFERED;
  if (signal.seen !== seen) return CHANGED;
  const id = crypto.randomUUID(), after = latest?.id ?? null;
  const row = (ref: string | null) => ({ id, projectId, kind, key, facts: kept(declared, facts), choice, ref, at: now, by: memberId });
  if (choice === 'turn_off') {
    const capability = declared.turnsOff!(facts)!, from = (await settingsRevisions(db, `capability:${projectId}`))[capability] ?? 0;
    const written = await together(writerFor(env).setCapability(projectId!, capability, false, memberId, now, from, keptWith(row(`${SWITCH}${from + 1}`), after)));
    if (written === null) return DECIDED;
    return written.applied ? { id } : { refused: 'not_done', message: 'The switch changed meanwhile, so nothing was done. Look at it again.' };
  }
  if (choice === 'leave') return await keepDecision(db, row(null), after) ? { id } : DECIDED;
  const { repair } = declared.approve!, ref = repair.ref?.(facts, id);
  if (!await keepDecision(db, row(ref ?? STARTING), after)) return DECIDED;
  const not = await repair.run(by, facts, id);
  if (not !== null) {
    await dropDecision(db, id);
    return { refused: 'not_done', message: not.refused };
  }
  if (ref === undefined) await settleDecision(db, id);
  return { id };
}

/**
 * Takes back a no, so its signal asks again. What a yes started has run, so it is not taken back here. Work is turned on
 * again in one commit with the record, and only while its switch is as this decision left it: what somebody turned off
 * since stays off. Work that is on already needs only the record.
 */
export async function undo(by: Decider, id: string, own: DecidesFor = null): Promise<{ id: string } | Refusal> {
  const { env, memberId, now } = by;
  const decision = await decisionById(env.db, id);
  if (decision === null || decision.undoneAt !== null || admittedProject(by.scope) !== decision.projectId || !Object.hasOwn(SIGNALS, decision.kind)
    || !mayDecide(SIGNALS[decision.kind] as SignalDeclaration<SignalKind>, decision.facts as never, memberId, own)) return NOT_OPEN;
  const [latest] = await latestDecisions(env.db, [decision]);
  if (latest?.id !== id) return NOT_OPEN;
  if (decision.choice === 'approve') return NOT_OFFERED;
  if (decision.choice === 'turn_off') {
    const capability = (SIGNALS[decision.kind] as SignalDeclaration<SignalKind>).turnsOff?.(decision.facts as never) ?? null;
    if (capability === null || decision.projectId === null || !decision.ref?.startsWith(SWITCH)) return NOT_OFFERED;
    const written = await together(writerFor(env).setCapability(decision.projectId, capability, true, memberId, now, Number(decision.ref.slice(SWITCH.length)), undoneWith(id, memberId, now)));
    if (written === null) return NOT_OPEN;
    if (written.applied) return { id };
    if (!await readCapabilityOn(env.db, decision.projectId, capability)) return { refused: 'not_done', message: 'Somebody changed this switch since, so it stays as it is. It can be changed in the project’s settings.' };
  }
  return await undoDecision(env.db, id, memberId, now) ? { id } : NOT_OPEN;
}

/** The newest decisions the administrators made, of every signal or one Project's, or those a person made about one machine of theirs, each with what came of it. */
export async function readDecisions(env: ServerEnv, scope: ReadScope | null, now: number, machine: { memberId: string; machineId: string } | null = null): Promise<DecisionsAnswer> {
  const decisions = await newestDecisions(env.db, { own: OWNED_KINDS, machine, projectId: admittedProject(scope) }, DECISIONS_LISTED);
  const outcomes = await outcomesOf(env, decisions, now);
  return { readAgainAt: readAgainAt(outcomes.values(), now), decisions: decisions.map(({ id, kind, key, projectId, facts, choice, at, byLabel, undoneAt, follows }) => ({
    id, kind, key, projectId, facts, choice, at, by: byLabel, undone: undoneAt !== null, latest: follows, canUndo: follows && choice !== 'approve',
    ...(choice === 'approve' ? { outcome: outcomes.get(id)! } : {}),
  })) };
}
