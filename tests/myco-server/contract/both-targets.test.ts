import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { describe, it, expect, afterAll, setSystemTime } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from "../../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { runTick } from '@myco-server-worker/core/tick.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { seededSqlite } from '../helpers/d1.js';
import { schemaFile } from '../helpers/deployment-volume.js';
import { issueMemberToken } from '../helpers/member-token.js';
import { MIN_COMPAT_MEMBER_PROTOCOL, PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL } from '@myco-server-worker/constants.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';

import { blobPost, envelope, memberPost, sqliteEnv } from '../helpers/fixtures.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';

const temporaryRoots: string[] = [];
afterAll(() => { for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true }); });

/** A seeded database on disk, so the self-hosted target runs against a real file rather than memory. */
function seededFile(): { sqlite: Database; blobDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'myco-contract-'));
  temporaryRoots.push(root);
  const sqlite = schemaFile(join(root, 'myco.sqlite'), seededSqlite());
  return { sqlite, blobDir: join(root, 'blobs') };
}

interface Target {
  name: string;
  env: ServerEnv;
  fetch(request: Request): Promise<Response>;
  token(): Promise<string>;
  /** Resolves once every piece of work a request deferred past its answer has settled. */
  settle(): Promise<void>;
}

/**
 * Target W: the hosted adapter WIRING — the mapping, descriptor, and error
 * recognisers a deployed Worker gets — over a relational store and limiter that
 * stand in for the hosted ones, which cannot run in this process.
 */
function cloudflareTarget(outbound?: typeof fetch): Target {
  const e = sqliteEnv();
  const env: ServerEnv = { ...serverEnvFromBindings(e.env as never, e.deferred), ...(outbound === undefined ? {} : { outbound }) };
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  return {
    name: 'cloudflare',
    env,
    fetch: (request) => server.handleRequest(request, env),
    token: async () => (await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now())).token,
    settle: e.deferred.settle,
  };
}

/** Target C: the self-hosted adapter set entire, over a real SQLite file and a real blob directory. */
function selfHostedTarget(outbound?: typeof fetch): Target {
  const { sqlite, blobDir } = seededFile();
  const base = serverEnvFromBunConfig({ sqlite, blobDir });
  const env: ServerEnv = { ...base, ...(outbound === undefined ? {} : { outbound }) };
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  return {
    name: 'self-hosted',
    env,
    settle: base.settle,
    fetch: (request) => server.handleRequest(request, env),
    token: async () => (await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now())).token,
  };
}

const json = async (res: Response) => res.json() as Promise<Record<string, unknown>>;

interface Outcome {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Runs one operation on both targets and returns each outcome. Every assertion
 * below checks the two against each other AND against an absolute expectation, so
 * the suite cannot pass by both targets being broken in the same way.
 */
async function onBoth(operation: (t: Target) => Promise<Response>): Promise<{ w: Outcome; c: Outcome }> {
  const run = async (t: Target): Promise<Outcome> => {
    const res = await operation(t);
    const contentType = res.headers.get('content-type') ?? '';
    return { status: res.status, body: contentType.includes('json') ? await json(res) : {} };
  };
  return { w: await run(W), c: await run(C) };
}

const W = cloudflareTarget();
const C = selfHostedTarget();
const TARGETS: Target[] = [W, C];

/** Asserts both targets produced the same outcome, and that it is the expected one. */
function agreeing({ w, c }: { w: Outcome; c: Outcome }, expected: Outcome): void {
  expect({ cloudflare: w, selfHosted: c }).toEqual({ cloudflare: expected, selfHosted: expected });
}

describe('one server product, two deployment targets', () => {
  it('refuses bytes that do not match the declared digest identically on both, storing nothing', async () => {
    const bytes = utf8('these bytes');
    const wrongKey = await sha256HexOf(utf8('not these bytes'));
    const out = await onBoth(async (t) => t.fetch(blobPost(await t.token(), wrongKey, bytes)));
    agreeing(out, { status: 200, body: { stored: false, code: 'digest_mismatch', final: true, reason: 'digest mismatch' } });
    for (const t of TARGETS) {
      expect({ target: t.name, held: await t.env.blobs.head(`proj_1/${wrongKey}`) }).toEqual({ target: t.name, held: null });
    }
  });

  it('says files cannot be stored from the second failure a minute apart until storing works, and never for what a sender did', async () => {
    const start = Date.now();
    const SECOND = 1_000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE;
    const hosted = sqliteEnv();
    const bucket = hosted.env.BUCKET;
    const put = bucket.put.bind(bucket);
    let failing = true;
    bucket.put = (async (key: string, value: ReadableStream | null, options?: { size?: number }) => {
      if (failing) throw new Error('put: Internal Error (10001)');
      if (value === null || options?.size === undefined) return put(key, value, options);
      // The hosted store takes the declared length alone: one byte more fails the write there and then.
      const kept: Uint8Array[] = [];
      let left = options.size;
      for await (const chunk of value as unknown as AsyncIterable<Uint8Array>) {
        if ((left -= chunk.byteLength) < 0) throw new TypeError('Attempt to write too many bytes through a FixedLengthStream.');
        kept.push(chunk);
      }
      return put(key, new Blob(kept as BlobPart[]).stream() as never, options);
    }) as typeof bucket.put;
    const { sqlite, blobDir } = seededFile();
    const targets = [
      { name: 'cloudflare' as const, env: serverEnvFromBindings(hosted.env as never, hosted.deferred), works: (yes: boolean) => { failing = !yes; } },
      { name: 'bun' as const, env: serverEnvFromBunConfig({ sqlite, blobDir }), works: (yes: boolean) => {
        rmSync(blobDir, { recursive: true, force: true });
        if (!yes) writeFileSync(blobDir, 'not a folder');
      } },
    ];
    try {
      for (const { name, env, works } of targets) {
        const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
        const { token } = await issueMemberToken(env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, start);
        const upload = async (after: number, text = 'a transcript') => {
          setSystemTime(new Date(start + after));
          const bytes = utf8(`${text} for ${name}`);
          return (await server.handleRequest(blobPost(token, await sha256HexOf(bytes), bytes), env)).status;
        };
        const said = async () => (await readSignals(env, Date.now())).items.filter(({ kind }) => kind === 'stored_files_failing');
        const wake = async (after: number) => { setSystemTime(new Date(start + after)); await runTick(env, start + after); return said(); };
        const outage = (since: number, latestAt: number) => [{ kind: 'stored_files_failing' as const, key: '[]', tone: 'bad' as const, affects: 'sessions' as const, stops: true as const, standing: 'needs_person' as const, step: 'restore_file_storage' as const, target: name, reason: expect.any(String), since: start + since, latestAt: start + latestAt }];
        works(false);
        expect([await upload(0), await upload(SECOND), await upload(59 * SECOND)]).toEqual([503, 503, 503]);
        expect(await said()).toEqual([]);
        expect(await upload(MINUTE)).toBe(503);
        expect(await wake(61 * SECOND)).toEqual(outage(0, MINUTE));
        // One file that fits says nothing about the others, which still fail.
        works(true);
        expect(await upload(65 * SECOND, 'a small one')).toBe(200);
        works(false);
        expect(await upload(70 * SECOND)).toBe(503);
        expect(await wake(75 * SECOND)).toEqual(outage(0, MINUTE));
        // Ten quiet minutes and a store that still fails: the wake that tries it is a failure too.
        expect(await wake(12 * MINUTE)).toEqual(outage(0, 12 * MINUTE));
        // A failure too soon after that one to be counted still keeps the quiet ten minutes from passing.
        expect(await upload(12 * MINUTE + 50 * SECOND)).toBe(503);
        works(true);
        expect(await wake(22 * MINUTE + 30 * SECOND)).toEqual(outage(0, 12 * MINUTE));
        // No session is sent, and the next check alone finds that storing works. It leaves no file.
        expect({ name, said: await wake(23 * MINUTE), left: (await env.blobs.list({ limit: 9 })).objects.filter(({ key }) => key.startsWith('checks/')) }).toEqual({ name, said: [], left: [] });

        // Two failures hours apart with no wake between them are two troubles.
        works(false);
        expect([await upload(HOUR, 'later'), await upload(9 * HOUR, 'later')]).toEqual([503, 503]);
        expect(await said()).toEqual([]);
        expect(await upload(9 * HOUR + MINUTE, 'later')).toBe(503);
        expect(await said()).toEqual(outage(9 * HOUR, 9 * HOUR + MINUTE));
        const unread = new Response('five!').body!;
        await expect(env.blobs.put(`proj_1/${'b'.repeat(64)}`, unread, { size: 5 })).rejects.toThrow();
        expect(unread.locked, 'a store that fails before it reads leaves the body as it was').toBe(false);
        // Once told of, it stands until storing works, however long the next failure takes and whether or not a wake came between.
        expect(await upload(9 * HOUR + 40 * MINUTE, 'later')).toBe(503);
        expect(await said()).toEqual(outage(9 * HOUR, 9 * HOUR + 40 * MINUTE));
        works(true);
        expect(await wake(10 * HOUR)).toEqual([]);

        const broken = () => new ReadableStream({ pull(controller) { controller.error(new Error('the sender went away')); } });
        const longer = () => new ReadableStream({ start(controller) { controller.enqueue(utf8('five!')); controller.enqueue(utf8('!')); controller.close(); } });
        for (const [at, body] of [[11, broken()], [12, broken()], [21, longer()], [22, longer()]] as const) {
          setSystemTime(new Date(start + 10 * HOUR + at * MINUTE));
          await env.blobs.put(`proj_1/${'a'.repeat(64)}`, body, { size: 5 }).catch(() => undefined);
        }
        expect({ name, said: await said() }).toEqual({ name, said: [] });
      }
    } finally { setSystemTime(); }
  });

  it('refuses a member outside the protocol window identically on both', async () => {
    const out = await onBoth(async (t) => {
      const request = memberPost(await t.token(), envelope());
      request.headers.set(PROTOCOL_HEADER, String(SERVER_PROTOCOL + 1));
      return t.fetch(request);
    });
    agreeing(out, {
      status: 409,
      body: { error: 'protocol_version_unsupported', server_protocol: SERVER_PROTOCOL, min_compat_member_protocol: MIN_COMPAT_MEMBER_PROTOCOL },
    });
  });

  it('refuses a token carrying no machine identity identically on both', async () => {
    const out = await onBoth(async (t) => {
      const token = (await issueMemberToken(t.env.db, { memberId: 'mem_anon', machineId: null }, Date.now())).token;
      return t.fetch(memberPost(token, envelope()));
    });
    agreeing(out, { status: 200, body: { persisted: false, code: 'no_machine_identity', final: false, reason: 'token has no machine identity' } });
  });

  it('answers an event for a Project neither target has as no Project, identically on both, and creates none', async () => {
    const out = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope(), '/events', { [PROJECT_HEADER]: 'proj_unseen' })));
    for (const t of TARGETS) expect((await t.env.db.prepare("SELECT 1 FROM projects WHERE project_id='proj_unseen'").all()).results).toEqual([]);
    agreeing(out, { status: 200, body: { persisted: false, code: 'no_project', final: false, reason: expect.any(String) } });
  });
});

import { authenticateServerMemberToken } from '@myco-server-worker/auth/tokens.js';
import { authenticateGrant, rotateExternalGrant } from '@myco-server-worker/auth/grants.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { revokeMember } from '@myco-server-worker/auth/members-admin.js';
import { sha256Hex } from '@myco-server-worker/hash.js';

describe('access administration agrees on both stores', () => {
  it('offboards a member in one transaction and rotates a grant atomically, with the same outcomes on each target', async () => {
    const outcomes: Record<string, unknown>[] = [];
    for (const t of TARGETS) {
      const now = Date.now();
      const token = await t.token();
      const credential = (await issueMemberToken(t.env.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now)).token;
      await bootstrapOwnership(t.env.db, 'mem_machine_1', 'mem_machine_1', '0', now);
      const revoked = await revokeMember(t.env.db, 'mem_machine_2', 'mem_machine_1', now);
      const afterRevoke = await authenticateServerMemberToken(t.env.db, await sha256Hex(MYCO_TOKENS.member.digestInput(credential)), now + 1);
      const grant = await issueExternalGrant(t.env.db, { projectId: 'proj_1' }, 'bot', 'mem_machine_1', now);
      const rotated = await rotateExternalGrant(t.env.db, { projectId: 'proj_1' }, grant.id, 'mem_machine_1', now + 1);
      const foreign = await rotateExternalGrant(t.env.db, { projectId: 'proj_2' }, rotated!.id, 'mem_machine_1', now + 2);
      outcomes.push({
        revoked, afterRevoke,
        oldKey: await authenticateGrant(t.env.db, await sha256Hex(grant.key), now + 3),
        newKey: (await authenticateGrant(t.env.db, await sha256Hex(rotated!.key), now + 3))?.projectId,
        foreign,
        stillLive: (await authenticateServerMemberToken(t.env.db, await sha256Hex(MYCO_TOKENS.member.digestInput(token)), now + 1)) !== null,
      });
    }
    expect(outcomes[0]).toEqual({ revoked: { ok: true }, afterRevoke: null, oldKey: null, newKey: 'proj_1', foreign: null, stillLive: true });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
});
