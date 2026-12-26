import { runStatus } from './vocabulary.js';
import { runnerFallbackWords, storedKeyFailureWords } from './runner-fleet.js';
import { HARNESS_CREDENTIALS } from './harness-providers.js';
import { STORED_KEY_READER_CODES } from './run-diagnostic.js';
import { memberHeaders } from './member-protocol.js';

export function storedRunFailureWords(code: string | null | undefined, agent?: string | null, fallbackQueued = false): string | null {
  const failure = code === STORED_KEY_READER_CODES.out_of_credit ? 'out_of_credit'
    : code === STORED_KEY_READER_CODES.invalid_key ? 'invalid_key' : null;
  const slot = agent == null ? undefined : HARNESS_CREDENTIALS[agent]?.slot ?? undefined;
  if (failure === null) return null;
  return fallbackQueued && slot !== undefined
    ? `${runnerFallbackWords(failure, slot)} This work was queued again.`
    : storedKeyFailureWords(failure, slot, true);
}

/** Consecutive interrupted attempts admitted before automatic work stops. */
export const MAX_CONSECUTIVE_INTERRUPTION_ATTEMPTS = 3;

/** Refusals the run control plane names, in the reader's words. */
export const RUN_CONTROL_REFUSAL_WORDS = {
  no_machine_identity: 'The machine running the task could not be identified.',
  body_cap: 'The task’s request was too large for the server.',
  parse: 'The server refused the task’s request because its format was invalid.',
  refused: 'The server refused the task’s request.',
  invalid_field: 'The server refused a value in the task’s request.',
  field_retired: 'The task sent a field this server no longer accepts.',
  route_retired: 'The task called a route this server no longer serves.',
  run_scope: 'The task is not allowed to make this request.',
  no_run: 'The server could not find the task’s run.',
  project_mismatch: 'The task’s request named a different project.',
  project_archived: 'The task’s project is archived.',
  no_project: 'The server could not find the task’s project.',
} as const;
export type RunControlRefusalCode = keyof typeof RUN_CONTROL_REFUSAL_WORDS;

/** A known run-control refusal code, or null for anything else. */
export function runControlRefusalCode(value: unknown): RunControlRefusalCode | null {
  return typeof value === 'string' && Object.hasOwn(RUN_CONTROL_REFUSAL_WORDS, value) ? value as RunControlRefusalCode : null;
}

/** A server refusal recorded without the request's text. */
export const runControlRefusedError = (code: RunControlRefusalCode): string => `the server refused run control (${code})`;

export class RunControlError extends Error {
  constructor(readonly path: string, detail: string, readonly code: RunControlRefusalCode | null = null, readonly refusalId: string | null = null) {
    super(code === null ? `run control ${path}: ${detail}` : runControlRefusedError(code));
    this.name = 'RunControlError';
  }
}

/** A run-control answer must be a successful object response without a refusal. */
export function runControlResult(status: number, body: unknown, path: string): Record<string, unknown> {
  if (status !== 200 || body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RunControlError(path, `status ${status}`);
  }
  const result = body as Record<string, unknown>;
  if (result.persisted === false) {
    throw new RunControlError(path, 'request refused', runControlRefusalCode(result.code) ?? 'refused',
      typeof result.refusalId === 'string' && /^[a-f0-9-]{36}$/.test(result.refusalId) ? result.refusalId : null);
  }
  return result;
}

export type RunControl = (path: string, payload: unknown, signal: AbortSignal) => Promise<Record<string, unknown>>;

/** Authenticated run control stays on its selected origin and is bounded through the response body. */
export function runControlClient(
  record: { origin: string; token: string; projectId: string },
  fetcher: (input: string, init: RequestInit) => Promise<Response>,
): RunControl {
  const origin = new URL(record.origin).origin;
  return async (path, payload, signal) => {
    const url = new URL(path, origin);
    if (url.origin !== origin) throw new RunControlError(path, 'cross-origin route refused');
    let response: Response;
    let text: string;
    try {
      response = await fetcher(url.href, { method: 'POST', redirect: 'manual', signal,
        headers: { ...memberHeaders(record), 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      text = await response.text();
    } catch (error) {
      throw new RunControlError(path, error instanceof Error ? error.message : String(error));
    }
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* The status classifier rejects a non-JSON answer. */ }
    return runControlResult(response.status, body, path);
  };
}

/** Shared failure descriptions for server answers and dashboard run details. */
export const RUN_FAILURE_WORDS: Readonly<Record<string, string>> = {
  ...RUN_CONTROL_REFUSAL_WORDS,
  machine_did_not_start: 'No machine started the task within a day.',
  cards_wait_expired: 'Its turns were not summarized within a day.',
  machine_unresponsive: 'Its time limit passed, so Myco ended it. Whether its machine stopped is not known.',
  task_start_failed: 'The machine could not start the task.',
  model_not_applied: 'The agent couldn’t use the chosen model.',
  report_without_audit: 'The agent didn’t account for the steps it took, so its work couldn’t be checked.',
  [STORED_KEY_READER_CODES.out_of_credit]: storedKeyFailureWords('out_of_credit', undefined, true),
  [STORED_KEY_READER_CODES.invalid_key]: storedKeyFailureWords('invalid_key', undefined, true),
  agent_out_of_credit: 'The agent’s sign-in ran out of API credit. Check its balance with the provider.',
  agent_invalid_key: 'The provider rejected the agent’s API key. Check the sign-in on the machine that ran it.',
  agent_not_signed_in: 'The agent isn’t signed in on the machine that ran it.',
  agent_rate_limited: 'The agent’s provider limited how often it could ask, so it stopped.',
  agent_model_refused: 'The agent’s model refused to carry on with the task.',
  agent_timed_out: 'The agent ran out of time before it finished.',
  agent_crashed: 'The agent quit unexpectedly before it finished.',
  agent_failed: 'The agent reported an error and stopped.',
  agent_login_in_use: 'An agent from an earlier task may still be using the sign-in on that machine. The sign-in can be used again within an hour.',
  agent_launch_failed: 'The agent couldn’t be started on the machine that ran it.',
  agent_protocol_error: 'The agent answered in a way the machine couldn’t read, so the task stopped.',
  agent_permission_refused: 'The agent was refused a tool the task needs.',
  agent_tools_unlisted: 'The machine couldn’t list the task’s tools for the agent.',
  agent_tools_unused: 'The agent didn’t use Myco’s tools.',
  run_cancelled: 'A member cancelled this run.',
  run_failed: 'The task stopped before it could finish.',
  completion_redirect: 'The model service redirected the request. Myco refuses provider redirects. '
    + 'Check the API base URL in Settings, then try again.',
};

/** What a run an update stopped says, both where it waits to start again and where its work is taken up by a new run. */
export const STOPPED_FOR_UPDATE_WORDS = {
  server: 'Stopped for a server update. The work starts again by itself.',
  machine: 'Stopped to update the machine it ran on. The work starts again by itself.',
} as const;

/** Reader words for recorded interruptions, with machine identity only where the caller may name it. */
export function interruptionWords(code: string | null | undefined, machine: string | null = null, status = 'failed'): string | null {
  const where = machine === null ? '' : ` on ${machine}`;
  switch (code) {
    case 'run_interrupted': return `The work was interrupted${where}. ${status === runStatus.key.skipped ? 'Myco will try again.' : 'Start it again when you are ready.'}`;
    case 'execution_abandoned': return 'The title was interrupted before a result was recorded. Myco will try again.';
    case 'run_interrupted_repeated': return `The work was interrupted three times${machine === null ? ' on a machine whose name is unavailable' : `, most recently on ${machine}`}. Automatic attempts have stopped.`;
    case 'run_stopped_for_update': return STOPPED_FOR_UPDATE_WORDS.server;
    case 'run_stopped_for_machine_update': return STOPPED_FOR_UPDATE_WORDS.machine;
    case 'title_interrupted_repeated': return 'Myco stopped after three attempts at this title.';
    case undefined:
    case null:
    default: return null;
  }
}
