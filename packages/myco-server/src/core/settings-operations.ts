import type { QuickJobsChoiceBody } from '@goondocks/myco-shared/settings-contract';
import type { ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { SECRET_SLOT_NAMES, type SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import { readDecisionState, type DecisionEnv } from './decision/decisions.js';
import { cancelEmbeddingSwitch, estimateEmbeddingSwitch, resumeEmbeddingSwitch, startEmbeddingSwitch, type SwitchEnv } from './embedding/switch.js';
import { SecretValueError, deploymentSecretStore } from './secrets.js';
import { rearmPublication, writerFor, type WriterEnv } from './settings-writer.js';
import type { EmbeddingChoice } from './settings.js';

/** The administrator who changes how the Deployment runs. */
interface SettingsAdministrator { env: WriterEnv & SwitchEnv & DecisionEnv; memberId: string; now: number }
type Revisions = Readonly<Record<string, number>>;

/** Changes to the task overrides document, each against the revision its editor read. */
const taskDocument = {
  repairTasks: ({ env, memberId, now }: SettingsAdministrator, { revision }: { revision: number }) => writerFor(env).repairTaskDocument(memberId, now, revision),
  setTaskTier: ({ env, memberId, now }: SettingsAdministrator, { task, tier, revision }: { task: string; tier: ReasoningTier | null; revision: number }) =>
    writerFor(env).setTaskTier(task, tier, memberId, now, revision),
};

/** Who answers quick jobs and decisions. */
const models = {
  chooseQuickJobs: ({ env, memberId, now }: SettingsAdministrator, { choice, revisions }: { choice: QuickJobsChoiceBody; revisions: Revisions }) =>
    writerFor(env).chooseQuickJobs(choice, memberId, now, revisions),
  decisionState: ({ env, now }: SettingsAdministrator) => readDecisionState(env, now),
};

/** The model search uses: chosen at once where nothing is rebuilt, or moved to by a confirmed switch. */
const embedding = {
  setEmbedding: ({ env, memberId, now }: SettingsAdministrator, { choice, revisions }: { choice: EmbeddingChoice; revisions: Revisions }) =>
    writerFor(env).setEmbedding(choice, memberId, now, revisions),
  startSwitch: ({ env, memberId, now }: SettingsAdministrator, { choice }: { choice: EmbeddingChoice }) => startEmbeddingSwitch(env, choice, memberId, now),
  estimateSwitch: ({ env, now }: SettingsAdministrator, { choice }: { choice: EmbeddingChoice }) => estimateEmbeddingSwitch(env, choice, now),
  cancelSwitch: ({ env }: SettingsAdministrator, { id }: { id: string }) => cancelEmbeddingSwitch(env, id),
  resumeSwitch: ({ env, now }: SettingsAdministrator, { id }: { id: string }) => resumeEmbeddingSwitch(env, id, now),
};

/** Provider credentials. A stored value is written and never returned: every answer is its description. */
export const secretOperations = {
  /** The fixed slot set rather than whatever happens to be stored, so an absent credential is visibly absent. */
  secrets({ env }: SettingsAdministrator) {
    const store = deploymentSecretStore(env.db, env.wrappingKey);
    return Promise.all(SECRET_SLOT_NAMES.map(async name => ({ name, ...await store.describe(name) })));
  },
  async storeSecret({ env, memberId, now }: SettingsAdministrator, { name, value }: { name: SecretSlotName; value: string }) {
    const store = deploymentSecretStore(env.db, env.wrappingKey);
    try { await store.put(name, value, memberId, now); }
    catch (error) {
      if (error instanceof SecretValueError) return { name, refused: error.reason };
      throw error;
    }
    await rearmPublication(env);
    return { name, ...await store.describe(name) };
  },
  async deleteSecret({ env, memberId, now }: SettingsAdministrator, { name }: { name: SecretSlotName }) {
    const result = await deploymentSecretStore(env.db, env.wrappingKey).delete(name, memberId, now);
    await rearmPublication(env);
    return result;
  },
};

export const settingsOperations = { ...taskDocument, ...models, ...embedding };

/** Puts one of the Deployment's leaves back to its built-in value. */
export const settingReset = {
  resetLeaf: ({ env, memberId, now }: SettingsAdministrator, { leaf, revision }: { leaf: string; revision: number }) => writerFor(env).resetLeaf(leaf, memberId, now, revision),
};
