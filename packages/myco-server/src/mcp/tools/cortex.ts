/**
 * `myco_cortex` over the Deployment's project intelligence: the standing
 * instructions a session starts from, the Project's repository map, and the
 * activity of every Project its caller may see.
 *
 * The instructions are the `instructions.template` Settings leaf, which any
 * member edits — static text the Deployment stores and serves, not an artifact
 * a run generates. The answer carries the Project id beside it: an agent that
 * reads its instructions over MCP learns, in the same call, the value it must
 * pass as `project` on a write.
 *
 * A prompt preview answers what the prompt hook would attach for one prompt's
 * text, by the same selection, without a session and without recording
 * anything.
 *
 * The notification and maintenance ops are named in the registry as not yet
 * served; nothing here answers them.
 */
import { renderMap } from '@goondocks/myco-shared/canopy';
import { readCanopyMap } from '../../read/canopy.js';
import type { sessions_listProjects as listProjects } from '../../read/catalog/sessions.js';
import { instructionsTemplate } from '../../core/settings.js';
import { failure } from '../context.js';
import type { ToolInput } from '../validate.js';
import type { ServerEnv } from '../../core/adapters.js';
import type { ToolReader } from '../../auth/operation-handler.js';
import { PROMPT_PREVIEW_MAX_CHARS, previewPromptItems } from '../../core/injection.js';
import { readRecallLeaves } from '../../core/recall.js';
import { settingsWriter } from '../../core/settings.js';
import { ContextTimings } from '../../core/context-timing.js';
import { snake } from '../shape.js';
import { storageContract } from '@goondocks/myco-shared/storage-contract';
import { readStorage } from '../../core/storage-report.js';
import { toolOperation } from '../operation.js';
import { SPORE_MIN_CALIBRATION } from '@goondocks/myco-shared/relevance';

const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The answer when a Deployment holds no template; an empty answer would read as a failure to retrieve one. */
export const NO_INSTRUCTIONS_MESSAGE = 'This Deployment’s owner left its session-start instructions empty. An owner writes them under Settings.';

interface InstructionsResult {
  content: string;
  project_id: string;
  configured: boolean;
}

export async function handleCortexInstructions(_input: ToolInput, { db, key }: Pick<ToolReader, 'db' | 'key'>): Promise<unknown> {
  const template = (await instructionsTemplate(db)).trim();
  return {
    content: template.length === 0 ? NO_INSTRUCTIONS_MESSAGE : template,
    project_id: key.projectId,
    configured: template.length > 0,
  } satisfies InstructionsResult;
}

/** The answer when the Project holds no map yet. */
export const NO_MAP_MESSAGE = 'No repository map yet. A map run writes one once the Project connects its repository.';

interface CanopyMapResult {
  content: string;
  project_id: string;
  generated_at?: number;
  revision?: string;
  repository?: { url: string; branch: string; commit: string };
  is_empty?: true;
  message?: string;
}

/** The Project's repository map, rendered as markdown, with the commit it reflects. */
export async function handleCortexCanopyMap(_input: ToolInput, { db, key }: Pick<ToolReader, 'db' | 'key'>): Promise<unknown> {
  const map = await readCanopyMap(db, key);
  if (map === null) return { content: '', project_id: key.projectId, is_empty: true, message: NO_MAP_MESSAGE } satisfies CanopyMapResult;
  return {
    content: renderMap(map.artifact, map.repository, { includeProvenance: false }),
    project_id: key.projectId,
    generated_at: map.generatedAt,
    revision: map.revision,
    repository: map.repository,
  } satisfies CanopyMapResult;
}

/** Every Project the caller may see with its last activity; `active` when something arrived in the last seven days. */
export const projectsActivity = (projects: Readonly<Awaited<ReturnType<typeof listProjects>>>, now: number) => ({
  projects: projects.map((p) => ({
    id: p.projectId,
    name: p.name,
    session_count: p.sessionCount,
    last_activity_at: p.lastActivityAt,
    active: p.lastActivityAt !== null && now - p.lastActivityAt <= ACTIVE_WINDOW_MS,
  })),
});

/** How full the database is, for an administrator: the answer Settings › Storage shows. */
export const storageToolOperation = toolOperation(storageContract.options, storageContract.answer, {})(async () => ({ input: {} }), (_input, { env, now }: { env: ServerEnv; now: number }) => readStorage(env, now));

/** A valid preview call, named by every preview refusal. */
export const PROMPT_PREVIEW_EXAMPLE = { op: 'prompt_preview', prompt: 'How do we retry a stalled delivery?' };

const round = (n: number): number => Math.round(n * 1000) / 1000;

/** Why matching spores attached nothing: the calibrated spores among the matches, the minimum, and what raises the count. */
function tooFewCalibrated(calibrated: number): { calibrated: number; minimum: number; detail: string } {
  return { calibrated, minimum: SPORE_MIN_CALIBRATION,
    detail: `Nothing attached: ${calibrated} of the ${SPORE_MIN_CALIBRATION} calibrated spores needed matched this prompt. `
      + `Prompt-time memory attaches spores only once ${SPORE_MIN_CALIBRATION} matching spores are calibrated; spores calibrate as the project saves and indexes more of them.` };
}

/**
 * What the prompt hook would attach in this Project for `prompt`: the items in order with the score each was chosen by,
 * the scored spores left out nearest the cut and why, the block's text and how long the selection took. The prompt is
 * masked first, as the hook's is. Nothing is reserved or recorded as delivered.
 */
export async function handleCortexPromptPreview(input: ToolInput, { db, key, now, maskText, semantic }: Pick<ToolReader, 'db' | 'key' | 'now' | 'maskText' | 'semantic'>): Promise<unknown> {
  const prompt = input.prompt;
  if (typeof prompt !== 'string' || prompt.length === 0)
    return failure(`Not previewed: op "prompt_preview" needs prompt, the text of one prompt of at most ${PROMPT_PREVIEW_MAX_CHARS} characters. Next call: myco_cortex ${JSON.stringify(PROMPT_PREVIEW_EXAMPLE)}`);
  if (prompt.length > PROMPT_PREVIEW_MAX_CHARS)
    return failure(`Not previewed: prompt is ${prompt.length} characters; the limit is ${PROMPT_PREVIEW_MAX_CHARS}. Next call: myco_cortex ${JSON.stringify({ op: 'prompt_preview', prompt: `<its first ${PROMPT_PREVIEW_MAX_CHARS} characters>` })}`);
  const [leaves, capabilityOn] = await Promise.all([readRecallLeaves(db), settingsWriter(db).capabilityEnabled(key.projectId, 'cortex')]);
  const masked = await maskText(prompt);
  const timings = new ContextTimings();
  const started = performance.now();
  const preview = await previewPromptItems(db, key, leaves.injection, capabilityOn, { prompt: masked, now }, semantic, timings);
  const tookMs = round(performance.now() - started);
  return {
    project_id: key.projectId,
    recorded: false,
    skipped: preview.skipped,
    attached: preview.attached.map((item, index) => ({ rank: index + 1, kind: item.kind, id: item.id, label: item.label, line: item.text,
      ...(item.score === null ? {} : { mutual_proximity: round(item.score.mp), similarity: round(item.score.similarity) }) })),
    left_out: preview.leftOut.map((item) => ({ id: item.id, reason: item.reason, mutual_proximity: round(item.mp), similarity: round(item.similarity) })),
    cut: preview.cut === null ? null : { probability: round(preview.cut.probability), separation: preview.cut.separation === null ? null : round(preview.cut.separation) },
    context: preview.context,
    counts: snake(preview.counts),
    ...(preview.skipped === 'too_few_calibrated' ? { too_few_calibrated: tooFewCalibrated(preview.counts.sporeCalibrated) } : {}),
    took_ms: tookMs,
    stage_ms: Object.fromEntries(Object.entries(timings.stages()).map(([stage, ms]) => [stage, round(ms)])),
  };
}
