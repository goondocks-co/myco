import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import {
  SERVER_UPDATE_STEPS, serverChannel, targetedStep, updateEligibility, type ServerChannel, type UpdateConflict, type UpdateTarget, type ServerUpdateState,
} from '@goondocks/myco-shared/server-update';
import type { OperatorTarget } from '@goondocks/myco-shared/github-app-setup';
import { SERVER_AUTOMATIC, SERVER_CHANNEL } from '../constants.js';
import { askLook, cancelServerUpdate, observeOperator, readServerUpdates, requestServerUpdate, updateHint } from '../db/server-updates/requests.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import type { ServerAdministrator } from './server-administration.js';
import { SERVER_RELEASE } from './server-release.js';
import { settingsRevisions, settingsSnapshot, settingTexts } from './settings.js';

/** The target the operator's commands name this server by, or null where the platform does not say. */
export const operatorTarget = ({ platform }: Pick<ServerEnv, 'platform'>): OperatorTarget | null =>
  platform === undefined ? null : platform.name === 'bun' ? 'local' : 'cloudflare';

/** What a runner is told of this server: the release it follows when it updates itself, and which command updates the server. A source build has no release to follow. */
export interface ServedAs { release?: string; target?: OperatorTarget }
export function servedAs(env: Pick<ServerEnv, 'platform'>, release = SERVER_RELEASE): ServedAs {
  const target = operatorTarget(env);
  return { ...(release === 'source' ? {} : { release }), ...(target === null ? {} : { target }) };
}

export async function serverUpdatePolicy(db: RelationalStore) {
  const values = await settingTexts(db, [SERVER_AUTOMATIC, SERVER_CHANNEL]);
  const configured = RELEASE_CHANNELS.find(name => values.get(SERVER_CHANNEL) === JSON.stringify(name));
  return { automatic: values.get(SERVER_AUTOMATIC) === 'true', channel: serverChannel(SERVER_RELEASE, configured ?? null) };
}

function conflict(cause: UpdateConflict['cause'], serving: string, requested: string, channel: ServerChannel): UpdateConflict {
  return { error: 'update_conflict', cause, serving, requested, channel };
}

const byHand = async (env: ServerEnv, requested: string): Promise<UpdateConflict> => ({
  ...conflict('manual_update', SERVER_RELEASE, requested, (await serverUpdatePolicy(env.db)).channel),
  nextStep: targetedStep(SERVER_UPDATE_STEPS.manual_update, operatorTarget(env)),
});

/** Asks for an update to `target`, under `id` where the server itself names the request. */
export async function requestUpdate({ env, memberId, now }: ServerAdministrator, target: UpdateTarget, id?: string) {
  if (env.canUpdateServer?.() === false) return byHand(env, target.release);
  const held = await observeOperator(env.db);
  if (!held) return conflict('no_operator', SERVER_RELEASE, target.release, (await serverUpdatePolicy(env.db)).channel);
  const serving = held.servingRelease;
  const channel = serverChannel(serving, held.configuredChannel);
  const refuse = (cause: UpdateConflict['cause']) => conflict(cause, serving, target.release, channel);
  if (SERVER_RELEASE !== 'source' && serving !== SERVER_RELEASE) return refuse('serving_mismatch');
  if (target.channel !== channel) return refuse('wrong_channel');
  const eligibility = updateEligibility(target.release, serving, channel);
  if (eligibility !== 'newer' && eligibility !== 'equal') return refuse(eligibility);
  const receipt = await requestServerUpdate(env.db, memberId, now, target, held, id);
  if (receipt) return receipt;
  const state = (await readServerUpdates(env.db, now)).lastRequest?.state;
  return refuse(state === 'pending' || state === 'accepted' ? 'request_open' : 'observation_changed');
}

export const serverUpdates = {
  async serverUpdate({ env, now }: ServerAdministrator): Promise<ServerUpdateState> {
    const snapshot = await settingsSnapshot(env.db);
    const policy = await serverUpdatePolicy(snapshot);
    const state = await readServerUpdates(env.db, now);
    if (state.newestRelease) {
      const eligibility = updateEligibility(state.newestRelease, SERVER_RELEASE, policy.channel);
      if (eligibility !== 'newer' && eligibility !== 'equal') state.newestRelease = null;
    }
    const target = operatorTarget(env);
    if (state.lastRequest?.nextStep) state.lastRequest.nextStep = targetedStep(state.lastRequest.nextStep, target);
    return { release: SERVER_RELEASE, target, ...policy,
      ...(env.canUpdateServer?.() === false ? { manualUpdate: targetedStep(SERVER_UPDATE_STEPS.manual_update, target) } : {}),
      policyRevision: (await settingsRevisions(snapshot))[SERVER_AUTOMATIC] ?? 0, ...state };
  },
  /** Asks the operator's machine to look for a new release at its next contact. It changes nothing on the server and holds back no update. */
  async requestLook({ env, now }: ServerAdministrator) {
    if (env.canUpdateServer?.() === false) return byHand(env, SERVER_RELEASE);
    return await askLook(env.db, now) ?? conflict('no_operator', SERVER_RELEASE, SERVER_RELEASE, (await serverUpdatePolicy(env.db)).channel);
  },
  requestUpdate: (administrator: ServerAdministrator, target: UpdateTarget) => requestUpdate(administrator, target),
  async cancelUpdate({ env, memberId, now }: ServerAdministrator, id: string) {
    return await cancelServerUpdate(env.db, memberId, now, id)
      ?? conflict('not_pending', SERVER_RELEASE, id, (await serverUpdatePolicy(env.db)).channel);
  },
};

export const memberUpdateHint = (db: RelationalStore, machine: { machineId: string; memberId: string }, now: number) =>
  updateHint(db, machine, now);
