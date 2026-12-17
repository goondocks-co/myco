import type { Refusal } from '@goondocks/myco-shared/contract';

export function refusalResponse<Code extends string>(statuses: Record<Code, number>, refusal: Refusal<Code>) {
  const status = statuses[refusal.code];
  return Response.json({ error: status === 400 ? 'bad_request' : refusal.code, reasonCode: refusal.code, reason: refusal.message }, { status });
}
