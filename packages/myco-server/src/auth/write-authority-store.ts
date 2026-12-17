import type { RelationalStore } from '../core/adapters.js';
import { boundWriteGuardStore } from '../db/kernel/guarded-store.js';
import { CREDENTIAL_ENDED, credentialWriteAuthority, GRANT_ENDED, grantWriteAuthority } from '../db/auth/write-authority.js';
import { runnerWriteAuthority, runnerWriteRefused, type RunnerExpiry } from '../db/runners/credentials.js';
import { TELEMETRY_KEY_ENDED, telemetryKeyAuthority } from '../db/telemetry/keys.js';
import { refused } from '../db/index.js';
import { TokenRevokedError } from '../telemetry.js';

/** What a tool call's write answers when the grant behind it ended between its authorization and its commit. */
export class GrantEndedError extends Error {
  constructor(readonly grantId: string) {
    super('grant ended');
    this.name = 'GrantEndedError';
  }
}

/** What an export answers when its telemetry key ended between its admission and its commit. */
export class TelemetryKeyEndedError extends Error {
  constructor(readonly keyId: string) {
    super('telemetry key ended');
    this.name = 'TelemetryKeyEndedError';
  }
}

/** What a runner's request answers when its credential stopped carrying authority between its admission and a commit. */
export class RunnerWriteRefused extends Error {
  constructor() { super('runner credential holds no authority'); }
}

interface CredentialWriter { tokenId: string; memberId: string; clock: () => number }
interface GrantWriter { grantId: string; projectId: string; clock: () => number }
interface RunnerWriter { credentialId: string; expiry: RunnerExpiry; clock: () => number }

export function credentialRefusal(error: unknown, tokenId: string): TokenRevokedError | null {
  return refused(error, CREDENTIAL_ENDED) ? new TokenRevokedError(tokenId) : null;
}

/** Every write through this store commits only while the credential and its member still hold. */
export function credentialWriteStore(db: RelationalStore, writer: CredentialWriter): RelationalStore {
  return boundWriteGuardStore(db, () => credentialWriteAuthority.bind(writer.tokenId, writer.memberId, writer.clock()), error => {
    throw credentialRefusal(error, writer.tokenId) ?? error;
  });
}

/** Every write through this store commits only while the grant still holds for its Project. */
export function grantWriteStore(db: RelationalStore, writer: GrantWriter): RelationalStore {
  return boundWriteGuardStore(db, () => grantWriteAuthority.bind(writer.grantId, writer.projectId, writer.clock()), error => {
    if (refused(error, GRANT_ENDED)) throw new GrantEndedError(writer.grantId);
    throw error;
  });
}

/** Every write through this store commits only while the telemetry key still holds. */
export function telemetryWriteStore(db: RelationalStore, { keyId, clock }: { keyId: string; clock: () => number }): RelationalStore {
  return boundWriteGuardStore(db, () => telemetryKeyAuthority.bind(keyId, clock()), error => {
    throw refused(error, TELEMETRY_KEY_ENDED) ? new TelemetryKeyEndedError(keyId) : error;
  });
}

export function runnerWriteRefusal(error: unknown): never {
  throw refused(error, runnerWriteRefused) ? new RunnerWriteRefused() : error;
}

/** Every write through this store commits only while the runner credential still holds, under the expiry its route admitted it with: `lapsed` for a rotation alone. */
export function runnerWriteStore(db: RelationalStore, { credentialId, expiry, clock }: RunnerWriter): RelationalStore {
  return boundWriteGuardStore(db, () => runnerWriteAuthority(credentialId, expiry, clock()), runnerWriteRefusal);
}
