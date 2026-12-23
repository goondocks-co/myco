/**
 * Who does each kind of automatic work that needs an agent, on one runner, as the server's one evaluator answers it:
 * the agent that would take it next, the agent running it now, and every agent passed over before it with its coded
 * reason and the words that say it. The dashboard and the agent tools read the same answer.
 */
import { harnessName } from './execution-profile.js';
import { HARNESS_CREDENTIALS } from './harness-providers.js';
import { holdAgent, holdSentence, type HoldPlace } from './run-holds.js';
import { paidByWords, type RunnerSignInSource, type RunPayer } from './runner-fleet.js';
import { secretSlotLabel } from './secret-slots.js';

/** Each kind of automatic work that needs an agent on a runner, in the order a person reads them, in their words. */
export const AGENT_WORK_KINDS: Readonly<Record<string, string>> = {
  'extract-curate': 'learning from sessions',
  'turn-cards': 'turn summaries',
  'canopy-map': 'the code map',
  'curate-spores': 'merging notes',
  'curate-plans': 'merging plans',
};
export const AGENT_WORK_TASKS: readonly string[] = Object.keys(AGENT_WORK_KINDS);

/** A kind of work in a reader's words. */
export const agentWorkKind = (task: string): string => AGENT_WORK_KINDS[task] ?? task;

/** One agent passed over for a kind of work on a runner: the coded reason and its words there. */
export interface PassedAgent { agent: string; reason: string; words: string }

/** One kind of work on one runner. */
export interface AgentWorkStanding {
  task: string;
  /** The agent that would take it next on this runner; null where it waits. */
  next: string | null;
  /** The agent running it on this runner now; absent where none is. */
  running?: string;
  /** Who would pay for the next run there; told to administrators alone. */
  payer?: RunnerSignInSource;
  /** Every agent passed over before `next`, or every agent tried where it waits, in order. */
  passed: PassedAgent[];
}

/** A passed-over agent as a reader on that runner reads it. */
export function passedAgent(reason: string, place: HoldPlace): PassedAgent {
  return { agent: holdAgent(reason) ?? '', reason, words: holdSentence(reason, place) ?? reason };
}

/** Who pays for a run in words that claim no more than is known: a machine sign-in may be a plan or a metered key. */
export function payerWords(agent: string, payer: RunnerSignInSource, runner: string): string {
  if (payer === 'own') return `the ${harnessName(agent)} sign-in on ${runner}`;
  const slot = HARNESS_CREDENTIALS[agent]?.slot;
  return slot == null ? 'a stored key' : `your stored ${secretSlotLabel(slot)} key, billed for use`;
}

/** The kinds of work an agent is fixed to, so no other agent takes them. */
export const FIXED_AGENT_WORK: Readonly<Record<string, readonly string[]>> = { 'claude-code': ['curate-spores', 'curate-plans'] };

/** One sentence on the rule that moves work between agents, by how many are named. */
export function agentRuleWords(order: readonly string[]): string {
  if (order.length === 0) return 'No agent is chosen: each runner uses the first agent it can run. If none can run, work waits and Myco tells you.';
  if (order.length === 1) return `Myco uses ${harnessName(order[0]!)}. If it can’t run, work waits and Myco tells you.`;
  return `Myco uses the first one that can run: ${order.map(harnessName).join(', then ')}. If it can’t, work moves to the next one by itself, and moves back when the first can run again.`;
}

/** One line of a runner's standing: kinds of work that share an answer there, and that answer in words. */
export interface StandingLine { tasks: string[]; agent: string | null; text: string }

/**
 * A runner's standing in lines a person reads: kinds of work with the same answer share a line, which says who is
 * running it now, or who takes it next and who pays where known, or that it waits. Why an agent was passed over is
 * said once for the runner, by `passedOnce`.
 */
export function standingLines(work: readonly AgentWorkStanding[], runner: string): StandingLine[] {
  const lines = new Map<string, StandingLine>();
  for (const standing of work) {
    const pays = standing.next === null || standing.payer === undefined ? '' : `, using ${payerWords(standing.next, standing.payer, runner)}`;
    const text = standing.running !== undefined ? `${harnessName(standing.running)} is running it now.`
      : standing.next === null ? 'Waits: no agent can run it here.'
      : `${harnessName(standing.next)} takes it next${pays}.`;
    const known = lines.get(text);
    if (known === undefined) lines.set(text, { tasks: [standing.task], agent: standing.next, text });
    else known.tasks.push(standing.task);
  }
  return [...lines.values()];
}

/** Each agent passed over on a runner, once, with why. */
export function passedOnce(work: readonly AgentWorkStanding[]): PassedAgent[] {
  const seen = new Map<string, PassedAgent>();
  for (const candidate of work.flatMap(standing => standing.passed)) if (!seen.has(candidate.reason)) seen.set(candidate.reason, candidate);
  return [...seen.values()];
}

/** Who paid for a run, and why it went to a later agent where the first choice could not run. */
export function runPaymentWords(payment: RunPayer): string {
  const paid = paidByWords(payment);
  const moved = payment.movedFrom === undefined ? null : holdSentence(payment.movedFrom);
  const first = payment.movedFrom === undefined ? null : holdAgent(payment.movedFrom);
  return moved === null ? paid : `${paid}. Not the first choice${first === null ? '' : `, ${harnessName(first)}`}: ${moved}`;
}
