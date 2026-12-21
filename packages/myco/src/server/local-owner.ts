import { setTimeout as delay } from 'node:timers/promises';
import { firstOwnerLinked, setupFirstOwner } from '@goondocks/myco-server/deployment';
import { withNativeStore, type NativeSqlite } from '@goondocks/myco-server/native';
import { LocalVolume } from './local-volume.js';
import { assertRecordServable, LOCAL_SECRET_NAMES, readLocalRecord, readLocalSecrets, type LocalDeploymentPaths } from './local.js';

export interface LocalOwnerLink {
  memberId: string;
  url: string;
  expiresAt: number;
}

/** Issues a first administrator link under stopped-volume ownership; retries replace only its pending link. */
export async function setupLocalOwner(paths: LocalDeploymentPaths, native: NativeSqlite): Promise<LocalOwnerLink> {
  return new LocalVolume(paths).exclusive(async () => {
    const record = readLocalRecord(paths);
    assertRecordServable(record);
    const origin = new URL(record.origin ?? `http://127.0.0.1:${record.port}`).origin;
    const secrets = readLocalSecrets(paths);
    if (LOCAL_SECRET_NAMES.some((name) => !secrets[name])) {
      throw new Error('configure native sign-in with `myco server github-app --target local` before owner setup');
    }
    const link = await withNativeStore(paths.databasePath, { mode: 'transaction', native },
      db => setupFirstOwner(db, Date.now(), 'native schema must match this binary before owner setup. Run myco server update --target local'));
    return { memberId: link.memberId, url: `${origin}/link#${link.key}`, expiresAt: link.expiresAt };
  });
}

/** Shared read ownership coexists with the serving process and refuses volume replacement. */
export async function localOwnerLinked(paths: LocalDeploymentPaths, native?: NativeSqlite): Promise<boolean> {
  return new LocalVolume(paths).reading(() => withNativeStore(paths.databasePath, { mode: 'read', native }, firstOwnerLinked));
}

export const OWNER_LINK_POLL_MS = 5_000;

export interface OwnerLinkWaitDeps {
  /** Native callers use localOwnerLinked; hosted callers use their operator store. */
  linked: () => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/** Wait for proven linking, expiry, cancellation, or the first operator-store failure. */
export async function waitForOwnerLink(expiresAt: number, deps: OwnerLinkWaitDeps): Promise<'linked' | 'expired'> {
  if (!Number.isFinite(expiresAt)) throw new Error('owner link expiry must be finite');
  const now = deps.now ?? Date.now;
  while (true) {
    deps.signal?.throwIfAborted();
    if (await deps.linked()) return 'linked';
    const remaining = expiresAt - now();
    if (remaining <= 0) return 'expired';
    const ms = Math.min(OWNER_LINK_POLL_MS, remaining);
    if (deps.sleep !== undefined) await deps.sleep(ms);
    else await delay(ms, undefined, { signal: deps.signal });
  }
}
