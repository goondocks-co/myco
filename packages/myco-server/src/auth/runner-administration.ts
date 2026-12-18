import type { RunnerCredentialChoice } from '@goondocks/myco-shared/runner-fleet';
import type { ServerEnv } from '../core/adapters.js';
import { requestRunnerUpdate } from '../core/runner-updates.js';
import { readWorkerFleet } from '../core/worker-contacts.js';
import { sha256Hex } from '../hash.js';
import { readAgentPayers, runnersOffering } from '../read/agent-payers.js';
import { readAgentWorkCheck } from '../read/agent-work-check.js';
import { deviceRequest } from './device.js';
import { controlRunner, registerRunner, renameRunner, setAgentCredentialChoice, setRunnerCredentialChoice, type RunnerControl } from './runners.js';

/** The administrator who manages runners. */
export interface RunnerAdministrator {
  env: ServerEnv;
  memberId: string;
  now: number;
  /** The one runner the request's path names. It throws where the path names none. */
  runnerId: () => string;
}

interface SignInChoice { agent: string; choice: RunnerCredentialChoice }

const control = (transition: RunnerControl) => ({ env, memberId, now, runnerId }: RunnerAdministrator) => controlRunner(env.db, memberId, runnerId(), transition, now);

/** Registers what a pending request asks for: a new runner, or a new credential for the runner `replacing` picks. */
const approval = (replacing: (actor: RunnerAdministrator, requested: string | null) => string | null) => async (actor: RunnerAdministrator, { userCode }: { userCode: string }) => {
  const { env, memberId, now } = actor;
  const request = await deviceRequest(env.db, userCode);
  if (request === null) return { refused: 'invalid_user_code' as const };
  return await registerRunner(env.db, memberId, request.id, await sha256Hex(request.source_ip), now, replacing(actor, request.replacing_runner_id) ?? undefined, env.wrappingKey)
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
  /** The sign-in used for one runner's next runs of an agent. */
  signIn: ({ env, memberId, now, runnerId }: RunnerAdministrator, { agent, choice }: SignInChoice) =>
    setRunnerCredentialChoice(env.db, env.wrappingKey, memberId, runnerId(), agent, choice, now),
  /**
   * The sign-in for one agent on every registered runner that offers it, in one write: every runner changes or none does. A
   * stored key no agent run could use refuses the whole change. Null where a runner moved since it was read.
   */
  async signInEverywhere({ env, memberId, now }: RunnerAdministrator, { agent, choice }: SignInChoice) {
    const offering = runnersOffering(await readWorkerFleet(env.db, { kind: 'unrestricted' }, now, true), agent).map(runner => runner.id);
    return await setAgentCredentialChoice(env.db, env.wrappingKey, memberId, offering, agent, choice, now) ? readAgentPayers(env, now) : null;
  },
  /** Every agent a registered runner offers, who pays for it on each runner, and whether a stored key would work. */
  payers: ({ env, now }: RunnerAdministrator) => readAgentPayers(env, now),
  /** Whether learning from sessions could start now, and on which runner, or what holds it. Starts nothing. */
  workCheck: ({ env, now }: RunnerAdministrator) => readAgentWorkCheck(env, now),
};
