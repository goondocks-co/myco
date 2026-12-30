import { keyDecisionHold } from '@goondocks/myco-shared/vocabulary';
import { grantsExpiringBy } from '../../../auth/grants.js';
import { OUTCOME_LOOKBACK_MS } from '../../../constants.js';
import { unreadableSecrets } from '../../capture-mask.js';
import { quickJobsHold } from '../../completion/configured-provider.js';
import { heldDecisionProviders } from '../../decision/decisions.js';
import { REPAIR_CHANCE_MS, type Declared } from '../contract.js';

/** How far ahead an access key's expiry is announced. */
export const ACCESS_KEY_NOTICE_MS = 7 * 24 * 60 * 60_000;

/** How far ahead a login's end is told of, and how long before it a person is asked for a new one. */
const LOGIN_NOTICE_MS = 30 * 24 * 60 * 60_000;
const LOGIN_STEP_MS = 7 * 24 * 60 * 60_000;

/** Stored keys, logins and the providers they reach. */
export const KEY_SIGNALS: Declared<'unreadable_secrets' | 'quick_jobs_held' | 'decision_provider_held' | 'login_ending' | 'access_key_expiring'> = {
  unreadable_secrets: {
    about: [],
    async check({ env }) {
      const found = await unreadableSecrets(env);
      return found === null ? [] : [{ slots: found.slots, paused: found.paused, action: found.action }];
    },
    affects: 'sessions', tone: 'bad', stops: true,
    step: 'replace_key',
  },
  /** The chosen bundled provider is not one Myco offers, or its key cannot answer. */
  quick_jobs_held: {
    about: [],
    async check({ env }) {
      const hold = await quickJobsHold(env.db, env.wrappingKey, env.platform.name);
      return hold === null ? [] : [{ hold }];
    },
    affects: null, tone: 'warn',
    step: ({ hold }) => hold.reason === 'not_offered' ? 'choose_quick_jobs' : 'replace_key',
  },
  /** Held for a key a person changes, or for a cause Myco asks about again by itself. A removed key is told of for a while only. */
  decision_provider_held: {
    about: ['provider'],
    check: async ({ env, now }) => (await heldDecisionProviders(env))
      .filter(({ reason, since }) => reason !== 'removed' || since === null || now - since <= OUTCOME_LOOKBACK_MS)
      .map(({ provider, reason, answering, since }) => ({ provider, reason, answering, since, needsKey: keyDecisionHold(reason) })),
    affects: null, tone: 'warn',
    repair: { since: ({ needsKey, since }) => needsKey ? null : since, lastsMs: REPAIR_CHANCE_MS },
    step: ({ needsKey }) => needsKey ? 'replace_key' : 'choose_decision_model',
  },
  /** Told a month ahead, and asked of a person in the last week. A sign-in a runner holds itself says no end. */
  login_ending: {
    about: ['loginId'], keeps: ['login', 'endsAt', 'within'],
    async check({ now, work }) {
      const { lists } = await work.selection.judged();
      const entries = [...lists.entries, ...[...lists.own.values()].flat()].filter(({ login }) => login.version !== null);
      return [...new Map(entries.map(({ login }) => [login.id, login])).values()].flatMap(({ id, name, endsAt }) => endsAt === null || endsAt - now > LOGIN_NOTICE_MS ? []
        : [{ loginId: id, login: name, agents: [...new Set(entries.filter(({ login }) => login.id === id).map(({ agent }) => agent))], endsAt,
          within: endsAt <= now ? 'ended' as const : endsAt - now <= LOGIN_STEP_MS ? 'week' as const : 'month' as const }]);
    },
    affects: 'runners', tone: ({ within }) => within === 'month' ? 'info' : 'warn',
    step: ({ within }) => within === 'month' ? null : 'renew_login',
    leave: { worse: ({ endsAt, within }, was) => endsAt !== was.endsAt || within !== was.within },
  },
  access_key_expiring: {
    about: ['grantId', 'projectId'], keeps: ['expiresAt'],
    check: async ({ env, now }) => (await grantsExpiringBy(env.db, now, now + ACCESS_KEY_NOTICE_MS))
      .map(({ id, projectId, label, expiresAt }) => ({ grantId: id, projectId, label, expiresAt })),
    affects: null, tone: 'warn',
    step: 'renew_access_key',
    leave: { worse: ({ expiresAt }, was) => expiresAt !== was.expiresAt },
  },
};
