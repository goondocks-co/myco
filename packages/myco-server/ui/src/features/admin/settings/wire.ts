/**
 * The shapes Settings reads, as the server sends them: the Deployment's
 * leaves with what each resolves to, the embedding choices, its provider keys
 * and where titling imported sessions stands.
 *
 * Declared here, with only the shared contract's serializable types imported,
 * since the dashboard cannot import the server's declarations;
 * `tests/myco-server/wire-types/settings.ts` holds each to the server's own
 * under `typecheck:tests`.
 */
import type { EffectiveSetting, EmbeddingChoices, IdleCloseDeadlines, QuickJobs } from '@goondocks/myco-shared/settings-contract';
import type { ModelCatalog } from '@goondocks/myco-shared/execution-profile';
import type { HarnessCredentialKind } from '@goondocks/myco-shared/harness-providers';

/** `GET /api/settings`: one leaf, what is stored for it, and the effective answer of the policy that acts on it. */
export type LeafRow = {
  leaf: string;
  configured: boolean;
  value: unknown;
  updatedAt: number | null;
  updatedBy: string | null;
  /** Retired editable contract: stored values are read-only metadata. */
  retired: boolean;
  /** The effective value, under the name older readers use. */
  effectiveValue: unknown;
  editableValue?: unknown;
  retiredValue?: Record<string, unknown>;
  error?: 'invalid_value';
  remedy?: string;
  repair?: 'reset-leaf' | 'clean-document';
  /** Set on the idle-close leaf: the value configured, the one a rebuild is moving to, and the one learning runs on now. */
  learningDeadlines?: IdleCloseDeadlines;
} & EffectiveSetting;

export interface SettingsAnswer {
  leaves: LeafRow[];
  taskTiers: TaskTierRow[];
  /** Null where the server could not read them. */
  embedding: EmbeddingChoices | null;
  /** Who answers quick jobs now, and the answerers this server offers. */
  quickJobs: QuickJobs;
  /** The models each worker last listed for each harness it offers, newest received first. */
  models?: SettingsModelCatalog[];
}

/** One harness's models as a worker last listed them, and when the server received the list. */
export type SettingsModelCatalog = ModelCatalog & { receivedAt: number };

/** One worker outcome's effective reasoning tier, with the task's name as the catalogue declares it. */
export type TaskTierRow =
  | { task: string; name: string; tier: 'low' | 'default' | 'high'; source: 'task' | 'task-override' }
  | { task: string; name: string; tier: null; source: 'invalid'; error: 'invalid_task_tier'; repair: 'reset-task' | 'reset-leaf'; remedy: string };

/** `GET /api/secrets`: one provider key's slot, described and never shown. */
export interface SecretRow {
  name: string;
  configured: boolean;
  /** False when the stored key will not open under this server's current key: it must be entered again. */
  readable: boolean;
  /** Its first and last characters only, or null when nothing is stored. */
  maskedValue: string | null;
  /** Whether the stored value is a subscription token or an API key; null when nothing readable is stored. */
  kind: HarnessCredentialKind | null;
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface SecretsAnswer {
  secrets: SecretRow[];
}

/** `GET` and `PUT /api/titling-backfill`: titling's policy, what is left to title, and how the trailing day went. */
export interface TitlingBackfillProgress {
  scheduledTasksEnabled: boolean;
  /** The switch "Title imported sessions" reads and writes. */
  backfillEnabled: boolean;
  runsPerDay: number | null;
  intervalSeconds: number;
  /** The provider's rate when a model answers titles directly; null when a runner writes them. */
  directCallsPerMinute: number | null;
  runIn: readonly string[];
  overlap: 'skip' | 'queue';
  enabled: boolean;
  /** True while the title work is first being built from existing sessions; `remaining` and `owed` read null until then. */
  building: boolean;
  remaining: number | null;
  owed: number | null;
  usedToday: number;
  inFlight: number;
  completedToday: number;
  failedToday: number;
  /** What holds the next title while sessions wait for one; null when nothing does. */
  waiting: { reason: 'interval' | 'overlap' | 'ceiling' | 'reserved'; until: number | null } | null;
}
