/**
 * Tests for Task 4's new versioned-dir primitives in apply-binary.ts:
 *   - stageBinary      download → verify → rename into versions/<v>/
 *   - pruneVersions    retention floor (never drops current or previous)
 *
 * The failure invariant is the core safety property:
 *   On ANY stageBinary failure (download throws / missing SHA entry /
 *   checksum mismatch): temp cleaned, NOTHING under versions/<v>/, managed
 *   binary untouched.
 *
 * All I/O is hermetic: temp HOME created per-test, no real network, no real
 * binaries.
 */

import { globalFetchDouble } from '../helpers/global-fetch.js';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { vi } from '../helpers/vi-shim.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { stageBinary, pruneVersions, createBinaryUpdateDeps, type StageBinaryDeps } from '@myco/upgrade/apply-binary.js';
import {
  managedBinaryPath,
  versionBinaryPath,
  versionDir,
  versionsDir,
} from '@myco/install/managed-binary.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let tmpHome: string;
const PLATFORM: NodeJS.Platform = 'linux';

const ASSET_NAME = 'myco-linux-x64';
const NEW_BYTES = 'NEW-BINARY-CONTENT-v1.2.3';
const STABLE_BYTES = 'STABLE-BINARY-v1.1.0';
const VERSION = '1.2.3';

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function makeSumsText(assetName: string, bytes: string): string {
  return `${sha256(bytes)}  ${assetName}\n${sha256('other')}  myco-darwin-arm64\n`;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-binary-test-'));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// stageBinary deps factory
// ---------------------------------------------------------------------------

interface StageRecorder {
  deps: StageBinaryDeps;
}

interface StageOpts {
  /** Bytes written for the asset download. Default NEW_BYTES. */
  assetBytes?: string;
  /** SHA256SUMS text. Default: valid entry for NEW_BYTES. */
  sha256sumsText?: string;
  /** Make the asset download throw. */
  downloadThrows?: boolean;
  /** Whether the verified download runs on this machine. Default true. */
  runs?: boolean;
}

function makeStageRec(opts: StageOpts = {}): StageRecorder {
  const assetBytes = opts.assetBytes ?? NEW_BYTES;
  const sha256sumsText = opts.sha256sumsText ?? makeSumsText(ASSET_NAME, NEW_BYTES);
  const rec: StageRecorder = { deps: undefined as never };

  rec.deps = {
    download: vi.fn(async (url: string, destPath: string) => {
      if (opts.downloadThrows) throw new Error('network blew up');
      if (/SHA256SUMS/i.test(url) || destPath.endsWith('.sha256sums')) {
        fs.writeFileSync(destPath, sha256sumsText);
      } else {
        fs.writeFileSync(destPath, assetBytes);
      }
    }),
    computeSha256: vi.fn(async (filePath: string) => {
      return sha256(fs.readFileSync(filePath, 'utf-8'));
    }),
    // The fixture bytes are not a program; whether one runs is judged in place-binary.test.ts.
    ready: vi.fn(() => (opts.runs === false ? { runs: false as const, detail: 'ended by SIGKILL' } : { runs: true as const })),
  };

  return rec;
}

function baseRefs() {
  return {
    assetUrl: 'https://example.test/releases/myco-linux-x64',
    sha256sumsUrl: 'https://example.test/releases/SHA256SUMS',
    assetName: ASSET_NAME,
    targetVersion: VERSION,
  };
}

// ---------------------------------------------------------------------------
// Pre-populate the stable managed binary
// ---------------------------------------------------------------------------

function writeStableBinary(): string {
  const stablePath = managedBinaryPath(tmpHome, PLATFORM);
  fs.mkdirSync(path.dirname(stablePath), { recursive: true });
  fs.writeFileSync(stablePath, STABLE_BYTES);
  return stablePath;
}

// ===========================================================================
// stageBinary — failure invariants (the core safety property)
// ===========================================================================

describe('stageBinary — the default runnable gate', () => {
  it('refuses a verified download this machine does not run, when no gate is injected', async () => {
    if (process.platform === 'win32') return; // Windows' loader is the judge there; nothing is run
    const rec = makeStageRec();
    delete rec.deps.ready;
    const stablePath = writeStableBinary();
    const result = await stageBinary({ refs: baseRefs(), home: tmpHome, platform: process.platform }, rec.deps);

    expect(result).toMatchObject({ error: expect.stringContaining('does not run on this machine') });
    expect(fs.existsSync(versionDir(tmpHome, process.platform, VERSION))).toBe(false);
    expect(fs.readdirSync(versionsDir(tmpHome, process.platform))).toEqual([]);
    expect(fs.readFileSync(stablePath, 'utf-8')).toBe(STABLE_BYTES);
  });
});

describe('stageBinary — failure invariants', () => {
  const FAILURES: Array<{ name: string; opts: StageOpts }> = [
    {
      name: 'download throws',
      opts: { downloadThrows: true },
    },
    {
      name: 'the verified download does not run on this machine',
      opts: { runs: false },
    },
    {
      name: 'checksum mismatch',
      opts: {
        assetBytes: NEW_BYTES,
        sha256sumsText: `${sha256('TAMPERED-CONTENT')}  ${ASSET_NAME}\n`,
      },
    },
    {
      name: 'missing SHA entry',
      opts: {
        sha256sumsText: `${sha256(NEW_BYTES)}  myco-darwin-arm64\n`,
      },
    },
  ];

  it('does not download the program while its checksums cannot be had', async () => {
    const asked: string[] = [], { deps } = makeStageRec();
    deps.download = async (url) => { asked.push(url); throw new Error('503'); };
    expect(await stageBinary({ refs: baseRefs(), home: tmpHome, platform: PLATFORM }, deps)).toMatchObject({ error: expect.any(String) });
    expect(asked).toEqual([baseRefs().sha256sumsUrl]);
  });

  for (const { name, opts } of FAILURES) {
    it(`preserves the stable binary and clears staging when ${name}`, async () => {
      const stablePath = writeStableBinary();
      const rec = makeStageRec(opts);
      const result = await stageBinary({ refs: baseRefs(), home: tmpHome, platform: PLATFORM }, rec.deps);
      expect(result).toMatchObject({ error: expect.any(String) });
      expect(fs.readdirSync(versionsDir(tmpHome, PLATFORM))).toEqual([]);
      expect(fs.readFileSync(stablePath, 'utf-8')).toBe(STABLE_BYTES);
    });
  }
});

// ===========================================================================
// pruneVersions
// ===========================================================================

describe('pruneVersions', () => {
  /** Write a fake version dir with a dummy binary. */
  function seedVersion(version: string, content = `binary-${version}`): void {
    const vBin = versionBinaryPath(tmpHome, PLATFORM, version);
    fs.mkdirSync(path.dirname(vBin), { recursive: true });
    fs.writeFileSync(vBin, content);
  }

  function listVersionDirs(): string[] {
    const vDir = versionsDir(tmpHome, PLATFORM);
    if (!fs.existsSync(vDir)) return [];
    return fs.readdirSync(vDir).sort();
  }

  it('NEVER prunes current or previous even at keep=1 (floor=2)', () => {
    seedVersion('1.0.0');
    seedVersion('1.1.0');
    seedVersion('1.2.0');
    seedVersion('1.3.0');
    // keep=1 is below the floor of 2; current+previous must survive.
    pruneVersions(tmpHome, PLATFORM, 1, '1.3.0', '1.2.0');
    const remaining = listVersionDirs();
    expect(remaining).toContain('1.3.0');
    expect(remaining).toContain('1.2.0');
  });

  it('leaves non-semver entries in versions/ alone', () => {
    seedVersion('1.0.0');
    seedVersion('1.1.0');
    seedVersion('1.2.0');
    seedVersion('1.3.0');
    // Write a non-semver entry that prune should not touch.
    const vDir = versionsDir(tmpHome, PLATFORM);
    fs.mkdirSync(path.join(vDir, 'not-semver'), { recursive: true });

    pruneVersions(tmpHome, PLATFORM, 2, '1.3.0', '1.2.0');
    // non-semver should still be present.
    expect(listVersionDirs()).toContain('not-semver');
  });

  it('NEVER deletes the running version even when it is an OLDER semver than a staged newer version (rollback scenario)', () => {
    // Simulate rollback: daemon rolled back to 1.2.0 after a bad 1.3.0 upgrade,
    // and a 1.4.0 was staged but not yet adopted. current=1.2.0 is NOT the newest.
    seedVersion('1.0.0');
    seedVersion('1.1.0');
    seedVersion('1.2.0'); // <-- running version after rollback
    seedVersion('1.3.0'); // <-- the bad version
    seedVersion('1.4.0'); // <-- staged newer version not yet adopted
    // keep=3: must keep current (1.2.0), previous (1.1.0 — next below current),
    // and one more from the newest. 1.0.0 should be the only candidate to prune.
    pruneVersions(tmpHome, PLATFORM, 3, '1.2.0');
    const remaining = listVersionDirs();
    // The running version must NEVER be pruned, regardless of semver position.
    expect(remaining).toContain('1.2.0');
  });
});

// ===========================================================================
// download() — byte-cap DoS guard (E1)
//
// Tests exercise the real download() by injecting a fake globalThis.fetch. No
// real network is used. The guard cases run against a small injected cap
// (TEST_CAP) through createBinaryUpdateDeps, so each moves kilobytes, not
// hundreds of megabytes. The production cap is pinned separately against
// DEFAULT_BINARY_UPDATE_DEPS with declared lengths only, which never stream.
// ===========================================================================

const TEST_CAP = 64 * 1024;

/** Build a fake Response whose body is a ReadableStream of `chunks`, counting pulls. */
function fakeResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
): { response: Response; pulls: () => number; canceled: () => boolean } {
  let i = 0;
  let pulled = 0;
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      if (i < chunks.length) {
        controller.enqueue(chunks[i++]);
      } else {
        controller.close();
      }
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 });
  return { response: new Response(stream, { status: 200, headers }), pulls: () => pulled, canceled: () => canceled };
}

describe('download() — byte-cap DoS guard (E1)', () => {
  const capped = createBinaryUpdateDeps({ maxDownloadBytes: TEST_CAP });
  let savedFetch: typeof globalThis.fetch;
  let destPath: string;

  beforeEach(() => {
    savedFetch = globalThis.fetch;
    // Use a per-test temp file inside tmpHome (which is recreated each test by
    // the outer beforeEach/afterEach).
    destPath = path.join(tmpHome, 'dl-test.tmp');
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    // Clean up in case a test left the file.
    try { fs.rmSync(destPath, { force: true }); } catch { /* best-effort */ }
  });

  it('keeps a progressing download alive past its idle deadline and stops an idle read', async () => {
    const idleMs = 250;
    const chunks = 12;
    let produced = 0;
    const deps = createBinaryUpdateDeps({ downloadIdleTimeoutMs: idleMs, fetch: async () => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, idleMs / 10));
        if (produced++ < chunks) controller.enqueue(new Uint8Array([1])); else controller.close();
      },
    }, { highWaterMark: 0 })) });
    await deps.download('https://fixture.invalid/slow', destPath);
    expect(fs.statSync(destPath).size).toBe(chunks);
    const stalled = createBinaryUpdateDeps({ downloadIdleTimeoutMs: idleMs, fetch: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
    })) });
    await expect(stalled.download('https://fixture.invalid/stalled', destPath)).rejects.toThrow();
    expect(fs.existsSync(destPath)).toBe(false);
  });

  it('rejects on a lying Content-Length (small header, large body still caught by streaming counter)', async () => {
    // Content-Length lies small (1 byte) and passes the early check; the body
    // is actually over the cap.
    const halfCap = TEST_CAP / 2 + 1;
    const { response } = fakeResponse(
      [new Uint8Array(halfCap).fill(0xee), new Uint8Array(halfCap).fill(0xff)],
      { 'content-length': '1' },
    );
    globalThis.fetch = globalFetchDouble(mock(async () => response));

    await expect(
      capped.download('https://example.test/asset', destPath),
    ).rejects.toThrow(new RegExp(`exceeded ${TEST_CAP} bytes \\(cap\\)`));

    expect(fs.existsSync(destPath)).toBe(false);
  });
});
