import type { Ask } from '../setup/prompt.js';
import type { UpdateReason } from '@goondocks/myco-shared/server-update';
import type { RunOptions } from '../server/runner.js';
import type { LifecycleOptions } from '../server/cloudflare-lifecycle.js';
import type { LocalPrepareDeps } from '../server/local-lifecycle.js';
import type { OperatorDatabase } from '../server/cloudflare-operator.js';
import { operatorState, type Binding, type Journal, type OperatorTarget } from '../runtime/operator-state.js';
import type { RunnerWait } from '../runner/update.js';
import type { ReleaseOptions } from './server-release.js';
import { hostedOperator } from './hosted-operator.js';
import { nativeOperator } from './native-operator.js';

export type Opportunity = 'setup' | 'manual' | 'daily' | 'contact' | 'hint' | 'recover';
export type Mode = Opportunity | 'source' | 'rollback' | 'apply';
type CommonOptions = ReleaseOptions & {
  ask?: Ask;
  terminal?: RunOptions['output'];
  /** The hold on the server a person said yes for: no other server is updated or read in its place. */
  confirmed?: Binding;
  runnerWait?: RunnerWait;
  settings: (origin: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  setAutomatic?: (origin: string, body: { proof: string; revision: number; automatic?: false }) => Promise<void>;
};
export type HostedOptions = CommonOptions & LifecycleOptions & { versionId?: string; message?: string; local?: never };
export type NativeOptions = CommonOptions & { local: LocalPrepareDeps; replacement?: string; report?: (line: string) => void; cpuLimit?: never };
export type OperatorOptions = HostedOptions | NativeOptions;
export type Snapshot = Awaited<ReturnType<OperatorDatabase['read']>>;
export type Launch = Pick<Journal, 'program' | 'attempt'> & { replacement?: OperatorTarget };
export type Evidence = {
  owner: string; requestId?: string; generation?: string; release: string; predecessor: string;
  candidate?: string; replacedCandidate?: string; cpuLimit?: boolean; stage: string;
};
export type Change = {
  held: Binding & Pick<Journal, 'attempt' | 'id' | 'servingVersion' | 'servingRelease' | 'release' | 'cpuLimit'>;
  /** Nobody asked for this update: the server's own setting did. */
  automatic: boolean;
  job: Journal | null; receipt?: Evidence; equal: boolean; rollback: boolean;
};
export type Database = Pick<OperatorDatabase, 'read' | 'write' | 'live' | 'confirm' | 'tracked' | 'ended'> & {
  target: OperatorTarget;
  recovery: string;
  manual?: (row: Snapshot | null, binding: Binding | null) => Promise<true | Launch | undefined>;
  serving?: () => Promise<string | undefined>;
  forward?: (receipt?: Evidence) => Promise<'restart' | 'claimed'>;
  resume?: (mode: Mode, row: Snapshot | null) => Promise<{ versionId?: string } | undefined>;
  source?: () => Promise<void>;
  bootstrap?: () => Promise<boolean>;
  activate: (change: Change) => Promise<string | undefined>;
  unchanged: (attempt: string, error?: unknown) => Promise<boolean>;
  beforeChange?: (error: unknown) => boolean;
  notice?: (error: unknown) => string | undefined;
  refusal?: (error: unknown) => UpdateReason | undefined;
};
export type Operator = {
  target: OperatorTarget;
  open?: boolean;
  evidence?: Evidence[];
  reopen?: (row: Snapshot) => void;
  owns?: (receipt: Evidence) => boolean;
  retire?: (owners: string[]) => void;
  connect: () => Promise<Database>;
  allowScript?: boolean;
  memberChanged?: (binding: Binding) => boolean;
  prune: () => void;
};

export function operatorFor(options: OperatorOptions): Operator {
  return options.local ? nativeOperator(options) : hostedOperator(options);
}

export function stateFor(options: OperatorOptions) {
  return operatorState(options.local ? 'local' : 'cloudflare');
}
