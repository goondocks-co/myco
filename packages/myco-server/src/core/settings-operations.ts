import type { QuickJobsChoiceBody } from '@goondocks/myco-shared/settings-contract';
import type { ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { SECRET_SLOTS, SECRET_SLOT_NAMES, secretSlotLabel, type SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import { dropSlotLogin, keepSlotLogin, keyUnlisted, KEY_ON_LIST } from '../db/agents/logins.js';
import { refused } from '../db/index.js';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { ON_THE_LIST } from './agents/logins.js';
import { DECISION_PAGE, type SavedDecisions } from '@goondocks/myco-shared/decision-contract';
import type { DecisionProvider, DecisionUse, DecisionVerdict } from '@goondocks/myco-shared/vocabulary';
import { answerDecision, decisionAgreement, decisionCounts, listDecisions } from '../db/decision/records.js';
import { commit } from '../db/index.js';
import { compareDecisions } from './decision/compare.js';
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
  async decisions({ env, now }: SettingsAdministrator, { use, before }: { use: DecisionUse | null; before: { at: number; id: string } | null }): Promise<SavedDecisions> {
    const [found, today, agreement] = await Promise.all([listDecisions(env.db, { use, before, limit: DECISION_PAGE + 1 }), decisionCounts(env.db, now - 24 * 3_600_000), decisionAgreement(env.db)]);
    const decisions = found.slice(0, DECISION_PAGE), last = decisions.at(-1);
    return { decisions, before: found.length > DECISION_PAGE && last !== undefined ? `${last.at}:${last.id}` : null, today: [...today], agreement: [...agreement] };
  },
  compareDecisions: ({ env, now }: SettingsAdministrator, { provider, before }: { provider: DecisionProvider; before: { at: number; id: string } | null }) => compareDecisions(env, provider, before, now),
  /** What an administrator says of one decision; null takes it back. False where there is no such decision. */
  async answerDecision({ env, memberId, now }: SettingsAdministrator, { id, verdict, pick }: { id: string; verdict: DecisionVerdict | null; pick: number | null }): Promise<boolean> {
    const [answered] = await commit(env.db, answerDecision.bind(id, verdict, pick, verdict === null ? null : memberId, verdict === null ? null : now));
    return answered.results.length === 1;
  },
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

/** The provider a stored key's login belongs to, by its slot. */
const slotProvider = (name: SecretSlotName): string => 
  name === 'single-turn' ? 'own' : Object.values(HARNESS_CREDENTIALS).find(credential => credential.slot === name)?.provider ?? name;
/** Whether nothing but agent work would ever use a key, so it is given on the list alone. */
const agentsAlone = (name: SecretSlotName): boolean => SECRET_SLOTS.find(slot => slot.name === name)?.alsoUsedFor == null;

/** Provider credentials. A stored value is written and never returned: every answer is its description. */
export const secretOperations = {
  /** The fixed slot set rather than whatever happens to be stored, so an absent credential is visibly absent. */
  secrets({ env }: SettingsAdministrator) {
    const store = deploymentSecretStore(env.db, env.wrappingKey);
    return Promise.all(SECRET_SLOT_NAMES.map(async name => ({ name, ...await store.describe(name) })));
  },
  async storeSecret({ env, memberId, now }: SettingsAdministrator, { name, value }: { name: SecretSlotName; value: string }) {
    if (agentsAlone(name)) return { name, refused: ON_THE_LIST };
    const store = deploymentSecretStore(env.db, env.wrappingKey);
    try { await store.put(name, value, memberId, now, [keyUnlisted(name), keepSlotLogin(name, slotProvider(name), secretSlotLabel(name), now, memberId)]); }
    catch (error) {
      if (error instanceof SecretValueError) return { name, refused: error.reason };
      if (refused(error, KEY_ON_LIST)) return { name, refused: ON_THE_LIST };
      throw error;
    }
    await rearmPublication(env);
    return { name, ...await store.describe(name) };
  },
  async deleteSecret({ env, memberId, now }: SettingsAdministrator, { name }: { name: SecretSlotName }): Promise<{ deleted: boolean } | { refused: string; name: SecretSlotName }> {
    let result: { deleted: boolean };
    try { result = await deploymentSecretStore(env.db, env.wrappingKey).delete(name, memberId, now, [keyUnlisted(name), dropSlotLogin(name)]); }
    catch (error) {
      if (refused(error, KEY_ON_LIST)) return { name, refused: ON_THE_LIST };
      throw error;
    }
    await rearmPublication(env);
    return result;
  },
};

export const settingsOperations = { ...taskDocument, ...models, ...embedding };

/** Puts one of the Deployment's leaves back to its built-in value. */
export const settingReset = {
  resetLeaf: ({ env, memberId, now }: SettingsAdministrator, { leaf, revision }: { leaf: string; revision: number }) => writerFor(env).resetLeaf(leaf, memberId, now, revision),
};
