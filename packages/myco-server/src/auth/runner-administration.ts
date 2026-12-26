import type { ServerEnv } from '../core/adapters.js';
import { requestRunnerUpdate } from '../core/runner-updates.js';
import { sha256Hex } from '../hash.js';
import { readAgentWorkCheck } from '../read/agent-work-check.js';
import { deviceRequest } from './device.js';
import { controlRunner, declineRunnerName, registerRunner, renameRunner, type RunnerControl } from './runners.js';

/** The administrator who manages runners. */
export interface RunnerAdministrator {
  env: ServerEnv;
  memberId: string;
  now: number;
  /** The one runner the request's path names. It throws where the path names none. */
  runnerId: () => string;
}

const control = (transition: RunnerControl) => ({ env, memberId, now, runnerId }: RunnerAdministrator) => controlRunner(env.db, memberId, runnerId(), transition, now);

/** Registers what a pending request asks for: a new runner, or a new credential for the runner `replacing` picks. Where the administrator declines its name, it registers nothing. */
const approval = (replacing: (actor: RunnerAdministrator, requested: string | null) => string | null) => async (actor: RunnerAdministrator, { userCode, declinesName }: { userCode: string; declinesName?: boolean }) => {
  const { env, memberId, now } = actor;
  const request = await deviceRequest(env.db, userCode);
  if (request === null) return { refused: 'invalid_user_code' as const };
  const source = await sha256Hex(request.source_ip);
  return (declinesName ? await declineRunnerName(env.db, { approver: memberId, request: request.id, source, now })
    : await registerRunner(env.db, memberId, request.id, source, now, replacing(actor, request.replacing_runner_id) ?? undefined))
    ?? { refused: 'approval_refused' as const };
};

/** What an administrator does with the Deployment's runners. Each change names its actor and commits only while they hold that authority. */
export const runnerAdministrationOperations = {
  /**
   * The runner and its first credential, bound to the candidate digest the request carries, commit with the decision. A
   * member request is never approved here.
   */
  approve: approval((_actor, requested) => requested),
  /** A replacement is approved on the existing identity through the same one-time device decision as a registration. */
  recredential: approval(({ runnerId }) => runnerId()),
  pause: control('pause'),
  resume: control('resume'),
  remove: control('remove'),
  rename: ({ env, memberId, now, runnerId }: RunnerAdministrator, { name }: { name: string }) => renameRunner(env.db, memberId, runnerId(), name, now),
  /** An attributed request to check and update at the runner's next idle point. */
  requestUpdate: ({ env, memberId, now, runnerId }: RunnerAdministrator) => requestRunnerUpdate(env.db, memberId, runnerId(), now),
  /** Whether learning from sessions could start now, and on which runner, or what holds it. Starts nothing. */
  workCheck: ({ env, now }: RunnerAdministrator) => readAgentWorkCheck(env, now),
};
