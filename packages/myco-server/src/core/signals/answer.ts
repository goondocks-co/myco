/**
 * The open signals, as every view reads them: Needs you, Health and the project pages.
 *
 * Each check is read by itself, so one that fails is named in `unavailable` and the rest still answer. An empty list with
 * nothing unavailable means there is nothing to tell.
 */
import type { Signal, SignalFacts, SignalKind, SignalsAnswer } from '@goondocks/myco-shared/signals';
import { projectRepositoryNeeded } from '../../read/repository-requirements.js';
import type { ProjectKey } from '../../read/scope.js';
import type { ServerEnv } from '../adapters.js';
import { repositoryFailuresRetrying } from '../outcome-retry.js';
import { repositoriesNotPrepared } from '../repository-failures.js';
import { storageSummary } from '../storage-report.js';
import type { SignalDeclaration } from './contract.js';
import { signalReads } from './reads.js';
import { SIGNAL_KINDS, SIGNALS } from './registry.js';
import { standingOf } from './standing.js';

/**
 * How soon an open page reads an answer again although nothing stored announced a change. Many signals open, clear or are
 * handed over by time alone, so no check has to say when.
 */
const READ_AGAIN_MS = 10 * 60_000;

/** One open signal as it is told: its facts, how bad it is, what it affects and how it stands. */
export function openSignal<K extends SignalKind>(kind: K, facts: SignalFacts[K], now: number): Signal<K> {
  const declared: SignalDeclaration<K> = SIGNALS[kind];
  return {
    kind, ...facts, tone: typeof declared.tone === 'function' ? declared.tone(facts) : declared.tone,
    affects: declared.affectsBy?.(facts) ?? declared.affects, ...standingOf(declared, facts, now),
  } as unknown as Signal<K>;
}

/** Every signal open on this Deployment. */
export async function readSignals(env: ServerEnv, now: number): Promise<SignalsAnswer> {
  const reads = signalReads(env, now);
  const checked = async <K extends SignalKind>(kind: K) => (await SIGNALS[kind].check(reads)).map((facts) => openSignal(kind, facts, now) as unknown as Signal);
  const settled = await Promise.allSettled(SIGNAL_KINDS.map((kind) => checked(kind)));
  return {
    items: settled.flatMap((read) => read.status === 'fulfilled' ? read.value : []),
    unavailable: SIGNAL_KINDS.flatMap((kind, i) => settled[i]!.status === 'rejected' ? [{ kind, affects: SIGNALS[kind].affects }] : []),
    storage: await reads.storage().then(storageSummary, () => null),
    readAgainAt: now + READ_AGAIN_MS,
  };
}

/** What is open for one Project's repository: that it is not connected, and that it could not be prepared. */
export async function readProjectSignals(env: ServerEnv, scope: ProjectKey, now: number): Promise<SignalsAnswer> {
  const missing = await projectRepositoryNeeded(env, scope);
  const failures = await repositoryFailuresRetrying(env, await repositoriesNotPrepared(env, scope.projectId), now);
  return {
    items: [...(missing === null ? [] : [openSignal('repository_missing', missing, now)]), ...failures.map((facts) => openSignal('repository_preparation_failed', facts, now))],
    unavailable: [], storage: null, readAgainAt: now + READ_AGAIN_MS,
  };
}
