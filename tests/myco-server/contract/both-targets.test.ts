import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * The contract suite: one set of externally observable operations, run against
 * both deployment targets' adapter assemblies.
 *
 * WHAT THIS PROVES. Each operation is declared once and asserted identically on
 * both targets, so a behavior present on one and not the other fails here by name.
 * Independently exercised per target: the adapter assembly each entry point
 * produces, the platform descriptor and its error recognisers, and the blob store —
 * an in-memory one on the hosted side against a real directory on disk on the
 * self-hosted side.
 *
 * WHAT THIS DOES NOT PROVE. The hosted target's relational store and rate limiter
 * are test doubles: neither the hosted database nor its edge limiter can run in
 * this process, so both targets execute the same SQLite engine here. A difference
 * that only the real hosted database would show is therefore invisible to this
 * suite, and is proven instead by the live-edge smoke the release gate (#927) runs
 * against a deployed environment.
 *
 * This is the in-process half of the "one server product, two adapters" claim in
 * `docs/architecture/myco-2.0.md` §3.3.
 */
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { describe, it, expect, afterAll, setSystemTime } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from "../../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readDeploymentStatus } from '@myco-server-worker/core/deployment-status.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { runTick } from '@myco-server-worker/core/tick.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { seededSqlite } from '../helpers/d1.js';
import { schemaFile } from '../helpers/deployment-volume.js';
import { titleReadySessions, titleSession } from '@myco-server-worker/core/titling.js';
import {
  sessions_listSessions as listSessions,
} from '@myco-server-worker/read/catalog/sessions.js';
import { renameProject } from '@myco-server-worker/db/storage/s2a3.js';
import { issueMemberToken } from '../helpers/member-token.js';
import { MAX_BLOB_BYTES, MAX_PROJECTS, MIN_COMPAT_MEMBER_PROTOCOL, PROJECT_HEADER, PROTOCOL_HEADER, SERVER_PROTOCOL, SESSION_END_SETTLE_MS } from '@myco-server-worker/constants.js';
import { MAX_BODY_BYTES } from '@myco-server-worker/ingest/body.js';
import { getRunDetail, listRuns } from '@myco-server-worker/read/runs.js';
import { applyRunUpdate } from '@myco-server-worker/db/runs/change.js';
import { FAILURE_REASON_KEY } from '@myco-server-worker/db/run-context.js';
import { issueExternalGrant, revokeExternalGrant } from '@myco-server-worker/auth/grants.js';
import { externalDefinitions } from '@myco-server-worker/mcp/external.js';
import { PLAN_BODY_CALL } from '@myco-server-worker/mcp/definitions.js';

import { blobPost, envelope, memberPost, sqliteEnv, TEXT_MEDIA_TYPE, uuid } from '../helpers/fixtures.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { getBlob } from '@myco-server-worker/read/blobs.js';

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

/** Capability ids a platform reports as not present, for cross-target comparison. */
const absentIds = (caps: { capability: string; present: boolean }[]): string[] =>
  caps.filter((c) => !c.present).map((c) => c.capability).sort();

describe('one server product, two deployment targets', () => {
  it('serves health without a credential', async () => {
    const out = await onBoth((t) => t.fetch(new Request('https://s/health')));
    expect([out.w.status, out.c.status]).toEqual([200, 200]);
  });

  it('refuses an unauthenticated member route with 401 on both', async () => {
    const out = await onBoth((t) => t.fetch(new Request('https://s/events', { method: 'POST', body: '{}' })));
    agreeing(out, { status: 401, body: { error: 'unauthorized' } });
  });

  it('admits a prompt and projects it identically on both', async () => {
    const out = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope())));
    agreeing(out, { status: 200, body: { persisted: true, projected: true } });
  });

  it('answers a replay as a duplicate identically on both', async () => {
    const tokens = new Map<string, string>();
    for (const t of TARGETS) tokens.set(t.name, await t.token());
    const replay = envelope({ eventId: uuid(41), payload: { promptId: uuid(42), text: 'replay', origin: 'user' } });
    await onBoth((t) => t.fetch(memberPost(tokens.get(t.name)!, replay)));
    const out = await onBoth((t) => t.fetch(memberPost(tokens.get(t.name)!, replay)));
    agreeing(out, { status: 200, body: { persisted: true, duplicate: true } });
  });

  it('refuses an unknown kind by name identically on both', async () => {
    const out = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope({ kind: 'made.up', payload: {} }))));
    agreeing(out, { status: 200, body: { persisted: false, code: 'unknown_kind', final: false, reason: 'unknown kind made.up' } });
  });

  it('refuses an unknown payload field by name identically on both', async () => {
    const out = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope({ eventId: uuid(9), extra: 1 }))));
    agreeing(out, { status: 200, body: { persisted: false, code: 'unknown_field', final: false, reason: 'unknown field extra' } });
  });

  it('stores a blob under its digest identically on both, and holds the bytes under the object its row registers', async () => {
    const bytes = utf8('contract bytes');
    const key = await sha256HexOf(bytes);
    const out = await onBoth(async (t) => t.fetch(blobPost(await t.token(), key, bytes)));
    agreeing(out, { status: 200, body: { stored: true, duplicate: false, key, mediaType: TEXT_MEDIA_TYPE, size: bytes.byteLength } });
    for (const t of TARGETS) {
      const row = await getBlob(t.env.db, { projectId: 'proj_1' }, key);
      expect(row?.objectKey).toStartWith(`proj_1/${key}~`);
      expect({ target: t.name, size: (await t.env.blobs.head(row!.objectKey))?.size ?? null })
        .toEqual({ target: t.name, size: bytes.byteLength });
    }
  });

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
        const said = async () => (await readAttention(env, Date.now())).items.filter(({ kind }) => kind === 'stored_files_failing');
        const wake = async (after: number) => { setSystemTime(new Date(start + after)); await runTick(env, start + after); return said(); };
        const outage = (since: number, latestAt: number) => [{ kind: 'stored_files_failing' as const, tone: 'bad' as const, target: name, reason: expect.any(String), since: start + since, latestAt: start + latestAt }];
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

  it('refuses a blob over the cap by name identically on both', async () => {
    const bytes = utf8('x');
    const key = await sha256HexOf(bytes);
    const out = await onBoth(async (t) => {
      const request = blobPost(await t.token(), key, bytes, TEXT_MEDIA_TYPE);
      const oversized = new Request(request.url, { method: 'POST', headers: request.headers, body: bytes });
      oversized.headers.set('content-length', String(MAX_BLOB_BYTES + 1));
      return t.fetch(oversized);
    });
    agreeing(out, { status: 200, body: { stored: false, code: 'blob_cap', final: true, reason: expect.stringContaining(`the limit is ${MAX_BLOB_BYTES} bytes`) } });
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

  it('refuses an oversized body identically on both, without storing it', async () => {
    const out = await onBoth(async (t) =>
      t.fetch(memberPost(await t.token(), JSON.stringify({ ...envelope(), pad: 'x'.repeat(MAX_BODY_BYTES) }))));
    agreeing(out, { status: 200, body: { persisted: false, code: 'body_cap', final: true, reason: expect.stringContaining(`the limit is ${MAX_BODY_BYTES} bytes`) } });
  });

  it('answers an event for a Project neither target has as no Project, identically on both, and creates none', async () => {
    const out = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope(), '/events', { [PROJECT_HEADER]: 'proj_unseen' })));
    for (const t of TARGETS) expect((await t.env.db.prepare("SELECT 1 FROM projects WHERE project_id='proj_unseen'").all()).results).toEqual([]);
    agreeing(out, { status: 200, body: { persisted: false, code: 'no_project', final: false, reason: expect.any(String) } });
  });

  it('answers an authenticated member on an unmatched path identically on both', async () => {
    const out = await onBoth(async (t) => t.fetch(new Request('https://s/nope', { method: 'POST', headers: memberPost(await t.token(), '{}').headers, body: '{}' })));
    agreeing(out, { status: 401, body: { error: 'unauthorized' } });
  });

  it('names infrastructure it is missing, on both targets', () => {
    // The property `api/status.ts` exists to provide: a deployment that dropped a
    // required binding is NAMED here rather than answering a bare 503 at the first
    // request that happens to touch it.
    const hosted = serverEnvFromBindings({ BUCKET: undefined, SOURCE_LIMIT: {}, TOKEN_LIMIT: {}, MYCO_DB: {} } as never);
    expect(absentIds(hosted.platform.capabilities())).toEqual(['blob-store', 'harness-runtime']);

    const { sqlite } = seededFile();
    expect(absentIds(serverEnvFromBunConfig({ sqlite, blobDir: '' }).platform.capabilities())).toEqual(['blob-store', 'harness-runtime']);
    expect(absentIds(serverEnvFromBunConfig({ sqlite: undefined as never, blobDir: '/fixture/x' }).platform.capabilities())).toEqual(['harness-runtime', 'relational-store']);

    // A handle that cannot answer a query is as missing as no handle at all.
    sqlite.close();
    expect(absentIds(serverEnvFromBunConfig({ sqlite, blobDir: '/fixture/x' }).platform.capabilities())).toEqual(['harness-runtime', 'relational-store']);
  });

  it('states the same capabilities on both targets, with none absent when configured', () => {
    for (const t of TARGETS) {
      const caps = t.env.platform.capabilities();
      // Neither contract target binds a harness runtime; that one capability is absent on both, by the same name.
      expect({ target: t.name, absent: absentIds(caps) }).toEqual({ target: t.name, absent: ['harness-runtime'] });
      // The set is identical across targets, which is what lets one sentence
      // describe either one.
      expect({ target: t.name, ids: caps.map((c) => c.capability).sort() })
        .toEqual({ target: t.name, ids: ['blob-store', 'harness-runtime', 'rate-limiting', 'relational-store'] });
      // Same wording, whichever target is answering.
      expect({ target: t.name, labels: caps.map((c) => c.label).sort() })
        .toEqual({ target: t.name, labels: ['Blob storage', 'Harness runtime', 'Project storage', 'Request rate limiting'] });
    }
    // Each target names its own infrastructure in its own vocabulary.
    expect(W.env.platform.name).not.toBe(C.env.platform.name);
  });

  it('names its own target on the status surface, so the dashboard can advise per target', async () => {
    const said: string[] = [];
    for (const t of TARGETS) {
      said.push((await readDeploymentStatus(t.env, { memberId: 'mem_owner', admin: true, admitted: { kind: 'unrestricted' }, now: Date.now() })).target as string);
    }
    expect(said).toEqual(['cloudflare', 'bun']);
  });

  it('still names its target when the store cannot be questioned', async () => {
    const said: unknown[] = [];
    for (const t of TARGETS) {
      const broken = { ...t.env, db: { prepare: () => { throw new Error('not a database'); } } } as unknown as ServerEnv;
      const { schema, target } = await readDeploymentStatus(broken, { memberId: 'mem_owner', admin: true, admitted: { kind: 'unrestricted' }, now: Date.now() });
      said.push([schema.found, target]);
    }
    expect(said).toEqual([[null, 'cloudflare'], [null, 'bun']]);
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

describe('agent runs read the same on both stores', () => {
  it('stores a failed run\'s code and its worker\'s reason in its context, and reads them back, identically on each target (#1608)', async () => {
    const reason = 'it kept the effort (none) after being set to high';
    const outcomes: unknown[] = [];
    for (const t of TARGETS) {
      await t.env.db.prepare(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_c', 'c', 'built-in', 1, 1)`).run();
      await t.env.db.prepare(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, run_context)
        VALUES ('proj_1', 'run_refused', 'agent_c', 'digest', 'running', 1000, '{"session_id":"s1"}')`).run();
      await applyRunUpdate(t.env.db, { projectId: 'proj_1' }, 'run_refused', { status: 'failed', error: 'profile_unapplied: x', completed_at: 2000 }, undefined, 'model_not_applied', { [FAILURE_REASON_KEY]: reason });
      const detail = await getRunDetail(t.env.db, { projectId: 'proj_1' }, 'run_refused', Date.now(), 'mem_viewer');
      const context = await t.env.db.prepare(`SELECT run_context FROM agent_runs WHERE id = 'run_refused'`).first<{ run_context: string }>();
      outcomes.push({ code: detail?.run.errorCode, reason: detail?.run.errorReason, context: JSON.parse(context!.run_context) });
      await t.env.db.prepare(`DELETE FROM agent_runs WHERE id = 'run_refused'`).run();
    }
    expect(outcomes).toEqual(TARGETS.map(() => ({ code: 'model_not_applied', reason, context: { session_id: 's1', [FAILURE_REASON_KEY]: reason } })));
  });

  it('lists a failed run as failed and opens it with its record and phases, identically on each target', async () => {
    const checkpoints = JSON.stringify({ schemaVersion: 2, harness: 'h', providerConfig: { type: 'openai', apiKey: 'sk-canary' }, phases: { prepare: { name: 'prepare', status: 'completed', updatedAt: 5, turnsUsed: 2 }, write: { status: 'failed', updatedAt: 6, capHit: true, summary: 'ran out of turns' } } });
    const outcomes: unknown[] = [];
    for (const t of TARGETS) {
      await t.env.db.prepare(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_c', 'c', 'built-in', 1, 1)`).run();
      await t.env.db.prepare(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, error, checkpoints, execution_overrides, resume_status, resumable)
        VALUES ('proj_1', 'run_c', 'agent_c', 'digest', 'failed', 1000, 2000, 'boom', ?, '{"provider":{"apiKey":"sk-canary"}}', 'session_expired', 1)`).bind(checkpoints).run();
      // Two calls, so the ordered, bound read of the run's calls runs on each
      // store rather than being asserted empty on both.
      for (const [i, ev] of [['myco_run_sessions', 'material'], ['/runs/report', null]].entries()) {
        await t.env.db.prepare(`INSERT INTO agent_run_events (project_id, run_id, phase_name, event_type, tool_name, outcome, duration_ms, payload, recorded_at)
          VALUES ('proj_1', 'run_c', NULL, 'run_tool', ?, 'success', ?, ?, ?)`)
          .bind(ev[0], (i + 1) * 5, ev[1] === null ? null : JSON.stringify({ op: ev[1] }), 1500 + i).run();
      }
      const listed = await listRuns(t.env.db, { projectId: 'proj_1' }, Date.now(), 'mem_viewer');
      const detail = await getRunDetail(t.env.db, { projectId: 'proj_1' }, 'run_c', Date.now(), 'mem_viewer');
      const foreign = await getRunDetail(t.env.db, { projectId: 'proj_2' }, 'run_c', Date.now(), 'mem_viewer');
      outcomes.push({ listed, detail, foreign, leaks: /sk-canary|providerConfig/.test(JSON.stringify({ listed, detail })) });
    }
    expect(outcomes[0]).toEqual({
      listed: { rows: [{ id: 'run_c', result: 'failed', requested: null, agentId: 'agent_c', task: 'digest', subject: null, status: 'failed', identity: { status: 'not_recorded' }, costProvenance: null, provider: null, model: null, startedAt: 1000, resumedAt: null, completedAt: 2000, tokensUsed: null, costUsd: null, costSource: null, dryRun: false, resumable: true, resumeStatus: 'session_expired', failed: true, queuedAt: null, heldBy: null, waitReason: null, waitingSince: null, taskQueued: null, harness: null, leasedBy: null, worker: null, leaseExpiresAt: null, startedBy: null, targetSessionId: null, skipReason: null, skipReasonCode: null, outcome: { spores: 0, sessions: 0, readsRecorded: false } }], cursor: null },
      detail: {
        outcomeEvidence: null, attempts: [], attemptCount: 0, steps: null, servedPrompts: null,
        source: null, map: null, toolCallCoverage: { total: 2, failed: 0, cursor: null },
        run: { id: 'run_c', result: 'failed', requested: null, agentId: 'agent_c', task: 'digest', subject: null, status: 'failed', identity: { status: 'not_recorded' }, costProvenance: null, provider: null, model: null, startedAt: 1000, resumedAt: null, completedAt: 2000, tokensUsed: null, costUsd: null, costSource: null, dryRun: false, resumable: true, resumeStatus: 'session_expired', failed: true, queuedAt: null, heldBy: null, waitReason: null, waitingSince: null, taskQueued: null, harness: null, leasedBy: null, worker: null, leaseExpiresAt: null, startedBy: null, targetSessionId: null, skipReason: null, skipReasonCode: null, instruction: null, instructions: null, sessionRef: null, actualCostUsd: null, estimatedCostUsd: null, reasoningLevel: null, resumeMode: null, resumeAttempts: 0, error: 'boom', errorCode: 'run_failed', lastRenewedAt: null, errorReason: null, dispatchedBy: null, usageData: null, actionsTaken: null },
        phases: [
          { name: 'prepare', status: 'completed', updatedAt: 5, summary: null, turnsUsed: 2, allowedMaxTurns: null, tokensUsed: null, costUsd: null, costSource: null, capHit: false, semanticCheckBlocked: false, postConditionFailed: false },
          { name: 'write', status: 'failed', updatedAt: 6, summary: 'ran out of turns', turnsUsed: null, allowedMaxTurns: null, tokensUsed: null, costUsd: null, costSource: null, capHit: true, semanticCheckBlocked: false, postConditionFailed: false },
        ],
        toolCalls: [
          { id: 1, status: 'success', tool: 'myco_run_sessions', op: 'material', durationMs: 5, recordedAt: 1500 },
          { id: 2, status: 'success', tool: '/runs/report', op: null, durationMs: 10, recordedAt: 1501 },
        ],
      },
      foreign: null,
      leaks: false,
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
});

describe('archival refuses capture the same on both stores', () => {
  it('answers an ended session\'s titling the same on each target with no runtime bound — the claim spent, no outbound call, the label from its first prompt — and renames its project', async () => {
    const outcomes: unknown[] = [];
    for (const make of [cloudflareTarget, selfHostedTarget]) {
      const sent: string[] = [];
      const outbound = (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push(`${String(input)} ${(init?.headers as Record<string, string> | undefined)?.authorization ?? 'no-credential'}`);
        return new Response('unexpected', { status: 500 });
      }) as unknown as typeof fetch;
      const t = make(outbound);
      const token = await t.token();
      const post = async (over: Record<string, unknown>) => json(await t.fetch(memberPost(token, envelope(over))));
      const scope = { projectId: 'proj_1' };
      const row = async (id: string) => (await listSessions(t.env.db, scope, { sessionId: id })).rows[0];
      // A captured prompt reaches the session's label once the publisher has placed it in the session's document.
      const publish = () => publishDocuments(t.env, Date.now(), { calls: 500, deadline: Date.now() + 60_000, clock: Date.now });
      const settings = async (rows: Array<[string, string]>) => {
        await t.env.db.prepare(`DELETE FROM deployment_settings`).run();
        for (const [leaf, value] of rows) await t.env.db.prepare(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'mem_1')`).bind(leaf, JSON.stringify(value)).run();
      };

      expect((await post({ eventId: uuid(300), sessionId: 'sess_t', kind: 'session.start', payload: { agent: 'claude-code', branch: 'main', startedAt: 1_000 } })).persisted).toBe(true);
      expect((await post({ eventId: uuid(301), sessionId: 'sess_t', payload: { promptId: uuid(310), text: 'Add a retry to the runner\nplease', origin: 'user' } })).persisted).toBe(true);
      await publish();
      const labelBefore = (await row('sess_t'))?.label;
      const beforeEnd = (await titleSession(t.env, { projectId: 'proj_1', sessionId: 'sess_t', now: 5_000, origin: 'https://s' })).outcome;
      expect(await post({ eventId: uuid(302), sessionId: 'sess_t', kind: 'session.end', createdAt: 6_000, payload: { endedAt: 6_000 } })).toEqual({ persisted: true, projected: true });
      await t.settle();
      const settled = (): number => Date.now() + SESSION_END_SETTLE_MS;
      await titleReadySessions({ ...t.env, origin: 'https://s' }, settled());
      const titled = await row('sess_t');
      expect(await post({ eventId: uuid(303), sessionId: 'sess_t', kind: 'session.end', createdAt: 7_000, payload: { endedAt: 7_000 } })).toEqual({ persisted: true, projected: true });
      await t.settle();
      await titleReadySessions({ ...t.env, origin: 'https://s' }, settled());
      const sentAfterSecondEnd = sent.length;

      await settings([]);
      expect((await post({ eventId: uuid(320), sessionId: 'sess_n', kind: 'session.start', payload: { agent: 'codex', startedAt: 1_000 } })).persisted).toBe(true);
      expect((await post({ eventId: uuid(321), sessionId: 'sess_n', payload: { promptId: uuid(330), text: 'No provider here', origin: 'user' } })).persisted).toBe(true);
      await publish();
      expect((await post({ eventId: uuid(322), sessionId: 'sess_n', kind: 'session.end', createdAt: 8_000, payload: { endedAt: 8_000 } })).projected).toBe(true);
      await t.settle();
      await publish();
      await titleReadySessions({ ...t.env, origin: 'https://s' }, settled());
      const unprovided = await row('sess_n');

      const renamed = await renameProject(t.env.db, 'proj_1', 'Myco');
      const absent = await renameProject(t.env.db, 'proj_nobody', 'Nobody');
      // Each settled end request leaves a run for a worker to claim; the Deployment itself runs no harness, so the settings it holds decide nothing here.
      const queued = (await t.env.db.prepare(`SELECT task, status, held_by AS heldBy, dispatched_by AS dispatchedBy FROM agent_runs ORDER BY queued_at, id`).all<Record<string, unknown>>()).results;
      outcomes.push({
        labelBefore, beforeEnd, title: titled?.title, summary: titled?.summary, label: titled?.label, attempted: titled?.titledAt !== null,
        sent, sentAfterSecondEnd, queued, unprovided: { attempted: unprovided?.titledAt !== null, title: unprovided?.title, label: unprovided?.label }, renamed, absent,
      });
    }
    const waiting = { task: 'title-summary', status: 'queued', heldBy: 'worker', dispatchedBy: null };
    const expected = {
      // The label is the first prompt's catalog preview, its whitespace collapsed.
      labelBefore: 'Add a retry to the runner please', beforeEnd: 'already', title: null, summary: null, label: 'Add a retry to the runner please', attempted: true,
      sent: [], sentAfterSecondEnd: 0, queued: [waiting, waiting],
      unprovided: { attempted: true, title: null, label: 'No provider here' }, renamed: 'renamed', absent: 'absent',
    };
    expect({ cloudflare: outcomes[0], selfHosted: outcomes[1] }).toEqual({ cloudflare: expected, selfHosted: expected });
  });

  it('answers the named terminal refusal in the route shape on each target, and restores after unarchive', async () => {
    for (const t of TARGETS) await t.env.db.prepare(`UPDATE projects SET archived_at = 1, archived_by = 'mem_machine_1' WHERE project_id = 'proj_1'`).run();
    const refused = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope({ eventId: uuid(71) }))));
    agreeing(refused, { status: 200, body: { persisted: false, code: 'project_archived', final: false, reason: 'this project is archived on the server; unarchive it from the dashboard to resume capture' } });
    for (const t of TARGETS) await t.env.db.prepare(`UPDATE projects SET archived_at = NULL, archived_by = NULL WHERE project_id = 'proj_1'`).run();
    const restored = await onBoth(async (t) => t.fetch(memberPost(await t.token(), envelope({ eventId: uuid(72) }))));
    agreeing(restored, { status: 200, body: { persisted: true, projected: true } });
  });
});

describe('an External Agent grant reads the same on both stores', () => {
  it('lists its surface, answers a read, records a spore as itself, refuses a write off that surface as a tool that does not exist, and refuses a revoked grant with 401, identically on each target', async () => {
    const keys = new Map<Target, { key: string; id: string }>();
    for (const t of TARGETS) keys.set(t, await issueExternalGrant(t.env.db, { projectId: 'proj_1' }, 'bot', 'mem_machine_1', Date.now()));
    const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) });
    const over = (t: Target, body: string) => new Request('https://s/mcp', { method: 'POST', headers: { authorization: `Bearer ${keys.get(t)!.key}` }, body });
    const listed = await onBoth((t) => t.fetch(over(t, rpc('tools/list'))));
    agreeing(listed, { status: 200, body: JSON.parse(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: externalDefinitions().map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema, annotations: d.annotations })) } })) });
    const read = await onBoth((t) => t.fetch(over(t, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'list' } }))));
    const noPlans = { plans: [], has_more: false, cursor: null, body_call: PLAN_BODY_CALL };
    agreeing(read, { status: 200, body: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(noPlans) }], structuredContent: { result: noPlans } } } });
    // The write the surface serves: the id differs per target, so the agreement
    // read here is what the row says about who wrote it.
    const recorded = new Map<Target, string>();
    for (const t of TARGETS) {
      const res = await t.fetch(over(t, rpc('tools/call', { name: 'myco_spores_write', arguments: { op: 'save', type: 'gotcha', agent_line: 'When using this fixture, retain its evidence.', content: 'the reviewer found it' } })));
      recorded.set(t, ((await res.json()) as any).result.structuredContent.result.id as string);
    }
    const attributed = await Promise.all(TARGETS.map(async (t) => {
      const row = await t.env.db.prepare(`SELECT agent_id, author, session_id FROM spores WHERE id = ?`).bind(recorded.get(t)!).first<{ agent_id: string; author: string; session_id: string | null }>();
      const id = keys.get(t)!.id;
      return { byGrant: row?.agent_id === id && row?.author === id, session: row?.session_id ?? null };
    }));
    expect(attributed).toEqual([{ byGrant: true, session: null }, { byGrant: true, session: null }]);

    const write = await onBoth((t) => t.fetch(over(t, rpc('tools/call', { name: 'myco_spores', arguments: { op: 'consolidate' } }))));
    agreeing(write, { status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Unknown tool: myco_spores', data: { code: 'unknown_tool' } } } });
    const plan = await onBoth((t) => t.fetch(over(t, rpc('tools/call', { name: 'myco_plans', arguments: { op: 'save', content: '# p' } }))));
    agreeing(plan, { status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Unknown tool: myco_plans', data: { code: 'unknown_tool' } } } });
    for (const t of TARGETS) await revokeExternalGrant(t.env.db, { projectId: 'proj_1' }, keys.get(t)!.id, 'mem_machine_1', Date.now());
    const revoked = await onBoth((t) => t.fetch(over(t, rpc('tools/list'))));
    agreeing(revoked, { status: 401, body: { error: 'unauthorized' } });
  });
});
