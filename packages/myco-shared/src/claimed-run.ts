/** A job as a claim answers it: what the server hands a runner, written once for both, and how the runner reads it. */
import { LOGIN_KINDS, type JobLogin } from './agents-list.js';
import type { ExecutionProfile } from './execution-profile.js';
import { parseRepositoryCheckoutSpec, type RepositoryCheckoutSpec } from './repository.js';
import { MYCO_TOKENS } from './secret-shapes.js';

export interface ClaimedRun {
  projectId: string;
  id: string;
  task: string;
  instruction: string | null;
  /** The standing rules the runner writes as the run's instructions file; null where the prompt is the whole instruction. */
  instructions: string | null;
  harness: string;
  profile: ExecutionProfile;
  runToken: string;
  attemptId: string;
  credentialEnv: Record<string, string>;
  /** The login the job runs on, for a runner that uses the one a job names. */
  login?: JobLogin;
  /** The source the runner lays out beside the run, and how long that may take. */
  repository?: RepositoryCheckoutSpec;
  preparationTimeoutMs?: number;
  /** The run's own budget, as the server decided it. The runner keeps to it; the server enforces it. */
  timeoutSeconds: number;
  leaseExpiresAt: number;
}

/** What a claim names: a login, none, or one this runner can't read. */
export type NamedLogin = JobLogin | 'unreadable' | undefined;

export function namedLoginOf(value: unknown): NamedLogin {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return 'unreadable';
  const { id, kind } = value as Record<string, unknown>;
  const known = LOGIN_KINDS.find((candidate) => candidate === kind);
  return typeof id === 'string' && id !== '' && known !== undefined ? { id, kind: known } : 'unreadable';
}

/** A claimed run as a runner holds it. Its profile is judged against the harness, which refuses one it can't apply, and its lease is kept by the runner's own clock. */
export type ReadRun = Omit<ClaimedRun, 'login' | 'profile' | 'leaseExpiresAt'> & { login?: NamedLogin; profile?: ExecutionProfile };

const text = (value: unknown): value is string => typeof value === 'string' && value !== '';
const words = (value: unknown): value is Record<string, string> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((each) => typeof each === 'string');

/** Read a claimed run, or name the field that can't be read. Fields this runner does not know are left out. */
export function readClaimedRun(value: unknown): { run: ReadRun } | { unreadable: string } {
  if (value === null || typeof value !== 'object') return { unreadable: 'run' };
  const run = value as Partial<Record<keyof ClaimedRun, unknown>>;
  const { projectId, id, task, harness, attemptId, runToken, credentialEnv, timeoutSeconds, preparationTimeoutMs } = run;
  const instruction = run.instruction, instructions = run.instructions ?? null;
  if (!text(projectId)) return { unreadable: 'projectId' };
  if (!text(id)) return { unreadable: 'id' };
  if (!text(task)) return { unreadable: 'task' };
  if (!text(harness)) return { unreadable: 'harness' };
  if (!text(attemptId)) return { unreadable: 'attemptId' };
  if (!text(runToken) || !MYCO_TOKENS.run.pattern.test(runToken)) return { unreadable: 'runToken' };
  if (instruction !== null && typeof instruction !== 'string') return { unreadable: 'instruction' };
  if (instructions !== null && typeof instructions !== 'string') return { unreadable: 'instructions' };
  if (!words(credentialEnv)) return { unreadable: 'credentialEnv' };
  if (typeof timeoutSeconds !== 'number' || !(timeoutSeconds >= 0)) return { unreadable: 'timeoutSeconds' };
  if (preparationTimeoutMs !== undefined && !(Number.isSafeInteger(preparationTimeoutMs) && (preparationTimeoutMs as number) >= 0)) return { unreadable: 'preparationTimeoutMs' };
  let repository: RepositoryCheckoutSpec | undefined;
  try { repository = run.repository === undefined ? undefined : parseRepositoryCheckoutSpec(run.repository); } catch { return { unreadable: 'repository' }; }
  return { run: {
    projectId, id, task, harness, attemptId, runToken, instruction, instructions, credentialEnv, timeoutSeconds,
    profile: run.profile as ExecutionProfile | undefined, login: namedLoginOf(run.login),
    ...(repository === undefined ? {} : { repository }), ...(preparationTimeoutMs === undefined ? {} : { preparationTimeoutMs: preparationTimeoutMs as number }),
  } };
}
