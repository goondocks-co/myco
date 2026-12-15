import type { DecisionProvider, RecordedDecisionHold } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { read, rows, write } from '../index.js';

/** `key_generation` names the stored key the provider was asked with, or is empty for a provider that takes none. */
export interface DecisionHoldRow {
  provider: DecisionProvider; reason: RecordedDecisionHold; key_generation: string; failures: number; since: number; retry_at: number | null;
}

const holds = read<[], DecisionHoldRow>({ name: 'decision.holds', sql: 'SELECT provider,reason,key_generation,failures,since,retry_at FROM decision_provider_holds' });
export const decisionHolds = (db: RelationalStore): Promise<readonly DecisionHoldRow[]> => rows(db, holds.bind());

/**
 * A failure under a key that has since been replaced or removed records nothing. Failures under one key keep the latest
 * retry time any of them asks for, with its reason.
 */
export const recordDecisionFailure = write<[provider: DecisionProvider, reason: RecordedDecisionHold, generation: string, failures: number, now: number, retryAt: number, slot: string]>({
  name: 'decision.recordFailure',
  sql: `INSERT INTO decision_provider_holds(provider,reason,key_generation,failures,since,retry_at)
    SELECT ?1,?2,?3,?4,?5,?6 WHERE ?3='' OR EXISTS(SELECT 1 FROM deployment_secrets WHERE name=?7 AND iv=?3)
    ON CONFLICT(provider) DO UPDATE SET reason=excluded.reason,failures=MAX(excluded.failures,CASE WHEN key_generation=excluded.key_generation THEN failures ELSE 0 END),
      retry_at=excluded.retry_at,key_generation=excluded.key_generation,since=CASE WHEN key_generation=excluded.key_generation THEN since ELSE excluded.since END
      WHERE key_generation<>excluded.key_generation OR retry_at IS NULL OR retry_at<excluded.retry_at`,
});

/** Holds the provider as `removed` where its key is stored; it belongs in the transaction that deletes the key, ahead of the delete. */
export const recordDecisionKeyRemoval = write<[provider: DecisionProvider, slot: string, now: number]>({
  name: 'decision.recordKeyRemoval',
  sql: `INSERT INTO decision_provider_holds(provider,reason,key_generation,failures,since,retry_at)
    SELECT ?1,'removed','',0,?3,NULL WHERE EXISTS(SELECT 1 FROM deployment_secrets WHERE name=?2)
    ON CONFLICT(provider) DO UPDATE SET reason=excluded.reason,key_generation=excluded.key_generation,failures=0,since=excluded.since,retry_at=NULL`,
});

/** Lets one question ask a held provider again: the first to find the hold due moves its retry time to `until`. */
export const claimDecisionRetry = write<[provider: DecisionProvider, generation: string, now: number, until: number], { provider: string }>({
  name: 'decision.claimRetry',
  sql: 'UPDATE decision_provider_holds SET retry_at=?4 WHERE provider=?1 AND key_generation=?2 AND retry_at<=?3 RETURNING provider',
});

/** Ends the hold one question claimed; a failure recorded after the claim keeps it. */
export const clearDecisionHold = write<[provider: DecisionProvider, generation: string, claimedUntil: number]>({
  name: 'decision.clearHold', sql: 'DELETE FROM decision_provider_holds WHERE provider=?1 AND key_generation=?2 AND retry_at=?3',
});
