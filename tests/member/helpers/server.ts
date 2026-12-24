/**
 * The in-process worker as the member tests' server: a migrated bun:sqlite
 * D1, one member token per machine, and a `fetch` with the global signature
 * that the member transport takes by injection. Nothing here opens a socket.
 */
import { allocateOwnedFixture } from '../../support/owned-fixtures.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import worker from '@myco-server-worker/index.js';
import { NO_RUNTIME_CLAIMS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from '../../myco-server/helpers/member-token.js';
import { PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { sqliteEnv, count } from '../../myco-server/helpers/fixtures.js';
import { seedProjects } from '../../myco-server/helpers/projects.js';
import { removeWhenTestsEnd } from '../../support/remove-when-tests-end.js';
import type { BlobSource, BlobStager, MemberEnvelope } from '@myco/member/envelope.js';

export const TEST_PROJECT_ID = 'proj_1';
export const TEST_MACHINE_ID = 'machine_1';

export interface MemberRig {
  env: ReturnType<typeof sqliteEnv>;
  token: string;
  tokenId: string;
  expiresAt: number;
  /** The global-fetch-shaped entry into the worker. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Authenticated member headers at the current protocol. */
  headers: (extra?: Record<string, string>) => Record<string, string>;
  /** POST one envelope to /events as the rig's member; returns the parsed answer. */
  postEvent: (envelope: MemberEnvelope, over?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Upload a staged blob source; returns the parsed answer. */
  uploadBlob: (source: BlobSource) => Promise<Record<string, unknown>>;
  rows: (table: string) => number;
  /** A second member token in the same project under another machine. */
  otherMachine: () => Promise<{ token: string; tokenId: string }>;
  /** Another token of the rig's own member and machine, as a later sign-in gets one. */
  renewedToken: () => Promise<{ token: string; tokenId: string }>;
}

/**
 * A fresh worker environment holding NO credential, and a fetch into it.
 *
 * A sandbox arrives with nothing but a join code, so a rig that has already
 * minted a token cannot show that the exchange is what let it capture.
 */
export function unjoinedRig(): {
  env: ReturnType<typeof sqliteEnv>;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  rows: (table: string) => number;
} {
  const env = sqliteEnv();
  // The edge supplies the source identity header; the member transport never sets it.
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.headers.has('cf-connecting-ip')) return worker.fetch(req, env.env);
    const headers = new Headers(req.headers);
    headers.set('cf-connecting-ip', '1.2.3.4');
    return worker.fetch(new Request(req, { headers }), env.env);
  };
  return { env, fetch: fetchImpl, rows: (table: string) => count(env.sqlite, table) };
}

/** A fresh worker environment with one member of `machine_1` in `proj_1`, or in the Project named, created where the fixture holds none of that id; `rotates: false` mints its credential as an issuer mints one for an environment. */
export async function memberRig(opts: { now?: number; projectId?: string; machineId?: string; rotates?: boolean } = {}): Promise<MemberRig> {
  const env = sqliteEnv();
  const now = opts.now ?? Date.now();
  const projectId = opts.projectId ?? TEST_PROJECT_ID;
  if (env.sqlite.query('SELECT 1 FROM projects WHERE project_id = ?').get(projectId) === null) await seedProjects(env.db, projectId);
  const machineId = opts.machineId ?? TEST_MACHINE_ID;
  const issued = await issueMemberToken(env.db, { memberId: `mem_${machineId}`, machineId }, now, null, NO_RUNTIME_CLAIMS, { rotates: opts.rotates !== false });
  // The edge supplies the source identity header; the member transport never sets it.
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.headers.has('cf-connecting-ip')) return worker.fetch(req, env.env);
    const headers = new Headers(req.headers);
    headers.set('cf-connecting-ip', '1.2.3.4');
    return worker.fetch(new Request(req, { headers }), env.env);
  };
  const headers = (extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${issued.token}`,
    'cf-connecting-ip': '1.2.3.4',
    [PROTOCOL_HEADER]: String(SERVER_PROTOCOL),
    // A credential is Deployment-wide, so the rig names the Project the way the
    // member transport does: on every request.
    [PROJECT_HEADER]: projectId,
    ...extra,
  });
  return {
    env,
    token: issued.token,
    tokenId: issued.tokenId,
    expiresAt: issued.expiresAt,
    fetch,
    headers,
    postEvent: async (envelope, over = {}) => {
      const res = await fetch('https://s/events', { method: 'POST', headers: headers(), body: JSON.stringify({ ...envelope, ...over }) });
      return res.json() as Promise<Record<string, unknown>>;
    },
    uploadBlob: async (source) => {
      const bytes = fs.readFileSync(source.path);
      const res = await fetch(`https://s/blobs/${source.sha256}`, {
        method: 'POST',
        headers: headers({ 'content-type': source.mediaType, 'content-length': String(bytes.byteLength) }),
        body: bytes,
      });
      return res.json() as Promise<Record<string, unknown>>;
    },
    rows: (table) => count(env.sqlite, table),
    renewedToken: () => issueMemberToken(env.db, { memberId: `mem_${machineId}`, machineId }, now),
    otherMachine: () => issueMemberToken(env.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now),
  };
}

/**
 * A server built before #1416, in front of the rig's: while `atQuota` holds, a
 * capture POST (`/events`, `/blobs/…`) is answered the way that server refused
 * a credential past its lifetime byte ceiling — 200, `code: 'quota'`, in the
 * route's shape, with the protocol header. Anything else, and every request
 * once `atQuota` is cleared, reaches the rig's own worker, which never refuses
 * for volume: the Deployment updated in place.
 */
export function olderServerAtQuota(fetch: MemberRig['fetch']): { fetch: MemberRig['fetch']; atQuota: boolean; refused: number } {
  const state = {
    atQuota: true,
    refused: 0,
    fetch: async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const req = new Request(input, init);
      const { pathname } = new URL(req.url);
      const capture = pathname === '/events' ? 'persisted' : pathname.startsWith('/blobs/') ? 'stored' : null;
      if (!state.atQuota || capture === null) return fetch(req);
      state.refused += 1;
      return Response.json({ [capture]: false, code: 'quota', reason: 'token write quota exceeded' }, { headers: { [PROTOCOL_HEADER]: String(SERVER_PROTOCOL) } });
    },
  };
  return state;
}

/** A blob stager over a temp directory: bytes land in `<dir>/<sha256>`. */
export function tempStager(dir: string = removeWhenTestsEnd(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-blobs-')))): { stage: BlobStager; dir: string } {
  const stage: BlobStager = (bytes, mediaType) => {
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const file = path.join(dir, sha256);
    fs.writeFileSync(file, bytes);
    return { path: file, sha256, mediaType, size: bytes.byteLength };
  };
  return { stage, dir };
}

/**
 * A hermetic MYCO_HOME for one test file; the machine id is pre-written so nothing shells out.
 * It is removed when the file's tests are done.
 */
export function tempMycoHome(): string {
  const home = removeWhenTestsEnd(allocateOwnedFixture('myco-member-home-'));
  fs.writeFileSync(path.join(home, 'machine_id'), TEST_MACHINE_ID, 'utf-8');
  return home;
}
