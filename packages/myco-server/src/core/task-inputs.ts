import type { SkipReason } from '@goondocks/myco-shared/run-control';
import { buildStoredCurationPreview, discoverCurationPreview } from './curation-preview.js';
import { CURATION_STAGE, buildCurationInput, curationPrompt } from './spore-curation.js';
/**
 * The tasks whose prompt the server builds: the four run outcomes.
 *
 * A dispatched run holds no vault. For these tasks the Deployment assembles the
 * instruction itself, carries it on the run row, and hashes what went into it.
 * Two texts make one instruction: the ask, which the worker hands the harness as
 * its prompt, and the standing rules, which the worker writes into the run's
 * scratch directory as the instructions file a harness reads from its working
 * directory. The ask says what this pass does; the rules say what a good result
 * is, and they hold on every turn rather than only in the opening prompt.
 *
 * The build happens at every decision point that could start a run — an owner's
 * ask, the clock's wake, and the claim that hands a queued row to a worker — so
 * a run always carries the instruction as it stands at the instant it launched.
 * A worker-served task with no builder here cannot be instructed, and its
 * dispatch is refused before a row exists (`prepareDispatch`, `no_instruction`).
 */
import type { ServerEnv } from './adapters.js';
import type { RepositoryCheckoutSpec } from '@goondocks/myco-shared/repository';
import { buildMapInput, mapPrompt, MAP_RULES } from './canopy-input.js';
import { buildSeedingInput, seedingPrompt, SEEDING_RULES } from './seeding-input.js';
import { CURATION_TASK, EXTRACTION_TASK, PLAN_CURATION_TASK, SEEDING_TASK, TITLING_TASK } from './task-catalogue.js';
import { buildPlanCurationInput, planCurationPrompt } from './plan-curation.js';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { EXTRACTION_RULES } from './extraction-rules.js';
import { buildHandStartLearning, learningPrompt } from './learning-stages.js';
import { buildTitlingInput, titlingPrompt } from './titling-input.js';

/** What one build answers: the run's prompt, the standing rules for its instructions file, the hash of the material behind it, and what that material counted. */
export interface TaskInput {
  instruction: string;
  /** The instructions file the worker writes into the run's scratch directory; absent for a task whose whole instruction is the prompt. */
  instructions?: string;
  inputHash: string;
  counts: Readonly<Record<string, number | boolean>>;
  repository?: RepositoryCheckoutSpec;
  /** Fields the claim writes into the run's context: what the run's own tools read its assignment from. */
  context?: Readonly<Record<string, unknown>>;
  /** The single-flight subject a queued row takes at its claim. */
  subject?: string;
}

/** What a caller asks of one build beyond the Project and the instant. */
export interface TaskInputOptions {
  /** The queued run whose stored origin authorizes a named learning input. */
  runId?: string;
  dryRun?: boolean;
  /** The run writes its artifact from the material alone rather than carrying the current one forward. */
  fresh?: boolean;
  /** The parameters the dispatch carries, for a task whose instruction is about one thing the dispatch names rather than the Project as a whole. */
  params?: Record<string, unknown>;
}

/** The exact launch text with named placeholders for run-specific material. */
export interface TaskTemplate {
  promptTemplate: string | null;
  standingRules: string | null;
  templateVariants: readonly { name: string; prompt: string }[];
}

const TEMPLATE_REPOSITORY = { url: '{{repository.url}}', branch: '{{repository.branch}}' };

/** Builds a task's prompt for one Project, and where the task is deduped, reads the hash the Project's current artifact carries. */
interface TaskInputBuilder {
  /** The launch renderer with placeholders for material selected per run. */
  template(patterns: readonly string[]): TaskTemplate;
  /** The instruction, or null when what the run carries is not enough to write one. */
  build(env: ServerEnv, projectId: string, now: number, options: TaskInputOptions): Promise<TaskInput | null>;
  /** The skip reason when there is no material to build a prompt from. */
  emptySkip?: SkipReason;
  /**
   * The hash on the artifact this task last wrote, or null where it has written
   * none. A builder that offers none is never deduped. No retained task offers
   * one: each outcome's pass judges for itself what is worth writing and says so
   * in its report, so a build that matched what the Project holds would refuse a
   * pass the run itself would have skipped for free.
   */
  currentHash?(env: ServerEnv, projectId: string): Promise<string | null>;
}

export const INPUT_BUILDERS: Readonly<Record<string, TaskInputBuilder>> = {
  [CURATION_TASK]: {
    build: async (env, projectId, now, options) => {
      if (options.dryRun) return options.runId === undefined
        ? (await discoverCurationPreview(env, { projectId, now, group: typeof options.params?.group === 'string' ? options.params.group : undefined })).input
        : buildStoredCurationPreview(env, { projectId, now, runId: options.runId, group: typeof options.params?.group === 'string' ? options.params.group : undefined });
      const key = typeof options.params?.group === 'string' ? options.params.group : (await CURATION_STAGE.head(env.db, projectId, now))?.key;
      return key === undefined ? null : buildCurationInput(env, projectId, key);
    },
    template: () => ({ promptTemplate: curationPrompt('{{group.members}}'), standingRules: null, templateVariants: [] }),
  },
  [EXTRACTION_TASK]: {
    build: (env, projectId, now, options) => buildHandStartLearning(env, projectId, now, options.params ?? {}, options.runId),
    template: () => ({ promptTemplate: learningPrompt('{{session.id}}', { cards: '{{slice.cards}}', more: false, handoff: null }), standingRules: EXTRACTION_RULES, templateVariants: [] }),
  },
  [SEEDING_TASK]: { build: (env, projectId) => buildSeedingInput(env, projectId), template: () => ({ promptTemplate: seedingPrompt(TEMPLATE_REPOSITORY), standingRules: SEEDING_RULES, templateVariants: [] }) },
  [TITLING_TASK]: {
    build: (_env, _projectId, _now, options) => buildTitlingInput(options.params ?? {}),
    template: () => ({ promptTemplate: titlingPrompt('{{session.id}}', 'claim'), standingRules: null, templateVariants: [{ name: 'When a person asks for a fresh title', prompt: titlingPrompt('{{session.id}}', 'owner') }, { name: 'When a session still open has gone on since its title', prompt: titlingPrompt('{{session.id}}', 'refresh') }] }),
  },
  [PLAN_CURATION_TASK]: {
    build: (env, projectId, now) => buildPlanCurationInput(env, projectId, now),
    emptySkip: 'no_stale_plans',
    template: () => ({ promptTemplate: planCurationPrompt('{{plans.with_evidence}}'), standingRules: null, templateVariants: [] }),
  },
  [MAP_TASK]: {
    build: (env, projectId, _now, options) => buildMapInput(env, projectId, options),
    template: (patterns) => ({ promptTemplate: mapPrompt(TEMPLATE_REPOSITORY, patterns, false), standingRules: MAP_RULES, templateVariants: [{ name: 'When a person asks to start fresh', prompt: mapPrompt(TEMPLATE_REPOSITORY, patterns, true) }] }),
  },
};

/** The builder for this task, or null for a task the server builds no input for. */
export function inputBuilderFor(task: string): TaskInputBuilder | null {
  return INPUT_BUILDERS[task] ?? null;
}

/** What a decision to dispatch answers once the input is built: the run's material, or that the Project has not moved. */
type BuiltInput = { unchanged: true } | { unchanged: false; input: TaskInput };

/**
 * Build this task's input and, where the task is deduped, compare it against the
 * artifact the Project holds. A task with no builder answers null; a builder
 * that names no held hash always answers its build.
 */
export async function buildTaskInput(
  env: ServerEnv, task: string, projectId: string, now: number, options: TaskInputOptions = {},
): Promise<BuiltInput | null> {
  const builder = inputBuilderFor(task);
  if (builder === null) return null;
  const [input, held] = await Promise.all([
    builder.build(env, projectId, now, options),
    builder.currentHash === undefined ? Promise.resolve(null) : builder.currentHash(env, projectId),
  ]);
  if (input === null) return null;
  return builder.currentHash !== undefined && held === input.inputHash ? { unchanged: true } : { unchanged: false, input };
}

/**
 * How a run nobody can instruct is recorded.
 *
 * A worker hands its harness the instruction the claim answers, and a harness
 * given an empty prompt ends its turn at once, having called nothing; the
 * Deployment then records a run that reports nothing. That run never reaches a
 * worker: a queued run whose build answers nothing and whose dispatch carried no
 * instruction is ended at the claim, under this error, where the runs page
 * shows it.
 */
export function uninstructedError(task: string): string {
  return `this server has no instructions for a ${task} task`;
}

/**
 * The instruction a claimed run is driven under.
 *
 * A task with a builder is driven by its build alone: a build that answers
 * nothing means what the prompt described is gone — a repository disconnected
 * after the dispatch, a session the dispatch never named — and the instruction
 * the dispatch stored would drive a run about a thing that is not there. Only a
 * task with no builder is driven by what its dispatch carried. Null when there
 * is neither.
 */
export function instructionFor(built: BuiltInput | null, stored: string | null, hasBuilder: boolean): string | null {
  const instruction = built !== null && !built.unchanged ? built.input.instruction : hasBuilder ? null : stored;
  return instruction === null || instruction.trim() === '' ? null : instruction;
}

/** The instructions file a claimed run is handed beside its prompt, or null for a task whose whole instruction is the prompt. */
export function instructionsFileFor(built: BuiltInput | null): string | null {
  return built !== null && !built.unchanged ? built.input.instructions ?? null : null;
}
