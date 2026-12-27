import { recordHeldPerson, type HeldRepository } from '../db/identity/held-people.js';
import { classify, emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';

/** Records, for an administrator, a person refused a repository whose work their machine keeps, once the refusal is answered. A failure is reported and changes nothing. */
export function noteHeldPerson(env: Pick<ServerEnv, 'db' | 'afterResponse' | 'platform'>, memberId: string, held: HeldRepository, now: number): void {
  env.afterResponse(async () => {
    try { await recordHeldPerson(env.db, memberId, held, now); }
    catch (error) { emit({ kind: 'held_person_unrecorded', memberId, error_class: classify(error, env.platform.classifyError) }); }
  });
}
