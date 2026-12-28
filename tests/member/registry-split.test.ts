import { captureMask } from '@myco/member/capture-credentials.js';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * L4 — the registry splits into Deployment memberships and Project Bindings, and
 * every v1 entry already on disk is upgraded in place.
 *
 * The upgrade is the dangerous part. An exact version check means a bump makes
 * every existing entry fail it, `readRegistryEntry` return null, and capture go
 * silent while `member status --all` shows nothing — which reads as "this machine
 * never joined", the one diagnosis that stops anyone looking for the upgrade.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { deploymentPath, deploymentsDir, migrateRegistry, upgradeMemberTokens, projectsDir, readDeploymentMembership, readRegistryEntry, registryEntryPath, writeDeploymentMembership, writeRegistryEntry, REGISTRY_VERSION, BINDING_FORMAT_VERSION, TOKEN_SCOPED_FIELDS, type RegistryEntry } from '@myco/member/registry.js';
import { ensureMemberDir } from '@myco/member/store.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { memberRig, tempMycoHome } from './helpers/server.js';
import { recordingFetch, runHookWithHookRows as runHook } from './helpers/hooks.js';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
const stderrLines: string[] = [];
const origErr = process.stderr.write.bind(process.stderr);

beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  stderrLines.length = 0;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = ((c: unknown) => { stderrLines.push(String(c)); return true; }) as never;
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  (process.stderr as unknown as { write: unknown }).write = origErr;
});

/** A v1 entry exactly as the shipped member wrote it: the credential lives in the project file. */
function writeV1(root: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  ensureMemberDir(projectsDir(mycoHome), mycoHome);
  const entry = {
    version: 1, projectId: 'proj_1', serverUrl: 'https://s.example', token: 'tok-v1', tokenId: 'mt_v1',
    expiresAt: 9_000, refreshAfter: 8_000, root, machineId: 'm1', joinedAt: 1, updatedAt: 1, ...over,
  };
  fs.writeFileSync(registryEntryPath(root, mycoHome), `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  return entry;
}

const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

describe('registry v1 → v2', () => {
  it('masks the original secret after token conversion, including environment and active credentials', () => {
    const bare = 'a'.repeat(43), env = 'b'.repeat(43), active = 'c'.repeat(43);
    writeV1(path.join(mycoHome, 'repo'), { token: bare });
    upgradeMemberTokens(mycoHome);
    const mask = captureMask(mycoHome, MYCO_TOKENS.run.format(active), { MYCO_MEMBER_TOKEN: MYCO_TOKENS.member.format(env) });
    expect(mask([bare, env, active].join(' '))).toBe(['*'.repeat(43), '*'.repeat(43), '*'.repeat(43)].join(' '));
  });
});

describe('a v1 entry still captures', () => {
  it('delivers a hook\'s event to the server from an entry written before the split, with no join in between', async () => {
    // The whole point of the upgrade. This drives the real hook against the real
    // worker: a machine that captured yesterday on v1 captures today on v2, and the
    // only thing that changed on disk is the layout.
    const rig = await memberRig();
    const root = resolveMemberProjectRoot(process.cwd());
    ensureMemberDir(projectsDir(mycoHome), mycoHome);
    fs.writeFileSync(registryEntryPath(root, mycoHome), `${JSON.stringify({
      version: 1, projectId: 'proj_1', serverUrl: 'https://member-test.invalid', token: rig.token,
      tokenId: rig.tokenId, expiresAt: rig.expiresAt, root, machineId: 'machine_1', joinedAt: 1, updatedAt: 1,
    }, null, 2)}\n`, { mode: 0o600 });
    expect(fs.existsSync(deploymentsDir(mycoHome))).toBe(false);

    const { fetch, requests } = recordingFetch(rig.fetch);
    const result = await runHook('post-tool-use', { session_id: 'sess-v1', tool_name: 'Read', tool_input: { file_path: '/a' } }, { helpers: 'run', fetch, credential: 'registry', symbiont: 'windsurf' });

    expect(result.stderr).not.toContain('no registry entry');
    expect(requests.map((r) => r.path)).toEqual(['/events']);
    expect(rig.rows('events')).toBe(1);
    // And the upgrade happened on the way through, once.
    expect(fs.readdirSync(deploymentsDir(mycoHome)).filter((f) => f.endsWith('.json'))).toHaveLength(1);
    expect(read(registryEntryPath(root, mycoHome)).version).toBe(BINDING_FORMAT_VERSION);
  });
});

describe('registry split', () => {
  const entry = (root: string, over: Partial<RegistryEntry> = {}): RegistryEntry => ({
    version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: 'https://s.example', token: 'tok', tokenId: 'mt_1',
    root, machineId: 'm1', joinedAt: 1, updatedAt: 1, ...over,
  });

  it('drops every field of the replaced token when a new credential lands, through both writers, and keeps them when the token is the same', () => {
    const a = path.join(mycoHome, 'a');
    const stale = { token: 'old', tokenId: 'mt_old', expiresAt: 5_000, refreshAfter: 4_000, refreshTerminal: true, refusedAt: 3_000 };
    writeRegistryEntry(entry(a, stale), { mycoHome });

    writeRegistryEntry(entry(a, { token: 'old', tokenId: undefined }), { mycoHome });
    expect(readRegistryEntry(a, mycoHome)).toMatchObject(stale);

    // `myco member join` with a raw token: nothing but the token is known of it.
    writeRegistryEntry({ version: REGISTRY_VERSION, projectId: 'proj_1', serverUrl: 'https://s.example', token: 'joined', root: a, machineId: 'm1', joinedAt: 2, updatedAt: 2 }, { mycoHome });
    const joined = readDeploymentMembership('https://s.example', mycoHome)!;
    expect(TOKEN_SCOPED_FIELDS.filter((field) => joined[field] !== undefined)).toEqual([]);
    expect(joined.refusedAt).toBeUndefined();

    writeRegistryEntry(entry(a, stale), { mycoHome });
    // `myco login` redeems an invite: a fresh token with its own id and expiry, and no rotation state yet.
    writeDeploymentMembership({ serverUrl: 'https://s.example', token: 'invited', tokenId: 'mt_new', expiresAt: 90_000, machineId: 'm1', joinedAt: 3, updatedAt: 3 }, { mycoHome });
    const invited = readRegistryEntry(a, mycoHome)!;
    expect({ token: invited.token, tokenId: invited.tokenId, expiresAt: invited.expiresAt, refreshAfter: invited.refreshAfter, refreshTerminal: invited.refreshTerminal, refusedAt: invited.refusedAt })
      .toEqual({ token: 'invited', tokenId: 'mt_new', expiresAt: 90_000, refreshAfter: undefined, refreshTerminal: undefined, refusedAt: undefined });
  });

  it('leaves a membership alone when the upgrade re-runs, so a crash inside the binding loop cannot promote an older credential', () => {
    // The upgrade recomputes its winner from whichever v1 files remain. If the newest
    // entry's file has already been rewritten as a binding and an older one has not —
    // the state a crash mid-loop leaves — a second run would otherwise pick the older.
    const roots = [1, 2].map((n) => path.join(mycoHome, `r${n}`));
    writeV1(roots[0], { token: 'newest', updatedAt: 30 });
    writeV1(roots[1], { token: 'older', updatedAt: 10 });
    expect(migrateRegistry(mycoHome).upgraded).toBe(2);
    expect(readDeploymentMembership('https://s.example', mycoHome)!.token).toBe('newest');

    // Put the older entry back at v1, as an interrupted run or an older build would.
    writeV1(roots[1], { token: 'older', updatedAt: 10 });
    migrateRegistry(mycoHome);
    expect(readDeploymentMembership('https://s.example', mycoHome)!.token).toBe('newest');
  });

  it('refuses a binding whose membership records a different Deployment, or that a newer Myco wrote, rather than sending its capture there', () => {
    const root = path.join(mycoHome, 'repo');
    writeRegistryEntry(entry(root), { mycoHome });
    const file = deploymentPath('https://s.example', mycoHome);
    const held = read(file);
    fs.writeFileSync(file, `${JSON.stringify({ ...held, serverUrl: 'https://elsewhere.example' }, null, 2)}\n`, { mode: 0o600 });
    expect(readRegistryEntry(root, mycoHome)).toBeNull();
    // Nor is a connection or a sign-in a newer Myco wrote read as this one's, or rewritten.
    fs.writeFileSync(file, JSON.stringify(held), { mode: 0o600 });
    expect(readRegistryEntry(root, mycoHome)).not.toBeNull();
    for (const at of [registryEntryPath(root, mycoHome), file]) {
      const current = fs.readFileSync(at, 'utf8'), newer = JSON.stringify({ ...JSON.parse(current), version: 99 });
      fs.writeFileSync(at, newer);
      expect(readRegistryEntry(root, mycoHome)).toBeNull();
      expect(fs.readFileSync(at, 'utf8')).toBe(newer);
      fs.writeFileSync(at, current);
    }
  });
});
