import { parseRunFallback, type RunPayer } from '@goondocks/myco-shared/runner-fleet';
import type { LoginPays } from '@goondocks/myco-shared/agents-list';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { parseExecutionIdentity, type CostProvenance, type RecordedIdentity } from '@goondocks/myco-shared/worker-usage';

const provenanceOf = (value: unknown): CostProvenance | null =>
  value === 'harness_actual' || value === 'harness_estimate' || value === 'model_pricing' || value === 'mixed' || value === 'unavailable' ? value : null;

/** Identity comes from usage; cost provenance comes from the selected cost scalar, with a legacy usage fallback. */
export function runAccounting(raw: unknown, canonicalProvenance?: unknown): { identity: RecordedIdentity; costProvenance: CostProvenance | null } {
  const canonical = provenanceOf(canonicalProvenance);
  if (raw == null) return { identity: { status: 'not_recorded' }, costProvenance: canonical };
  try {
    const data = JSON.parse(String(raw)) as Record<string, unknown>;
    const costProvenance = canonical ?? provenanceOf(data?.costProvenance);
    if (data?.identity === undefined) return { identity: { status: 'not_recorded' }, costProvenance };
    return { identity: parseExecutionIdentity(data.identity), costProvenance };
  } catch {
    return { identity: { status: 'unknown', reason: 'stored_accounting_unreadable' }, costProvenance: canonical };
  }
}

/** What a claim recorded of the login it took, in the columns runs and attempts share. */
export interface PaidRow { runner_payer?: unknown; runner_fallback_reason?: unknown; runner_secret_slot?: unknown; login_name?: unknown; login_pays?: unknown }
const paysOf = (value: unknown): LoginPays => value === 'plan' || value === 'use' ? value : 'unknown';

/** Report only the login the claim recorded, including a recorded stored-key generation on older runs. */
export function recordedRunPayer(includeSignIn: boolean, row: PaidRow): RunPayer | null {
  if (!includeSignIn) return null;
  const { fallbackReason, movedFrom } = parseRunFallback(row.runner_fallback_reason);
  const recorded = { ...(movedFrom === undefined ? {} : { movedFrom }), ...(typeof row.login_name === 'string' ? { login: { name: row.login_name, pays: paysOf(row.login_pays) } } : {}) };
  if (row.runner_payer === 'stored' || typeof row.runner_secret_slot === 'string') return { payer: 'stored', ...recorded };
  if (row.runner_payer !== 'own') return null;
  return { payer: 'own', ...(fallbackReason === 'no_key' || isStoredKeyFailure(fallbackReason) ? { fallbackReason } : {}), ...recorded };
}
