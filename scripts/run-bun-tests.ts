#!/usr/bin/env node
// @ts-nocheck
// Drives `bun test` in two passes: non-tsx tests (pure Node environment) and
// tsx tests (jsdom via an explicit preload). Honors MYCO_TEST_PROFILE=fast |
// integration to match the former vitest-side configuration.

import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { SaxesParser } from 'saxes';
import { parse as parseYaml } from 'yaml';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Descendants reuse completed preparation only for the same checkout.
const preparedRepo = fs.realpathSync(REPO);
if (process.env.MYCO_PREPARED_REPO !== preparedRepo) {
  // Build preparation uses the caller's environment before test-harness modules load.
  for (const nodeArgs of [
    ['--import', 'tsx', 'packages/myco/scripts/gen-worker-bundle.ts'],
    ['--import', 'tsx', 'packages/myco/scripts/gen-ui-assets.ts'],
  ]) {
    const generated = spawnSync(process.execPath, nodeArgs, { cwd: REPO, env: process.env, stdio: 'inherit' });
    if (generated.error) throw generated.error;
    if (generated.status !== 0) process.exit(generated.status ?? 1);
  }
  process.env.MYCO_PREPARED_REPO = preparedRepo;
}

const { DEFAULT_TEST_TIMEOUT_MS, groupByDuration, parseShard, selectGroup, selectShard } = await import('./test-shards.ts');
const { BUILD_JOB_FILES, HEAVY_AND_SCALE_SUITES } = await import('./ci-scopes.ts');
const { infrastructureRetrySummary, logHasUncarriedError, replaceFileSuites, retryableInfrastructureFaults } = await import('./infrastructure-faults.ts');
const { nodeGroupBudget } = await import('./node-test-durations.ts');
const { redactSecrets } = await import('./redact-secrets.ts');
const { sandboxTestHome } = await import('./test-environment.ts');
const { RUNNER_REMOVED_DASHBOARD_PACKAGES } = await import('./ensure-deps.ts');
const { createTestTempRun, finishTestTempRun } = await import('./test-temp-root.ts');
const { registerTestProcess, stopRegisteredTestProcesses, stopTestProcessGroup, readTestProcessTable, readTestProcessCommands } = await import('./test-process-tree.ts');

// Test modules and test subprocesses share a root created after build preparation.
const PARENT_TMPDIR = os.tmpdir();
const tempRun = createTestTempRun();
const RUN_ROOT = tempRun.root;
const BUNDLE_DIR = path.join(REPO, 'target', 'test-bundles', `node-env-${path.basename(RUN_ROOT)}`);
process.env.MYCO_TEST_RUN_PARENT_TMPDIR = PARENT_TMPDIR;

/** Kills the running group's process tree; null between groups. */
let killActiveGroup: any = null;
let runReportDir: any = null;
let interrupted = false;
let observedFailure = false;
let reportFailurePersistenceError: any = null;
let inspectActiveStreamTails: any = null;
// However the runner exits (the end of the run, a signal, an uncaught error),
// the group it was running dies with it and the root goes.
process.on('exit', () => {
  inspectActiveStreamTails?.();
  try {
    finishTestTempRun(tempRun, () => {
      try { killActiveGroup?.('SIGKILL'); }
      finally {
        try { stopRegisteredTestProcesses(RUN_ROOT); }
        finally { fs.rmSync(BUNDLE_DIR, { recursive: true, force: true }); }
      }
    });
  } finally {
    if (runReportDir) {
      try {
        const outcome = process.exitCode ? (interrupted && !observedFailure ? 'interrupted' : 'failed') : 'success';
        pruneRunReports(path.dirname(runReportDir), runReportDir, outcome);
        publishReportOutcome(runReportDir, outcome);
      } catch (error: any) {
        process.exitCode ||= 1;
        console.error(`[run-bun-tests] FAIL: cannot finalize report lifecycle: ${error.message}`);
        try { publishReportOutcome(runReportDir, 'failed'); }
        catch (statusError: any) { console.error(`[run-bun-tests] FAIL: cannot record failed report: ${statusError.message}`); }
      }
    }
  }
});
for (const [signal, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.on(signal, () => { interrupted = true; process.exit(128 + number); });
}

// Node reads the account home independently of HOME; Bun's userInfo follows HOME.
process.env.MYCO_TEST_REAL_HOME = os.userInfo().homedir;

// Child runtimes receive home and PATH isolation before any preload executes.
sandboxTestHome(RUN_ROOT);

// ---------------------------------------------------------------------------
// Hermetic MYCO_HOME
// ---------------------------------------------------------------------------
// Tests must never touch the real ~/.myco. An unsandboxed write to
// ~/.myco/service/daemon.json points every capture hook on the machine at a
// dead port, and the hooks' capture-critical recovery then restarts the
// production daemon. Every test process spawned by this runner inherits a
// per-run sandbox home instead. An explicitly-set MYCO_HOME is honored so a
// debugging run can still target a fixture home.
if (!process.env.MYCO_HOME) {
  process.env.MYCO_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-test-home-'));
}

// ---------------------------------------------------------------------------
// Hermetic team-home migration scan
// ---------------------------------------------------------------------------
// initTeamSync() runs the team-home migration, which by default sweeps the
// real ~/.myco and ~/.myco-dev (it must, in production). A test that boots
// initTeamSync would otherwise copy + RETIRE the developer's real
// ~/.myco/teams. Neutralise the default scan for the whole run; tests that
// exercise the migration pass explicit legacyHomes. An explicit value is
// honored so a debugging run can target fixture homes.
if (process.env.MYCO_TEAM_LEGACY_HOMES === undefined) {
  process.env.MYCO_TEAM_LEGACY_HOMES = '';
}

// ---------------------------------------------------------------------------
// Hermetic team home (~/.myco-team)
// ---------------------------------------------------------------------------
// The Team Host routing chokepoint reads the machine-global host/attach
// registry (~/.myco-team/hosts) on the daemon's inbound path, so any daemon
// test now transitively reads the developer's real team home. Same hazard
// class as the MYCO_HOME sandbox above — point every test process at a
// per-run sandbox instead. An explicit value is honored so a debugging run
// can target a fixture team home (the registry/routing tests set it per-test).
if (!process.env.MYCO_TEAM_HOME) {
  process.env.MYCO_TEAM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-test-team-home-'));
}

// ---------------------------------------------------------------------------
// Hermetic per-user lock namespace
// ---------------------------------------------------------------------------
// Production locks live in a fixed operating-system-account root so sibling
// processes coordinate even when HOME and TMPDIR differ. Tests receive a
// runner-owned root through a test-only handoff and pass an explicit lock
// namespace dependency into the operations they exercise.
const TEST_PER_USER_LOCKS_ROOT_ENV = 'MYCO_TEST_PER_USER_LOCKS_ROOT';
process.env[TEST_PER_USER_LOCKS_ROOT_ENV] = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-test-locks-'));

// ---------------------------------------------------------------------------
// Watchdog diagnostics
// ---------------------------------------------------------------------------
// Hangs in CI used to be opaque: the runner emitted a single
// `=== bun test (label) ===` line at phase start and then sat silent until
// either the subprocess exited or GitHub Actions killed the job. Recovering
// "which test was running when it hung" meant scrolling through thousands
// of log lines, often impossible mid-run.
//
// The watchdog reports phases with no output or no test progress for
// `QUIET_MS`. A test result or a new test file counts as progress.
//
// Override via env vars to tighten/relax for local debugging:
//   MYCO_RUNNER_QUIET_MS — quiet threshold before a heartbeat is emitted
//   MYCO_RUNNER_HEARTBEAT_INTERVAL_MS — how often to check
const WATCHDOG_QUIET_MS = Number(process.env.MYCO_RUNNER_QUIET_MS ?? 30000);
const WATCHDOG_INTERVAL_MS = Number(process.env.MYCO_RUNNER_HEARTBEAT_INTERVAL_MS ?? 10000);

// Hard phase-kill deadline. The heartbeat above only *logs* a quiet phase; a
// genuinely wedged phase (a rare bun `--isolate` runtime spin — CPU-bound,
// synchronous, with no pending await for a test-side timeout to abort, leaving
// orphaned isolate workers holding test ports) would otherwise sit silent
// until the CI job-level timeout kills the whole job 10+ minutes later. When a
// phase produces NO output for `PHASE_KILL_QUIET_MS`, the runner kills the
// child's entire process group (bash + bun + every isolate worker) and fails
// the phase fast and visibly. This is defense-in-depth: the test-side
// ephemeral-port isolation prevents the collision that triggers most wedges;
// this guarantees that any wedge that slips through fails loudly instead of
// hanging. Generous by default so a slow-but-progressing phase is never
// killed; tune down for local debugging via the env override.
const PHASE_KILL_QUIET_MS = Number(process.env.MYCO_RUNNER_PHASE_KILL_QUIET_MS ?? 180000);

// How many times to re-run a phase that was killed for being wedged. A
// wedge-kill is provably not an assertion failure (no test output, killed by
// the quiet-deadline), and leaves no orphan, so a bounded retry turns the
// non-deterministic bun `--isolate` spin into a reliable green run instead of
// a suite failure. Set to 0 to disable (a wedge then fails the suite at 124).
const WEDGE_RETRIES = Number(process.env.MYCO_RUNNER_WEDGE_RETRIES ?? 3);

// Wall-clock budget for one group, across every attempt including wedge
// retries. A group still running at its deadline has its process tree sampled
// into `<group>.hang.txt`, is killed, and is reported failed with its test
// files; the run continues with the next group. The slowest legitimate group
// in CI, `node env shared tests-myco-server`, takes 244-273s; a CI jsdom shard
// takes up to about 100s, and the unsharded local jsdom group about 135s.
// 600s is more than twice the slowest of them.
const GROUP_BUDGET_MS = Number(process.env.MYCO_RUNNER_GROUP_BUDGET_MS ?? 600000);

// The time the whole run must end by, in epoch milliseconds, when the caller
// has one: CI sets it inside the job's own time limit. A group still running
// then is sampled, killed and named like one over its own budget, and a group
// not yet started is reported failed without running, so the run ends with
// time left for the job's reporting steps and names what was running.
const RUN_DEADLINE_AT_MS = process.env.MYCO_RUNNER_DEADLINE_AT_MS ? Number(process.env.MYCO_RUNNER_DEADLINE_AT_MS) : null;
if (RUN_DEADLINE_AT_MS !== null && !Number.isSafeInteger(RUN_DEADLINE_AT_MS)) {
  throw new Error(`[run-bun-tests] MYCO_RUNNER_DEADLINE_AT_MS must be epoch milliseconds, got ${process.env.MYCO_RUNNER_DEADLINE_AT_MS}`);
}

// Bun's line naming the test file it starts (`##[group]`-prefixed under
// GitHub Actions), and its line reporting one test's result.
const BUN_FILE_HEADER = /^(?:##\[group\]|::group::)?(\S+\.[cm]?[jt]sx?):$/;
const BUN_TEST_RESULT = /^\((?:pass|fail|skip|todo)\) (.+?)(?: \[[\d.]+m?s\])?$/;

/** A group's deadline: its own budget from now, or the run's deadline when that comes first. */
function groupDeadline() {
  const own = Date.now() + GROUP_BUDGET_MS;
  if (RUN_DEADLINE_AT_MS !== null && RUN_DEADLINE_AT_MS < own) {
    return { at: RUN_DEADLINE_AT_MS, budget: `the run's deadline (${new Date(RUN_DEADLINE_AT_MS).toISOString()})` };
  }
  return { at: own, budget: `its ${GROUP_BUDGET_MS}ms group budget` };
}


function resolveBunExecutable() {
  const extensions = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')]
    : [''];
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `bun${extension}`);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
      } catch { /* try the next PATH entry */ }
    }
  }
  throw new Error('[run-bun-tests] Bun executable is not available on the test PATH');
}

const BUN_EXECUTABLE = resolveBunExecutable();
const bunVersionResult = spawnSync(BUN_EXECUTABLE, ['--version'], { encoding: 'utf8' });
const BUN_VERSION = bunVersionResult.stdout?.trim() ?? '';
if (bunVersionResult.error || bunVersionResult.status !== 0 || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(BUN_VERSION)) {
  throw new Error(`[run-bun-tests] cannot read version of ${BUN_EXECUTABLE}: ${bunVersionResult.error?.message ?? bunVersionResult.stderr?.trim() ?? 'invalid output'}`);
}

/** Compare the exact executable used for every test phase with the release pin. */
function warnOnBunVersionSkew() {
  let pinned;
  try {
    pinned = fs.readFileSync(path.join(REPO, '.bun-version'), 'utf-8').trim();
  } catch {
    return; // no pin to compare against
  }
  if (!pinned || pinned === BUN_VERSION) return;
  console.warn(
    `[run-bun-tests] WARNING: running Bun ${BUN_VERSION} (${BUN_EXECUTABLE}), but .bun-version pins ${pinned} — `
    + 'CI and the release binary use the pinned one. Runtime behaviour differs between Bun '
    + 'versions, so a green run here is not proof of a green run there.',
  );
}
warnOnBunVersionSkew();

const FAST_EXCLUDES = [
  'tests/integration/',
  'tests/smoke/',
];
const INTEGRATION_INCLUDES = [
  'tests/integration/',
  'tests/smoke/',
];

const profile = process.env.MYCO_TEST_PROFILE ?? '';
const forwardedArgs = process.argv.slice(2);
// A file listing test files (one per line) restricts the full run's plan to them: the same groups, isolation, shards and
// duration weights CI uses, over fewer files. `npm run check:pr` runs a change's importing tests this way.
const selectionFile = process.env.MYCO_TEST_SELECTION_FILE;
delete process.env.MYCO_TEST_SELECTION_FILE;
const selection = selectionFile === undefined ? null
  : new Set(fs.readFileSync(selectionFile, 'utf8').split('\n').map((line: any) => line.trim()).filter(Boolean));
if (selection !== null && forwardedArgs.some((arg: any) => !arg.startsWith('-'))) {
  throw new Error('[run-bun-tests] MYCO_TEST_SELECTION_FILE selects the files; pass no test targets with it');
}
const inSelection = (file: any) => selection === null || selection.has(file);
// Bound the isolate workers started by one node phase.
const ISOLATED_NODE_CHUNK_SIZE = Number(process.env.MYCO_RUNNER_ISOLATED_CHUNK_SIZE ?? 3);

// Bun's `--isolate` mode pays a large per-file startup cost. These groups
// have been validated to run correctly when imported through one generated
// bundle file, while unlisted groups keep per-file isolation.
const SAFE_NODE_BUNDLE_GROUPS = new Set([
  'tests/canopy',
  'tests/capture',
  'tests/mcp',
  'tests/myco-server',
  'tests/myco-shared',
  'tests/service',
  // 'tests/symbionts' intentionally omitted: installer.test.ts, installer-integration.test.ts,
  // installer-scope.test.ts, installer-invariants.test.ts and others all mutate process.env.HOME
  // and process.env.MYCO_HOME in beforeEach/afterEach. Under bun's default max-concurrency=20,
  // tests from different files can interleave within one shared bun process, creating a race on
  // process.env that produces ~93 spurious failures in the full suite (while passing in isolation
  // or in the scoped `npm test -- tests/symbionts/` run which uses --isolate per file). Each file
  // runs isolated below instead.
  'tests/symbionts/parsers',
  'tests/symbionts/templates',
  'tests/utils',
]);

// These targets pass as their own shared-process Bun run without `--isolate`.
// They are the first-class speed path: one process per clean domain, while
// leak-prone domains keep per-file isolation below.
const NO_ISOLATE_NODE_TARGETS = [
  'tests/canopy',
  'tests/capture',
  'tests/mcp',
  'tests/myco-server',
  'tests/myco-shared',
  'tests/service',
  // 'tests/symbionts' intentionally omitted: see SAFE_NODE_BUNDLE_GROUPS comment above.
  // Root-level symbiont tests run per-file isolated to prevent process.env race conditions.
  'tests/utils',
  // tests/hooks intentionally omitted: response-shape tests depend on
  // process-global manifest capability state and have failed under Linux
  // shared Bun after neighboring hook fixtures mutate globals.
];

// Single-file processes isolate global mocks and retain duration headroom for scale fixtures.
// SQLite and server fixtures use process isolation because Bun's --isolate can spin during teardown.
const SOLO_NODE_FILES = [
  // Scale fixtures reserve one process's duration budget.
  'tests/myco-server/extraction-coverage-budget.test.ts',
  // The RSS fixture runs from a fresh launcher process.
  'tests/server/cloudflare-backup-streaming.test.ts',
];

const SOLO_NODE_REASON_LISTED_FILE = 'listed-solo-node-file';
const SOLO_NODE_REASON_MODULE_MOCK = 'mock.module';

const NO_ISOLATE_NODE_GROUPS = [
  {
    label: 'tests-daemon-root-stable',
    targets: [
      'tests/daemon/machine-id.test.ts',
      'tests/member/subsystem-claim.test.ts',
    ],
  },
];

for (const target of new Set([
  ...SAFE_NODE_BUNDLE_GROUPS,
  ...NO_ISOLATE_NODE_TARGETS,
  ...SOLO_NODE_FILES,
  ...NO_ISOLATE_NODE_GROUPS.flatMap((group: any) => group.targets),
])) {
  if (!fs.existsSync(path.join(REPO, target))) {
    throw new Error(`[run-bun-tests] Configured test target does not exist: ${target}`);
  }
}

const VALUE_FLAGS = new Set([
  '-t',
  '--test-name-pattern',
  '--timeout',
  '--rerun-each',
  '--retry',
  '--bail',
  '--coverage-reporter',
  '--coverage-dir',
  '--reporter',
  '--reporter-outfile',
  '--max-concurrency',
  '--parallel',
  '--parallel-delay',
  '--shard',
]);

function parseForwardedArgs(args: any) {
  const options: any[] = [];
  const targets: any[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') continue;
    if (arg.startsWith('-')) {
      options.push(arg);
      const flag = arg.split('=')[0];
      if (!arg.includes('=') && VALUE_FLAGS.has(flag) && i + 1 < args.length) {
        options.push(args[i + 1]);
        i += 1;
      }
    } else {
      targets.push(arg);
    }
  }

  return { options, targets };
}

function isTestFile(file: any) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function findTests(dir: any, out: any = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findTests(full, out);
    else if (entry.isFile() && isTestFile(entry.name)) out.push(full);
  }
  return out;
}

function findTsxTests(dir: any, out: any = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findTsxTests(full, out);
    else if (entry.isFile() && entry.name.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

function relativeUnique(files: any) {
  return [...new Set(files.map((f: any) => path.relative(REPO, f)))].sort();
}

const testScope = process.env.MYCO_TEST_SCOPE ?? '';
if (!['', 'pr', 'full'].includes(testScope)) throw new Error(`Unknown test scope: ${testScope}; expected pr or full`);
delete process.env.MYCO_TEST_SCOPE;
delete process.env.MYCO_TIMING_GATES;
delete process.env.MYCO_TEST_HEADROOM;

// A file a shard does not run in this CI scope: the build job owns it, or the full run does.
function leftToAnotherCiJob(file: any) {
  if (testScope === '') return false;
  return BUILD_JOB_FILES.includes(file) || (testScope === 'pr' && HEAVY_AND_SCALE_SUITES.includes(file));
}

function isFastExcluded(file: any) {
  return FAST_EXCLUDES.some((excluded: any) => {
    if (file === excluded) return true;
    return excluded.endsWith('/') && file.startsWith(excluded);
  });
}

function groupKeyForTestFile(file: any) {
  const parts = file.split('/');
  if (parts.length <= 2) return 'tests/root';
  return parts.slice(0, Math.min(3, parts.length - 1)).join('/');
}

function bundleSlug(key: any) {
  return key.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'root';
}

function writeNodeBundleTargets(files: any) {
  if (process.env.MYCO_TEST_BUNDLE_NODE === '0') {
    return files;
  }

  const groups = new Map();
  const isolated: any[] = [];

  for (const file of files) {
    const key = groupKeyForTestFile(file);
    // mock.module() files never bundle: a bundle concatenates sources into
    // one file, so --isolate cannot contain the process-global mock.
    if (!SAFE_NODE_BUNDLE_GROUPS.has(key) || fileHasModuleMock(file)) {
      isolated.push(file);
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }

  fs.mkdirSync(BUNDLE_DIR, { recursive: true });

  const bundledTargets: any[] = [];
  let bundledFileCount = 0;

  for (const [key, groupFiles] of [...groups.entries()].sort(([a]: any, [b]: any) => a.localeCompare(b))) {
    if (groupFiles.length < 2 || estimate(groupFiles) > isolatedNodeBudgetMs) {
      isolated.push(...groupFiles);
      continue;
    }

    bundledFileCount += groupFiles.length;
    const relativeBundle = path.join('target', 'test-bundles', path.basename(BUNDLE_DIR), `${bundleSlug(key)}.test.ts`);
    const absoluteBundle = path.join(REPO, relativeBundle);
    const imports = groupFiles
      .sort()
      .map((file: any) => `import '../../../${file}';`)
      .join('\n');
    fs.writeFileSync(absoluteBundle, `${imports}\n`);
    bundledTargets.push(relativeBundle);
  }

  if (bundledTargets.length > 0) {
    console.log(
      `[run-bun-tests] bundled node env: ${bundledFileCount} files -> ${bundledTargets.length} bundles in ${path.relative(REPO, BUNDLE_DIR)}; ${isolated.length} files stay isolated`,
    );
  }

  return [...bundledTargets.sort(), ...isolated.sort()];
}

// bun's mock.module() swaps a module in the PROCESS-WIDE registry. In a
// shared (no --isolate) phase the mock persists into every file that runs
// after it — bun's file order is platform-dependent, so the poisoning
// surfaces as a CI-only flake (e.g. a mocked projectScopeFromRequestContext
// erasing scope filtering for a later tenancy test). Inside a generated
// bundle file, --isolate can't separate the concatenated sources either.
// Files that call mock.module() must run with per-file isolation; the
// checks below enforce that instead of trusting the hand-maintained
// group lists.
const moduleMockCache = new Map();
function fileHasModuleMock(file: any) {
  if (!moduleMockCache.has(file)) {
    let hasMock = false;
    try {
      hasMock = /\bmock\.module\(/.test(fs.readFileSync(path.resolve(REPO, file), 'utf-8'));
    } catch { /* unreadable file — let bun surface it */ }
    moduleMockCache.set(file, hasMock);
  }
  return moduleMockCache.get(file);
}

function soloNodeProcessReason(file: any) {
  if (SOLO_NODE_FILES.includes(file)) return SOLO_NODE_REASON_LISTED_FILE;
  if (fileHasModuleMock(file)) return SOLO_NODE_REASON_MODULE_MOCK;
  return null;
}

function fileRequiresSoloNodeProcess(file: any) {
  return soloNodeProcessReason(file) !== null;
}

function listedSoloNodeReason(file: any) {
  return soloNodeProcessReason(file) ?? SOLO_NODE_REASON_LISTED_FILE;
}

function formatSoloNodeReasonSummary(files: any) {
  const reasonCounts = new Map();
  for (const file of files) {
    const reason = listedSoloNodeReason(file);
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }
  return [...reasonCounts.entries()]
    .sort(([left]: any, [right]: any) => left.localeCompare(right))
    .map(([reason, count]: any) => `${count} ${reason}`)
    .join(', ');
}

function assertNoModuleMocksInSharedFiles(sharedFiles: any) {
  const offenders = sharedFiles.filter(fileHasModuleMock);
  if (offenders.length === 0) return;
  console.error(
    '[run-bun-tests] FATAL: these files call mock.module() but are routed to a shared (no --isolate) phase:',
  );
  for (const file of offenders) console.error(`  - ${file}`);
  console.error(
    '[run-bun-tests] mock.module() leaks across files in a shared bun process. '
    + 'Remove the file from NO_ISOLATE_NODE_TARGETS / NO_ISOLATE_NODE_GROUPS so it runs in the isolated phase.',
  );
  process.exit(1);
}

function targetCoversFile(target: any, file: any) {
  if (file === target) return true;
  return !target.endsWith('.ts') && file.startsWith(`${target}/`);
}

function isCoveredByNoIsolateTarget(file: any) {
  return NO_ISOLATE_NODE_TARGETS.some((target: any) => targetCoversFile(target, file))
    || NO_ISOLATE_NODE_GROUPS.some((group: any) => group.targets.some((target: any) => targetCoversFile(target, file)));
}

function targetHasFiles(target: any, files: any) {
  return files.some((file: any) => targetCoversFile(target, file));
}

function groupHasFiles(group: any, files: any) {
  return group.targets.some((target: any) => targetHasFiles(target, files));
}

function noIsolateArgsForFiles(files: any, options: any) {
  return [
    ...options,
    ...files,
    "--path-ignore-patterns=**/*.test.tsx",
    ...(profile === 'fast' ? fastIgnoreArgs() : []),
  ];
}

// Shared targets run contiguous file groups within the measured duration budget.
const SPLIT_NO_ISOLATE_TARGETS = new Set([
  'tests/myco-server',
]);

function noIsolatePhasesForTarget(target: any, files: any, options: any) {
  const covered = sharedTargetFiles(target, files);
  const runs = SPLIT_NO_ISOLATE_TARGETS.has(target)
    ? groupByDuration(covered, isolatedNodeBudgetMs, (file: any) => durations.files[file] ?? DEFAULT_FILE_DURATION_MS)
    : [covered];
  return runs.map((run: any, index: any) => ({
    label: runs.length === 1 ? `node env shared ${bundleSlug(target)}` : `node env shared ${bundleSlug(target)}-${index + 1}`,
    args: noIsolateArgsForFiles(run, options),
    isolate: false,
  }));
}

// Emit the files the group actually covers within `sharedFiles` rather than the
// literal target list. `group.targets` is a *selector*; `sharedFiles` has
// already excluded solo / process-sensitive files, so a file listed in both a
// group and SOLO_NODE_FILES can never leak back into a shared (no-isolate)
// process. Keeps the emitted set identical to the partition accounting.
function noIsolatePhaseForGroup(group: any, sharedFiles: any, options: any) {
  return {
    label: `node env shared ${group.label}`,
    args: noIsolateArgsForFiles(sharedGroupFiles(group, sharedFiles), options),
    isolate: false,
  };
}

function soloNodePhaseForFile(file: any, options: any) {
  return {
    label: `node env solo ${bundleSlug(file.replace(/^tests\//, '').replace(/\.test\.ts$/, ''))}`,
    args: [...options, file, "--path-ignore-patterns=**/*.test.tsx"],
    isolate: false,
  };
}

function sharedTargetFiles(target: any, files: any) {
  return files.filter((file: any) => targetCoversFile(target, file));
}

function sharedGroupFiles(group: any, files: any) {
  return files.filter((file: any) => group.targets.some((target: any) => targetCoversFile(target, file)));
}

function sharedFileCount(targets: any, groups: any, files: any) {
  const covered = new Set();
  for (const target of targets) {
    for (const file of sharedTargetFiles(target, files)) covered.add(file);
  }
  for (const group of groups) {
    for (const file of sharedGroupFiles(group, files)) covered.add(file);
  }
  return covered.size;
}

function findSharedTargets(files: any) {
  return NO_ISOLATE_NODE_TARGETS.filter((target: any) => targetHasFiles(target, files));
}

function findSharedGroups(files: any) {
  return NO_ISOLATE_NODE_GROUPS.filter((group: any) => groupHasFiles(group, files));
}

function buildNoIsolatePhases(targets: any, groups: any, sharedFiles: any, options: any) {
  return [
    ...targets.flatMap((target: any) => noIsolatePhasesForTarget(target, sharedFiles, options)),
    ...groups.map((group: any) => noIsolatePhaseForGroup(group, sharedFiles, options)),
  ];
}

function buildIsolatedNodePhases(targets: any, options: any) {
  if (targets.length === 0) return [];

  const chunks = groupByDuration(targets, isolatedNodeBudgetMs,
    (target: any) => estimate(bundledFiles(target)), ISOLATED_NODE_CHUNK_SIZE);
  if (chunks.length > 1) {
    console.log(
      `[run-bun-tests] isolated node env: ${targets.length} targets across ${chunks.length} chunks`,
    );
  }

  return chunks.map((chunk: any, index: any) => ({
    label: chunks.length === 1 ? 'node env isolated' : `node env isolated ${index + 1}`,
    args: [...options, ...chunk],
    isolate: true,
  }));
}

function fastIgnoreArgs() {
  return FAST_EXCLUDES.map((p: any) => `--path-ignore-patterns=${p}**`);
}

function expandTargets(targets: any) {
  const nonDom: any[] = [];
  const dom: any[] = [];
  const passthrough: any[] = [];

  for (const target of targets) {
    const full = path.resolve(REPO, target);
    if (!fs.existsSync(full)) {
      passthrough.push(target);
      continue;
    }

    const stat = fs.statSync(full);
    const files = stat.isDirectory() ? findTests(full) : [full];
    for (const file of files) {
      // An explicitly named tsx test, `*.test.tsx` or a `*_test.tsx` fixture, runs under the DOM config.
      if (/[._]test\.tsx$/.test(file)) dom.push(file);
      else nonDom.push(file);
    }
  }

  return {
    nonDom: relativeUnique(nonDom),
    dom: relativeUnique(dom),
    passthrough,
  };
}



/** Return isolated proof files, node isolation groups and optional DOM arguments. */
function buildArgs() {
  const { options, targets } = parseForwardedArgs(forwardedArgs);
  const tsxFiles = relativeUnique(findTsxTests(path.join(REPO, 'tests'))).filter(inSelection);

  if (targets.length > 0) {
    const expanded = expandTargets(targets);
    if (expanded.passthrough.length > 0) {
      console.warn(
        `[run-bun-tests] treating unmatched target(s) as Bun patterns: ${expanded.passthrough.join(', ')}`,
      );
    }

    const nonDomTargets = [...expanded.nonDom, ...expanded.passthrough];
    const soloTargets = nonDomTargets.filter((file: any) => fileRequiresSoloNodeProcess(file));
    const soloTargetSet = new Set(soloTargets);
    const isolatedTargets = nonDomTargets.filter((file: any) => !soloTargetSet.has(file));
    return {
      nonDomPhases: [
        ...soloTargets.map((file: any) => soloNodePhaseForFile(file, options)),
        ...(isolatedTargets.length > 0 ? [{
          label: 'node env',
          args: [...options, ...isolatedTargets, "--path-ignore-patterns=**/*.test.tsx"],
          isolate: true,
        }] : []),
      ],
      dom: expanded.dom.length > 0 ? [...options, ...expanded.dom] : null,
    };
  }

  if (profile !== 'integration') {
    const allTests = relativeUnique(findTests(path.join(REPO, 'tests'))).filter(inSelection);
    const nodeFiles = allTests
      .filter((file: any) => !file.endsWith('.test.tsx'))
      .filter((file: any) => profile !== 'fast' || !isFastExcluded(file))
      .filter((file: any) => !leftToAnotherCiJob(file));
    const nonDomFiles = nodeFiles;
    const soloFiles = relativeUnique([
      ...SOLO_NODE_FILES,
      ...nonDomFiles.filter(fileRequiresSoloNodeProcess),
    ]).filter((file: any) => nonDomFiles.includes(file));
    const soloFileSet = new Set(soloFiles);
    const sharedFiles = nonDomFiles.filter((file: any) => !soloFileSet.has(file) && isCoveredByNoIsolateTarget(file));
    const isolatedFiles = nonDomFiles.filter(
      (file: any) => !isCoveredByNoIsolateTarget(file) && !soloFileSet.has(file),
    );
    assertNoModuleMocksInSharedFiles(sharedFiles);

    const sharedTargets = findSharedTargets(sharedFiles);
    const sharedGroups = findSharedGroups(sharedFiles);

    const isolatedTargets = writeNodeBundleTargets(isolatedFiles);

    if (soloFiles.length > 0) {
      console.log(
        `[run-bun-tests] solo node env: ${soloFiles.length} process-sensitive files run as single-file processes (${formatSoloNodeReasonSummary(soloFiles)})`,
      );
    }

    if (sharedTargets.length > 0 || sharedGroups.length > 0) {
      const groupCount = sharedTargets.length + sharedGroups.length;
      const fileCount = sharedFileCount(sharedTargets, sharedGroups, sharedFiles);
      console.log(
        `[run-bun-tests] non-isolated node env: ${fileCount} files across ${groupCount} target groups`,
      );
    }

    return {
      nonDomPhases: [
        ...buildNoIsolatePhases(sharedTargets, sharedGroups, sharedFiles, options),
        ...soloFiles.map((file: any) => soloNodePhaseForFile(file, options)),
        ...buildIsolatedNodePhases(isolatedTargets, options),
      ],
      dom: tsxFiles.length > 0 ? [...options, ...tsxFiles] : null,
    };
  }

  if (profile === 'integration') {
    return {
      // Integration profile: tests/integration + tests/smoke plus a few
      // named files. None are tsx at time of writing.
      nonDomPhases: [{
        label: 'node env',
        args: [...options, ...INTEGRATION_INCLUDES, "--path-ignore-patterns=**/*.test.tsx"],
        isolate: true,
      }],
      dom: null,
    };
  }

  throw new Error(`Unknown test profile: ${profile}`);
}

// Where per-phase test artifacts land. Always written so that a non-zero exit
// can be followed up by reading a deterministic file — instead of grepping
// through the human-readable stream (which loses ANSI markers when piped and
// drowns failure lines under 4,900+ pass lines).
//
// Two artifacts per phase:
//   - <phase>.junit.xml — Bun's JUnit XML (captures assertion failures)
//   - <phase>.log       — verbatim tee of Bun's stdout+stderr (captures the
//                         "1 error" class that the JUnit reporter silently
//                         drops, plus context lines around `(fail)` markers)
// and, for a group killed over budget or wedged, a third:
//   - <phase>.hang.txt  — ps, stack samples and open files of every process
//                         in the group's tree, taken just before the kill
// MYCO_RUNNER_REPORT_DIR moves them, so a runner driven from inside a test
// run never clears the outer run's reports.
const REPORT_DIR = process.env.MYCO_RUNNER_REPORT_DIR
  ? path.resolve(process.env.MYCO_RUNNER_REPORT_DIR)
  : path.join(REPO, 'target', 'test-reports');
const REPORT_OWNER_FILE = '.runner-owner.json';
const REPORT_OUTCOME_FILE = '.runner-outcome.json';
const SUCCESS_REPORT_RETAIN = 3;
const INTERRUPTED_REPORT_RETAIN = 2;

function publishReportOutcome(dir: any, status: any) {
  const temporary = path.join(dir, `${REPORT_OUTCOME_FILE}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify({ status, finishedAt: Date.now() }));
    fs.renameSync(temporary, path.join(dir, REPORT_OUTCOME_FILE));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function recordObservedFailure() {
  if (observedFailure) return;
  observedFailure = true;
  if (!runReportDir) return;
  try { publishReportOutcome(runReportDir, 'failed'); }
  catch (error: any) {
    reportFailurePersistenceError = error;
    process.exitCode ||= 1;
    console.error(`[run-bun-tests] FAIL: cannot persist failed report ${runReportDir}: ${error.message}`);
  }
}

function ownerIsGone(pid: any) {
  try { process.kill(pid, 0); return false; }
  catch (error: any) { return error.code === 'ESRCH'; }
}

function warnReportMetadata(dir: any, field: any, error: any) {
  const reason = error instanceof SyntaxError ? 'invalid JSON' : (typeof error?.code === 'string' ? error.code : 'invalid shape');
  console.warn(`[run-bun-tests] WARN: preserving report ${dir}: ${field} ${reason}`);
}

function pruneRunReports(parent: any, current: any, currentOutcome: any = null) {
  const candidates = { success: [], interrupted: [] };
  for (const name of fs.readdirSync(parent)) {
    if (!/^run-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = path.join(parent, name);
    if (dir === current) continue;
    try { if (!fs.lstatSync(dir).isDirectory()) continue; }
    catch (error: any) { if (error.code === 'ENOENT') continue; throw error; }
    let owner;
    try { owner = JSON.parse(fs.readFileSync(path.join(dir, REPORT_OWNER_FILE), 'utf8')); }
    catch (error: any) {
      if (error.code !== 'ENOENT') warnReportMetadata(dir, 'owner', error);
      continue;
    }
    if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !Number.isFinite(owner.createdAt)) {
      warnReportMetadata(dir, 'owner', null);
      continue;
    }
    if (!ownerIsGone(owner.pid)) continue;
    let outcome;
    try { outcome = JSON.parse(fs.readFileSync(path.join(dir, REPORT_OUTCOME_FILE), 'utf8')); }
    catch (error: any) {
      if (error.code !== 'ENOENT') { warnReportMetadata(dir, 'outcome', error); continue; }
    }
    if (outcome !== undefined && (!outcome || !['success', 'failed', 'interrupted'].includes(outcome.status) || !Number.isFinite(outcome.finishedAt))) {
      warnReportMetadata(dir, 'outcome', null);
      continue;
    }
    const status = outcome?.status ?? 'interrupted';
    if (!(status in candidates)) continue;
    candidates[status].push({ dir, time: outcome?.finishedAt ?? owner.createdAt });
  }
  for (const [status, keep] of [['success', SUCCESS_REPORT_RETAIN], ['interrupted', INTERRUPTED_REPORT_RETAIN]]) {
    const ordered = candidates[status].sort((a: any, b: any) => b.time - a.time || b.dir.localeCompare(a.dir));
    // The current terminal run consumes one slot of its retention class.
    for (const { dir } of ordered.slice(keep - Number(currentOutcome === status))) {
      try { fs.rmSync(dir, { recursive: true, force: true }); }
      catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

fs.mkdirSync(REPORT_DIR, { recursive: true });
const RUN_REPORT_DIR = fs.mkdtempSync(path.join(REPORT_DIR, 'run-'));
fs.writeFileSync(path.join(RUN_REPORT_DIR, REPORT_OWNER_FILE), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { flag: 'wx' });
runReportDir = RUN_REPORT_DIR;
pruneRunReports(REPORT_DIR, RUN_REPORT_DIR);
function reportPath(label: any) {
  return path.join(RUN_REPORT_DIR, `${bundleSlug(label)}.junit.xml`);
}
function logPath(label: any) {
  return path.join(RUN_REPORT_DIR, `${bundleSlug(label)}.log`);
}
function hangPath(label: any) {
  return path.join(RUN_REPORT_DIR, `${bundleSlug(label)}.hang.txt`);
}

// Groups killed at their wall-clock budget, in run order.
const overBudgetGroups: any[] = [];

/**
 * Replace a killed group's JUnit report with one failed testcase per test
 * file, so the aggregate and the failure summary count the group as failed
 * even though bun never wrote its own report.
 */
function writeOverBudgetJunit(reportFile: any, label: any, files: any, message: any) {
  const esc = (s: any) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cases = files.map((file: any) => `    <testcase name="${esc(file)}" classname="${esc(label)}" file="${esc(file)}">\n      <failure type="GroupBudgetExceeded" message="${esc(message)}" />\n    </testcase>`);
  fs.writeFileSync(reportFile, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${esc(label)}" tests="${files.length}" failures="${files.length}">`,
    `  <testsuite name="${esc(label)}" tests="${files.length}" failures="${files.length}" errors="0">`,
    ...cases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n'));
}

/**
 * Every process alive now, by pid: its parent, its process group, and when it
 * started. A pid and its start time together name one process; a pid alone
 * can name a later process that reused it. Null when the table cannot be read.
 */
function readProcessTable() {
  try { return readTestProcessTable(); } catch { return null; }
}

/**
 * The processes of a group's tree in `table`: the members of its process group
 * (the group's bash wrapper is spawned detached, so its pid is the pgid) and
 * every descendant of a member that left the group. A wrapper that has exited
 * is absent, so a process that later reuses its pid is not mistaken for it.
 */
function groupTreeIn(table: any, pgid: any) {
  const pids = new Set([...table].filter(([, row]: any) => row.pgid === pgid).map(([pid]: any) => pid));
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, row] of table) {
      if (pids.has(row.ppid) && !pids.has(pid)) { pids.add(pid); grew = true; }
    }
  }
  return pids;
}

/** Run a diagnostic command with a hard timeout and return what it printed. */
function diagnostic(command: any, args: any) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) return `(${command} unavailable: ${result.error.message})\n`;
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

/**
 * Write where each process of a stuck group is blocked: its state, a stack
 * sample (`sample` on macOS, the kernel wait channel and stack on Linux) and
 * its open files. The report names the pids so the evidence is readable
 * after the tree is killed.
 */
function captureHangDiagnostics(pids: any, hangFile: any, heading: any) {
  const sections = [`${heading}\n`, `pids: ${pids.join(' ')}\n`];
  if (pids.length > 0) {
    try { sections.push('\n--- process arguments\n', readTestProcessCommands(pids)); }
    catch (error: any) { sections.push(`\n(process arguments unavailable: ${error.message})\n`); }
  }
  for (const pid of pids) {
    sections.push(`\n=== pid ${pid}\n`);
    if (process.platform === 'darwin') {
      // The loaded-image table that closes a sample is long and names no frame.
      sections.push('--- sample (3s)\n', diagnostic('sample', [String(pid), '3']).split('\nBinary Images:')[0], '\n');
    } else if (process.platform === 'linux') {
      for (const entry of ['status', 'wchan', 'stack', 'syscall']) {
        let text;
        try { text = fs.readFileSync(`/proc/${pid}/${entry}`, 'utf8'); } catch (error: any) { text = `(${error.code ?? error.message})`; }
        sections.push(`--- /proc/${pid}/${entry}\n${text}\n`);
      }
    }
    sections.push('--- lsof\n', diagnostic('lsof', ['-p', String(pid)]));
  }
  const text = redactSecrets(sections.join(''));
  try { fs.appendFileSync(hangFile, text); } catch { /* best-effort */ }
  return text;
}


function reportInfrastructureRetry(file: any, signature: any) {
  const line = `${infrastructureRetrySummary(file, signature)}\n`;
  process.stderr.write(`[run-bun-tests] ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, line);
}

/** Rerun one file by itself. The caller decides whether this result replaces the phase. */
async function runFileOnce(file: any, preloads: any, isolate: any, deadline: any) {
  const slug = bundleSlug(`retry-${file}`);
  const reportFile = path.join(RUN_REPORT_DIR, `${slug}.junit.xml`);
  const teeFile = path.join(RUN_REPORT_DIR, `${slug}.log`);
  fs.writeFileSync(teeFile, '');
  const args = [
    'test',
    ...preloads.flatMap((preload: any) => ['--preload', preload]),
    ...(isolate ? ['--isolate'] : []),
    '--timeout', String(DEFAULT_TEST_TIMEOUT_MS),
    '--reporter=junit',
    `--reporter-outfile=${reportFile}`,
    file,
  ];
  const result = await runWithTeeAndHeartbeat(BUN_EXECUTABLE, args, teeFile, `retry ${file}`, { deadline, hangFile: hangPath(slug) });
  return { ...result, reportFile, teeFile };
}

/**
 * The original phase log with the retried faults' own `(fail)`, `N fail` and signature
 * `error:` lines removed. Returns null when the log has more `(fail)` lines than JUnit
 * failures, which the report does not account for.
 */
function logWithoutRetriedMarkers(log: any, faults: any, junitFailureCount: any) {
  const lines = log.split('\n');
  const failLines = lines.filter((line: any) => /^\(fail\)\s+/.test(stripVTControlCharacters(line)));
  if (failLines.length > junitFailureCount) return null;
  const signatures = faults.map((fault: any) => fault.signature);
  return lines.filter((line: any) => {
    const plain = stripVTControlCharacters(line);
    if (/^\(fail\)\s+/.test(plain)) return false;
    if (/^\s*[1-9]\d*\s+fail\b/.test(plain)) return false;
    if (/^error:\s+\S/.test(plain) && signatures.some((signature: any) => plain.includes(signature))) return false;
    return true;
  }).join('\n');
}

/**
 * Rerun a phase only when every JUnit failure is an infrastructure fault in its own file
 * and the log carries no error that JUnit does not. Returns true when every rerun passed
 * and the phase artifacts show that pass. Any other failure is left where it was.
 */
async function rerunInfrastructureFaults(label: any, phaseFiles: any, teeFile: any, reportFile: any, preloads: any, isolate: any, deadline: any, seenFailure: any) {
  let log = '';
  try { log = fs.readFileSync(teeFile, 'utf8'); } catch { return false; }
  if (logHasUncarriedError(log)) return false;
  let junitFailures: any[] = [];
  try { junitFailures = parseFailuresFromJunit(reportFile); } catch { junitFailures = []; }
  const failures = junitFailures.map((failure: any) => ({
    file: failure.file || (phaseFiles.length === 1 ? phaseFiles[0] : ''),
    body: failure.body,
  }));
  if (failures.length === 0 || failures.some((failure: any) => !failure.file)) return false;
  const retry = retryableInfrastructureFaults({ failures });
  const failedFiles = new Set(failures.map((failure: any) => failure.file));
  const retriedFiles = new Set(retry.map((fault: any) => fault.file));
  const covered = failedFiles.size > 0 && [...failedFiles].every((file: any) => retriedFiles.has(file));
  if (!covered) return false;
  const passingLogs: any[] = [];
  let report = '';
  try { report = fs.readFileSync(reportFile, 'utf8'); } catch { return false; }
  for (const fault of retry) {
    if (Date.now() >= deadline.at) return false;
    reportInfrastructureRetry(fault.file, fault.signature);
    const rerun = await runFileOnce(fault.file, preloads, isolate, deadline);
    let rerunLog = '';
    let rerunReport = '';
    try {
      rerunLog = fs.readFileSync(rerun.teeFile, 'utf8');
      rerunReport = fs.readFileSync(rerun.reportFile, 'utf8');
    } catch { return false; }
    if (rerun.status !== 0 || rerun.wedged || rerun.overBudget || outputHasFailureMarker(rerunLog)) return false;
    try { report = replaceFileSuites(report, fault.file, rerunReport); }
    catch (error: any) {
      console.error(`[run-bun-tests] FAIL: ${label} infrastructure retry could not replace its report: ${error.message}`);
      return false;
    }
    passingLogs.push(rerunLog);
  }
  const rerunLog = passingLogs.join('');
  if (parseJunitFailures(report).length > 0 || outputHasFailureMarker(rerunLog)) return false;
  // Keep every line that is not the retried fault's own marker, then append the passing rerun.
  // evaluatePhaseEvidence reads that combined log, so a marker from any other file still fails the phase.
  const retained = logWithoutRetriedMarkers(log, retry, failures.length);
  if (retained === null) return false;
  const combined = `${retained}${retained.endsWith('\n') || retained.length === 0 ? '' : '\n'}${rerunLog}`;
  if (outputHasFailureMarker(combined)) return false;
  try {
    fs.writeFileSync(reportFile, report);
    fs.writeFileSync(teeFile, combined);
  } catch (error: any) {
    console.error(`[run-bun-tests] FAIL: ${label} infrastructure retry could not replace its report: ${error.message}`);
    return false;
  }
  observedFailure = seenFailure;
  console.error(`[run-bun-tests] ${label} passed after infrastructure retry`);
  return true;
}

async function runPhase(label: any, extraArgs: any, preloads: any, { isolate, files }: any) {
  if (extraArgs === null || extraArgs.length === 0) return 0;
    const seenFailure = observedFailure;
    console.log(`\n=== bun test (${label}) ===`);
    const reportFile = reportPath(label);
    const teeFile = logPath(label);
    fs.writeFileSync(teeFile, ''); // start empty so re-runs don't append stale data
    // Always emit a JUnit XML report alongside the human-readable stream.
    // We tee stdout+stderr to both the terminal AND a local log file so a
    // post-run scan can recover the "1 error" class that Bun's JUnit
    // reporter drops (file-load errors, unhandled rejections, etc.).
    const args = [
      'test',
      ...preloads.flatMap((preload: any) => ['--preload', preload]),
      ...(isolate ? ['--isolate'] : []),
      // Default per-test timeout, raised from bun's 5s. The suite creates real
      // vault schemas and reads real files per test, and shared CI runners
      // have been measured running the same case 15x slower than idle
      // (~0.4s -> ~6s) — so ANY test over ~300ms idle can blow a 5s budget
      // under contention, and three different suites did in one day, each
      // green on re-run. Tests that wait on time use injected clocks (the
      // comments gate keeps them honest), so this budget masks nothing but
      // runner load; a genuinely hung test still fails, just at 30s. An
      // explicit --timeout from the caller wins.
      ...(extraArgs.some((a: any) => a === '--timeout' || a.startsWith('--timeout=')) ? [] : ['--timeout', String(DEFAULT_TEST_TIMEOUT_MS)]),
      '--reporter=junit',
      `--reporter-outfile=${reportFile}`,
      ...extraArgs,
    ];
    // A wedge-kill (exit 124, no test output) is never a real assertion
    // failure — it's the synchronous bun `--isolate` runtime spin that this
    // workload triggers non-deterministically. Because the phase-kill leaves
    // no orphan to poison a re-run, retrying the wedged phase recovers a
    // clean pass without masking any genuine failure (a real failure exits
    // with assertion output and `wedged:false`, so it is never retried).
    // Every attempt shares one deadline, so retries never extend a group past
    // its budget.
    const deadline = groupDeadline();
    const hangFile = hangPath(label);
    fs.rmSync(hangFile, { force: true });
    let status = 1, wedged = false, overBudget = false, evidenceError = null, streamFailure = false, where = null;
    if (Date.now() >= deadline.at) {
      process.stderr.write(`[run-bun-tests] NOT STARTED ${label} — ${deadline.budget} has passed\n`);
      overBudgetGroups.push({ label, files, budget: deadline.budget, where, hangFile: null });
      writeOverBudgetJunit(reportFile, label, files, `group "${label}" was not started: ${deadline.budget} had passed`);
    } else {
      ({ status, wedged, overBudget, evidenceError, streamFailure, where } = await runWithTeeAndHeartbeat(BUN_EXECUTABLE, args, teeFile, label, { deadline, hangFile }));
      for (let attempt = 1; wedged && !overBudget && !evidenceError && !streamFailure && attempt <= WEDGE_RETRIES && Date.now() < deadline.at; attempt += 1) {
        const note = `[run-bun-tests] RETRYING ${label} after wedge-kill (attempt ${attempt}/${WEDGE_RETRIES})\n`;
        process.stderr.write(note);
        fs.writeFileSync(teeFile, ''); // fresh log for the retry
        ({ status, wedged, overBudget, evidenceError, streamFailure, where } = await runWithTeeAndHeartbeat(BUN_EXECUTABLE, args, teeFile, label, { deadline, hangFile }));
      }
      if (overBudget) {
        overBudgetGroups.push({ label, files, budget: deadline.budget, where, hangFile });
        writeOverBudgetJunit(reportFile, label, files, `group "${label}" was killed at ${deadline.budget}, ${where}`);
      } else if (status !== 0 && !wedged && !evidenceError) {
        const cleared = await rerunInfrastructureFaults(label, files, teeFile, reportFile, preloads, isolate, deadline, seenFailure);
        if (cleared) {
          status = 0;
          streamFailure = false;
        }
      }
    }
    const evidence = evaluatePhaseEvidence([{ label, file: reportFile, log: teeFile }]);
    if (status !== 0 || evidence.failures > 0 || evidence.invalid.length > 0) recordObservedFailure();
    if (evidence.failures > 0 || evidence.invalid.length > 0) {
      console.error(`[run-bun-tests] FAIL: ${label} completion evidence: ${evidence.invalid.join('; ') || `${evidence.failures} JUnit failure(s)/error(s)`}`);
    }
    return status || (reportFailurePersistenceError ? 1 : 0);
}

/**
 * Parse a Bun-emitted JUnit XML and return a flat list of failures.
 *
 * Bun emits two `<testcase>` shapes:
 *   - self-closing: `<testcase name="…" classname="…" … />`        (pass)
 *   - paired:      `<testcase name="…" …><failure …/></testcase>`  (fail/skip)
 *
 * We must NOT match the self-closing form with a paired-tag regex — that
 * would greedily span from a passing testcase through to the next paired
 * `</testcase>` and report the wrong test as the failure. The lookbehind
 * `(?<!\/)` on the open-tag `>` excludes self-closers.
 *
 * `name` is the test (it block) name; `classname` is the describe-suite
 * path. `file` (a separate attribute Bun emits) is the source path —
 * useful for jumping to the failing file.
 */
function parseFailuresFromJunit(file: any) {
  return parseJunitFailures(fs.readFileSync(file, 'utf8'));
}

function parseJunitFailures(xml: any) {
  const failures: any[] = [];
  const pairedTestcasePattern =
    /<testcase\b([^>]*?)(?<!\/)\s*>([\s\S]*?)<\/testcase>/g;
  for (const match of xml.matchAll(pairedTestcasePattern)) {
    const attrs = match[1];
    const body = match[2];
    if (!/<(?:failure|error)\b/.test(body)) continue;
    const name = attrs.match(/\bname="([^"]*)"/)?.[1] ?? '(unnamed)';
    const classname = attrs.match(/\bclassname="([^"]*)"/)?.[1] ?? '';
    const sourceFile = attrs.match(/\bfile="([^"]*)"/)?.[1] ?? '';
    const lineNo = attrs.match(/\bline="([^"]*)"/)?.[1] ?? '';
    // Bun's `<failure>` is usually `<failure type="AssertionError" />` with
    // no message attribute; the human-readable message is on stdout. We
    // still try to surface `message` and `type` when present.
    const failureMessage = body.match(/<(?:failure|error)[^>]*\bmessage="([^"]*)"/)?.[1] ?? '';
    const failureType = body.match(/<(?:failure|error)[^>]*\btype="([^"]*)"/)?.[1] ?? '';
    const failureText = body.match(/<(?:failure|error)\b[^>]*>([\s\S]*?)<\/(?:failure|error)>/)?.[1] ?? '';
    failures.push({
      name: decodeXmlEntities(name),
      classname: decodeXmlEntities(classname),
      file: sourceFile,
      line: lineNo,
      message: decodeXmlEntities(failureMessage || failureType),
      body: decodeXmlEntities(`${failureMessage}\n${failureText}`),
    });
  }
  return failures;
}

/** Run a command directly, tee its output, and enforce quiet and wall-clock budgets. */
async function runWithTeeAndHeartbeat(command: any, args: any, teeFile: any, label: any, { deadline, hangFile }: any) {
  const startMs = Date.now();
  process.stderr.write(`[run-bun-tests] STARTING ${label}\n`);

  return new Promise((resolve: any) => {
    let evidenceError: any = null;
    let streamFailure = false;
    function appendEvidence(text: any) {
      if (evidenceError) return;
      try { fs.appendFileSync(teeFile, text); }
      catch (error: any) {
        evidenceError = error;
        recordObservedFailure();
        process.stderr.write(`[run-bun-tests] FAIL: cannot append mandatory log ${teeFile}: ${error.message}\n`);
      }
    }
    // POSIX phase termination signals the detached process group and its workers.
    // Tests reading stdin receive EOF.
    const child = spawn(command, args, {
      cwd: REPO,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    killActiveGroup = (signal: any) => killPhaseTree(signal);
    if (child.pid) registerTestProcess(child, tempRun.root);

    let killedForHang = false;
    let killedForBudget = false;
    /** The SIGKILL that follows a kill; the group settles only once it has been sent. */
    let escalation: any = null;
    /**
     * The processes this group spawned, as captured when it was found stuck:
     * pid to start time. A captured process stays a target wherever it has
     * moved since, including a descendant reparented when its parent died.
     */
    let captured: any = null;
    // Signals only processes this group spawned: every captured process that
    // is still the same process (same pid, same start time), every process in
    // the group's tree now, and the process group while one of them belongs to
    // it. A pid reused by an unrelated process is never signalled, and a
    // process group id cannot be reused while a member lives.
    function killPhaseTree(signal: any) {
      if (process.platform === 'win32') {
        stopTestProcessGroup(child.pid, signal);
        return;
      }
      const table = readProcessTable();
      if (table === null) {
        // No process table to read: the process group is all that can be named.
        try { process.kill(-child.pid, signal); } catch { /* already gone */ }
        return;
      }
      const targets = groupTreeIn(table, child.pid);
      for (const [pid, started] of captured ?? []) {
        if (table.get(pid)?.started === started) targets.add(pid);
      }
      if ([...targets].some((pid: any) => table.get(pid)?.pgid === child.pid)) {
        try { process.kill(-child.pid, signal); } catch { /* already gone */ }
      }
      for (const pid of targets) {
        try { process.kill(pid, signal); } catch { /* already gone */ }
      }
    }
    function reportAndKill(heading: any) {
      const table = readProcessTable();
      const pids = table === null ? [] : [...groupTreeIn(table, child.pid)].sort((a: any, b: any) => a - b);
      captured = table === null ? null : new Map(pids.map((pid: any) => [pid, table.get(pid).started]));
      process.stderr.write(`${heading}\n[run-bun-tests] sampling ${pids.length} process(es) of ${label} into ${hangFile}\n`);
      const diagnostics = captureHangDiagnostics(pids, hangFile, heading);
      appendEvidence(`${heading}\n${diagnostics}`);
      killPhaseTree('SIGTERM');
      // Escalate shortly after, in case anything ignored SIGTERM. The timer is
      // held, and the group waits for it, so the runner never moves on or exits
      // with a captured process still alive.
      escalation = new Promise((done: any) => { setTimeout(() => { killPhaseTree('SIGKILL'); done(); }, 2000); });
    }

    let lastNonEmptyLine = '';
    let lastOutputMs = Date.now();
    let lastTestProgressMs = lastOutputMs;
    // Where Bun is: the file whose header it printed last and the last test it
    // reported in that file. Server logs a test prints are not a test's name.
    let runningFile: any = null;
    let lastTest: any = null;
    function where() {
      if (runningFile === null) return 'before Bun named a test file';
      if (lastTest === null) return `in ${runningFile}, with no test of it reported yet`;
      return `in ${runningFile}, in the test after "${lastTest}"`;
    }
    // Buffer partial lines across chunks so we attribute the last
    // non-empty line correctly even when chunks arrive mid-line.
    let stdoutTail = '';
    let stderrTail = '';

    function ingest(chunk: any, stream: any, tailRef: any) {
      const text = chunk.toString();
      // Mirror to terminal verbatim — preserves ANSI/formatting for
      // anyone watching the live log.
      stream.write(text);
      // Mirror to the log file. Sync append: chunks are small, sync
      // I/O here matches the prior runWithTee behavior (shell tee was
      // also sync per write).
      appendEvidence(text);
      // Track the last non-empty line for the watchdog heartbeat.
      const combined = tailRef.value + text;
      const lines = combined.split(/\r?\n/);
      tailRef.value = lines.pop() ?? '';
      for (const line of lines) {
        if (outputHasFailureMarker(line)) { streamFailure = true; recordObservedFailure(); }
        const trimmed = line.trim();
        if (trimmed) {
          lastNonEmptyLine = trimmed;
          lastOutputMs = Date.now();
          const plain = stripVTControlCharacters(trimmed);
          const header = BUN_FILE_HEADER.exec(plain);
          const result = header ? null : BUN_TEST_RESULT.exec(plain);
          if (header) { runningFile = header[1]; lastTest = null; }
          else if (result) lastTest = result[1];
          if (header || result) lastTestProgressMs = lastOutputMs;
        }
      }
    }
    const stdoutRef = { value: stdoutTail };
    const stderrRef = { value: stderrTail };
    function inspectStreamTails() {
      if (outputHasFailureMarker(stdoutRef.value) || outputHasFailureMarker(stderrRef.value)) {
        streamFailure = true;
        recordObservedFailure();
      }
    }
    inspectActiveStreamTails = inspectStreamTails;
    child.stdout.on('data', (c: any) => ingest(c, process.stdout, stdoutRef));
    child.stderr.on('data', (c: any) => ingest(c, process.stderr, stderrRef));

    function checkDeadlines() {
      if (killedForHang || killedForBudget) return;
      const now = Date.now();
      const totalElapsed = now - startMs;
      if (now >= deadline.at) {
        killedForBudget = true;
        reportAndKill(`[run-bun-tests] OVER BUDGET ${label} — still running at ${deadline.budget} (${totalElapsed}ms this attempt), ${where()}; killing its process tree. Last line: ${lastNonEmptyLine || '(none)'}`);
        return;
      }
      const sinceLastOutput = now - lastOutputMs;
      if (sinceLastOutput >= PHASE_KILL_QUIET_MS) {
        killedForHang = true;
        reportAndKill(`[run-bun-tests] WEDGED ${label} — no output for ${sinceLastOutput}ms (>${PHASE_KILL_QUIET_MS}ms), ${totalElapsed}ms elapsed, ${where()}; killing phase tree. Last line: ${lastNonEmptyLine || '(none)'}`);
        return;
      }
      const sinceTestProgress = now - lastTestProgressMs;
      const quiet = sinceLastOutput >= WATCHDOG_QUIET_MS;
      if (!quiet && (runningFile === null || sinceTestProgress < WATCHDOG_QUIET_MS)) return;
      const waiting = quiet ? `${sinceLastOutput}ms since last output` : `${sinceTestProgress}ms since last test progress`;
      const msg = `[run-bun-tests] STILL RUNNING ${label} — ${totalElapsed}ms elapsed, ${waiting}, ${where()}; last line: ${lastNonEmptyLine || '(none)'}\n`;
      process.stderr.write(msg);
      appendEvidence(msg);
    }
    // The budget fires on time even when it falls between heartbeat ticks.
    const budgetTimer = setTimeout(checkDeadlines, Math.max(0, deadline.at - Date.now()));
    budgetTimer.unref?.();

    const watchdog = setInterval(checkDeadlines, WATCHDOG_INTERVAL_MS);
    // Don't keep the event loop alive purely for the heartbeat — the
    // child's pipes are the load-bearing references that hold the
    // process open.
    watchdog.unref?.();

    child.on('error', (err: any) => {
      clearInterval(watchdog);
      clearTimeout(budgetTimer);
      process.stderr.write(`[run-bun-tests] FAILED TO SPAWN ${label}: ${err?.message ?? err}\n`);
      resolve({ status: 1, wedged: false, overBudget: false, where: where() });
    });

    let settled = false;
    function settle(code: any) {
      if (settled) return;
      if (process.platform !== 'win32' && child.pid) stopTestProcessGroup(child.pid, 'SIGKILL');
      settled = true;
      inspectActiveStreamTails = null;
      killActiveGroup = null;
      clearInterval(watchdog);
      clearTimeout(budgetTimer);
      const totalMs = Date.now() - startMs;
      const tail = lastNonEmptyLine ? ` (last line: ${lastNonEmptyLine})` : '';
      const killed = killedForHang || killedForBudget;
      const exit = killed ? 124 : (code ?? 1);
      const verb = killedForBudget ? 'KILLED (over budget)' : killedForHang ? 'KILLED (wedged)' : 'FINISHED';
      const completion = `[run-bun-tests] ${verb} ${label} in ${totalMs}ms (exit ${exit})${tail}\n`;
      process.stderr.write(completion);
      inspectStreamTails();
      appendEvidence(completion);
      if (streamFailure) process.stderr.write(`[run-bun-tests] FAIL: ${label} stream reported a failure or error\n`);
      const outcome = { status: exit || evidenceError || streamFailure || reportFailurePersistenceError ? (exit || 1) : 0, wedged: killedForHang, overBudget: killedForBudget, evidenceError, streamFailure, where: where() };
      if (escalation === null) resolve(outcome);
      else escalation.then(() => resolve(outcome));
    }
    child.on('close', settle);
    // After a kill, a process outside the tree that inherited the group's
    // pipes could hold them open and withhold 'close'; the group settles once
    // its own wrapper has exited and the pipes have had a moment to drain.
    child.on('exit', (code: any) => {
      if (!killedForHang && !killedForBudget) return;
      setTimeout(() => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(code);
      }, 5000).unref?.();
    });
  });
}

function decodeXmlEntities(input: any) {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#10;/g, '\n')
    .replace(/&amp;/g, '&');
}

/**
 * Scan a phase's tee'd log for failure context that Bun's JUnit reporter
 * doesn't capture. Two patterns:
 *   1. `(fail) <test path>` — assertion failures (also in JUnit, but kept
 *      here as a cross-check).
 *   2. `error: <message>` followed by an `at <file>:<line>:<col>` stack
 *      frame — uncaught errors / unhandled rejections / file-load failures
 *      that Bun summarizes as `N error` but never emits as a `<failure>`
 *      node in the JUnit XML.
 */
function parseFailuresFromLog(file: any) {
  if (!fs.existsSync(file)) return [];
  let text;
  try {
    text = stripVTControlCharacters(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  const failures: any[] = [];
  const lines = text.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // (fail) markers — Bun's stdout per-test failure announcement.
    const failMatch = line.match(/^\(fail\)\s+(.+?)(?:\s+\[[^\]]*\])?$/);
    if (failMatch) {
      failures.push({ kind: 'fail', name: failMatch[1].trim(), location: '' });
      continue;
    }
    // error: lines — typically followed by a stack frame within ~10 lines.
    const errMatch = line.match(/^error:\s+(.+)$/);
    if (errMatch) {
      let location = '';
      for (let j = i + 1; j < Math.min(i + 12, lines.length); j++) {
        const stackMatch = lines[j].match(/at\s+(?:<anonymous>\s+)?\((.+?:\d+(?::\d+)?)\)/)
          ?? lines[j].match(/at\s+(.+?:\d+(?::\d+)?)/);
        if (stackMatch) {
          location = stackMatch[1];
          break;
        }
      }
      failures.push({ kind: 'error', name: errMatch[1].trim(), location });
    }
  }
  return failures;
}

/**
 * Print a structured FAILURES summary so a non-zero exit always tells the
 * caller exactly what failed, in a stream-position they can find without
 * scrolling past tens of thousands of pass lines. The JUnit XMLs and the
 * per-phase logs remain on disk for deeper inspection.
 *
 * Two-source fusion:
 *   - JUnit XML for asserted-and-named failures with file:line metadata.
 *   - Tee'd log for file-load / uncaught / rejection errors that JUnit
 *     drops. Deduped by visible identity so the same test isn't listed twice.
 */
function printFailureSummary(phaseStatuses: any) {
  const allEntries: any[] = [];
  for (const { label, file: junitFile, log: logFile } of phaseStatuses) {
    // 1. JUnit-sourced asserted failures with file:line metadata. Collect the
    //    set of (file, line) pairs they already cover so log-sourced errors
    //    at the same location aren't duplicated.
    let junitFailures: any[] = [];
    try { junitFailures = parseFailuresFromJunit(junitFile); }
    catch { /* evidence error is reported by evaluatePhaseEvidence */ }
    const junitFailureLocations = new Set();
    const junitFailureFiles = new Set();
    for (const f of junitFailures) {
      if (f.file && f.line) junitFailureLocations.add(`${f.file}:${f.line}`);
      if (f.file) junitFailureFiles.add(f.file);
      allEntries.push({
        phase: label,
        kind: 'fail',
        line: formatJunitEntry(label, f),
      });
    }
    // 2. Log-sourced entries — keep only what JUnit missed. An `error:` line
    //    whose stack frame points at a file:line already in the JUnit set is
    //    the same failure (just with the assertion message); skip it. A
    //    `(fail)` line that mentions a test already in JUnit is also a dupe.
    //    What's left is the "1 error" class JUnit silently drops: file-load
    //    errors, unhandled rejections, setup-time throws.
    //
    // Path normalization: Bun's log stack frames are absolute (under REPO);
    // JUnit `file=` attrs are repo-relative. Strip the repo prefix from log
    // locations before comparing.
    const repoPrefix = REPO.endsWith('/') ? REPO : REPO + '/';
    for (const f of parseFailuresFromLog(logFile)) {
      if (f.kind === 'error') {
        const normalized = f.location.startsWith(repoPrefix)
          ? f.location.slice(repoPrefix.length)
          : f.location;
        const fileColon = normalized.match(/^(.+?:\d+)/)?.[1] ?? '';
        const fileOnly = normalized.replace(/:\d+(?::\d+)?$/, '');
        if (fileColon && junitFailureLocations.has(fileColon)) continue;
        if (fileOnly && junitFailureFiles.has(fileOnly)) continue;
      }
      // Dedupe `(fail)` markers against JUnit by test-path tail.
      if (f.kind === 'fail') {
        const tail = f.name.split(' > ').pop()?.trim() ?? '';
        const alreadyInJunit = junitFailures.some((jf: any) => jf.name === tail);
        if (alreadyInJunit) continue;
      }
      allEntries.push({
        phase: label,
        kind: f.kind,
        line: `[${label}] ${f.kind === 'error' ? 'ERROR ' : ''}${f.name}${f.location ? ` (${f.location})` : ''}`,
      });
    }
  }
  if (allEntries.length === 0) return;
  console.log('\n=== FAILURES ===');
  for (const e of allEntries) {
    console.log(e.line);
  }
  console.log(`\n${allEntries.length} failure${allEntries.length === 1 ? '' : 's'}. Artifacts:`);
  for (const { label, file, log } of phaseStatuses) {
    if (fs.existsSync(file)) console.log(`  ${label} JUnit: ${file}`);
    if (fs.existsSync(log))  console.log(`  ${label} log:   ${log}`);
  }
}

/**
 * Name every group killed at its deadline, with where Bun was, its test files
 * and the file holding the stack samples and open files captured before the
 * kill; and every group not started because the run's deadline had passed.
 */
function printOverBudgetSummary() {
  if (overBudgetGroups.length === 0) return;
  console.log('\n=== OVER BUDGET ===');
  for (const { label, files, budget, where, hangFile } of overBudgetGroups) {
    console.log(hangFile === null ? `[${label}] not started: ${budget} had passed` : `[${label}] killed at ${budget}, ${where}; diagnostics: ${hangFile}`);
    for (const file of files) console.log(`  ${file}`);
  }
}

function formatJunitEntry(label: any, f: any) {
  const suite = f.classname ? `${f.classname} > ` : '';
  const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
  const msg = f.message ? `\n  ${f.message.split('\n')[0].trim()}` : '';
  return `[${label}] ${suite}${f.name}${loc}${msg}`;
}

/**
 * npm installs a second copy of react + react-dom under
 * packages/myco-server/ui/node_modules whenever the dashboard's peer versions
 * differ in any way from the root. When a tsx test then imports a component
 * via `packages/myco-server/ui/src/...`, that component resolves to the UI-local
 * React while `@testing-library/react` (from root) resolves to root's React.
 * Two React instances == broken hooks. Strip the duplicates before the tsx
 * pass; Bun.plugin `onResolve` hooks don't fire in time to re-route static
 * imports.
 */
function stripDuplicateReact() {
  const candidates = [
    path.join(REPO, 'packages/myco-server/ui/node_modules'),
  ];
  for (const base of candidates) {
    for (const pkg of RUNNER_REMOVED_DASHBOARD_PACKAGES) {
      const dupe = path.join(base, pkg);
      if (fs.existsSync(dupe)) {
        fs.rmSync(dupe, { recursive: true, force: true });
        console.log(`[run-bun-tests] removed duplicate ${pkg} at ${dupe}`);
      }
    }
  }
}

const testKind = process.env.MYCO_TEST_KIND ?? 'all';
if (!['all', 'node', 'dom'].includes(testKind)) throw new Error(`Unknown test kind: ${testKind}`);
const shard = parseShard(process.env.MYCO_TEST_SHARD);
const groupLabel = process.env.MYCO_TEST_GROUP;
delete process.env.MYCO_TEST_GROUP;
const durations = JSON.parse(fs.readFileSync(path.join(REPO, 'scripts/test-durations.json'), 'utf8'));
const DEFAULT_FILE_DURATION_MS = 100;
const workflow = parseYaml(fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8'));
const isolatedNodeBudgetMs = nodeGroupBudget(workflow.jobs.tests['timeout-minutes'] * 60_000);
const testFiles = (args: any) => args.filter((arg: any) => !arg.startsWith('-') && /[._]test\.tsx?$/.test(arg));
const bundledFiles = (file: any) => (file.startsWith('target/test-bundles/')
  ? [...fs.readFileSync(path.join(REPO, file), 'utf8').matchAll(/import '\.\.\/\.\.\/\.\.\/(.*?)';/g)].map((match: any) => match[1])
  : [file]);
const sourceFiles = (args: any) => testFiles(args).flatMap(bundledFiles);
// The files a group runs, named however they were passed: every argument
// that is a file on disk, with generated bundles expanded to their sources.
const groupFiles = (args: any) => args
  .filter((arg: any) => !arg.startsWith('-') && fs.statSync(path.resolve(REPO, arg), { throwIfNoEntry: false })?.isFile())
  .flatMap(bundledFiles);
const estimate = (files: any) => Math.max(1, files.reduce((sum: any, file: any) => sum + (durations.files[file] ?? DEFAULT_FILE_DURATION_MS), 0));
const built = buildArgs();
const candidates = [
  ...built.nonDomPhases.map((phase: any) => ({ ...phase, kind: phase.kind ?? 'node' })),
  ...(built.dom === null ? [] : testFiles(built.dom).map((file: any) => ({
    label: file, args: [file], isolate: true, kind: 'dom',
  }))),
];
const selectPhases = (kind: any, selection: any, label: any) => selectGroup(
  selectShard(candidates.filter((phase: any) => kind === 'all' || phase.kind === kind), selection, (phase: any) => estimate(sourceFiles(phase.args))),
  label,
);
const selected = selectPhases(testKind, shard, groupLabel);
const nonDomPhases = selected.filter((phase: any) => phase.kind !== 'dom');
const selectedDomFiles = selected.filter((phase: any) => phase.kind === 'dom').flatMap((phase: any) => phase.args);
const dom = selectedDomFiles.length > 0
  ? [...built.dom.filter((arg: any) => !testFiles([arg]).length), ...selectedDomFiles]
  : null;
const phaseManifest = (phases: any) => phases.map((phase: any) => ({ label: phase.label, files: sourceFiles(phase.args), estimatedMs: estimate(sourceFiles(phase.args)) }));
const manifest = phaseManifest(selected);
fs.writeFileSync(path.join(RUN_REPORT_DIR, 'bundle-sources.json'), JSON.stringify(Object.fromEntries(selected.flatMap((phase: any) =>
  testFiles(phase.args).filter((file: any) => file.startsWith('target/test-bundles/')).map((file: any) => [file, bundledFiles(file)]),
))) + '\n');
console.log(`[run-bun-tests] ${testKind} shard ${shard.index}/${shard.count}: ${selected.length} groups, estimated ${Math.round(manifest.reduce((sum: any, phase: any) => sum + phase.estimatedMs, 0) / 1000)}s`);
if (process.env.MYCO_RUNNER_PLAN_FILE) {
  fs.writeFileSync(process.env.MYCO_RUNNER_PLAN_FILE, JSON.stringify(manifest, null, 2) + '\n');
}

if (process.env.MYCO_RUNNER_MATRIX_PLAN_FILE) {
  if (process.env.MYCO_RUNNER_DRY_RUN !== '1') throw new Error('Matrix plans require dry-run mode');
  const matrix = {
    full: phaseManifest(selectPhases('all', { index: 1, count: 1 })),
    ordinary: workflow.jobs.tests.strategy.matrix.include.map(({ kind, shard }: any) => ({
      kind, shard, phases: phaseManifest(selectPhases(kind, parseShard(shard))),
    })),

  };
  fs.writeFileSync(process.env.MYCO_RUNNER_MATRIX_PLAN_FILE, JSON.stringify(matrix) + '\n');
}

// Audit the computed phase plan without executing. Lets a reviewer (or a CI
// guard) confirm every test file lands in exactly one phase — catching a file
// listed in both SOLO_NODE_FILES and a NO_ISOLATE group, which would otherwise
// run twice (once solo, once in the shared no-isolate process it was moved out
// of).
if (process.env.MYCO_RUNNER_DRY_RUN === '1') {
  const seen = new Map();
  for (const phase of [...nonDomPhases, ...(dom ? [{ label: 'jsdom', args: dom, isolate: true }] : [])]) {
    const files = sourceFiles(phase.args);
    console.log(`[dry-run] ${phase.isolate ? 'isolate' : 'shared '} ${phase.label}: ${files.length} file(s)`);
    for (const file of files) {
      console.log(`           ${file}`);
      seen.set(file, (seen.get(file) ?? 0) + 1);
    }
  }
  const duplicated = [...seen.entries()].filter(([, count]: any) => count > 1);
  if (duplicated.length > 0) {
    console.error(`[dry-run] FAIL — files scheduled in more than one phase:`);
    for (const [file, count] of duplicated) console.error(`  ${count}× ${file}`);
    process.exit(1);
  }
  console.log('[dry-run] OK — no file scheduled in more than one phase');
  process.exit(0);
}

const phaseReports: any[] = [];
const NODE_PRELOAD = './tests/setup/sandbox-preload.ts';
const DOM_PRELOADS = ['./tests/setup/jsdom.ts', NODE_PRELOAD];

let nonDomStatus = 0;
for (const phase of nonDomPhases) {
  const status = await runPhase(phase.label, phase.args, [NODE_PRELOAD], { isolate: phase.isolate, files: groupFiles(phase.args) });
  nonDomStatus ||= status;
  phaseReports.push({
    label: phase.label,
    file: reportPath(phase.label),
    log: logPath(phase.label),
  });
}

let domStatus = 0;
if (dom !== null) {
  stripDuplicateReact();
  domStatus = await runPhase(
    'jsdom',
    dom,
    DOM_PRELOADS,
    { isolate: true, files: groupFiles(dom) },
  );
  phaseReports.push({
    label: 'jsdom',
    file: reportPath('jsdom'),
    log: logPath('jsdom'),
  });
}

function readJunitEvidence(file: any) {
  const xml = fs.readFileSync(file, 'utf8');
  const parser = new SaxesParser();
  let root = '';
  let suiteCount = 0;
  let suiteDepth = 0;
  let declaredTests = 0;
  let caseCount = 0;
  let declaredFailures = 0;
  let failureNodes = 0;
  parser.on('error', (error: any) => { throw error; });
  parser.on('opentag', ({ name, attributes }: any) => {
    if (!root) root = name;
    if (name === 'testsuite') {
      suiteCount += 1;
      if (suiteDepth === 0) {
        for (const field of ['tests', 'failures']) {
          if (!/^\d+$/.test(attributes[field] ?? '')) throw new Error(`testsuite ${field} must be a nonnegative integer`);
        }
        if (attributes.errors !== undefined && !/^\d+$/.test(attributes.errors)) throw new Error('testsuite errors must be a nonnegative integer');
        declaredTests += Number(attributes.tests);
        declaredFailures += Number(attributes.failures) + Number(attributes.errors ?? 0);
      }
      suiteDepth += 1;
    }
    if (name === 'testcase') caseCount += 1;
    if (name === 'failure' || name === 'error') failureNodes += 1;
  });
  parser.on('closetag', ({ name }: any) => { if (name === 'testsuite') suiteDepth -= 1; });
  parser.write(xml).close();
  if (!['testsuites', 'testsuite'].includes(root) || suiteCount === 0) throw new Error('missing JUnit testsuite');
  if (declaredTests === 0 || caseCount === 0) throw new Error('JUnit records zero executed tests');
  if (caseCount !== declaredTests) throw new Error(`JUnit declares ${declaredTests} tests but records ${caseCount} testcases`);
  return Math.max(declaredFailures, failureNodes);
}

function outputHasFailureMarker(text: any) {
  const log = stripVTControlCharacters(text);
  return /^\s*[1-9]\d*\s+(?:fail|error)\b/m.test(log)
    || /^\(fail\)\s+/m.test(log)
    || /^error:\s+\S/m.test(log);
}

function readLogEvidence(file: any) {
  return outputHasFailureMarker(fs.readFileSync(file, 'utf8'));
}

function evaluatePhaseEvidence(reports: any) {
  let failures = 0;
  const invalid: any[] = [];
  for (const { label, file, log } of reports) {
    try { failures += readJunitEvidence(file); }
    catch (error: any) { invalid.push(`${label} JUnit ${file}: ${error.message}`); }
    try {
      if (readLogEvidence(log)) invalid.push(`${label} log ${log}: Bun reported a failure or error`);
    } catch (error: any) { invalid.push(`${label} log ${log}: ${error.message}`); }
  }
  return { failures, invalid };
}

const { failures: junitFailureCount, invalid: invalidEvidence } = evaluatePhaseEvidence(phaseReports);
const exitCode = nonDomStatus || domStatus || (observedFailure || junitFailureCount > 0 || invalidEvidence.length > 0 || reportFailurePersistenceError ? 1 : 0);
if (exitCode !== 0) {
  for (const issue of invalidEvidence) console.error(`[run-bun-tests] FAIL: ${issue}`);
  if (junitFailureCount > 0 && (nonDomStatus || domStatus) === 0) {
    // bun exited 0 but JUnit reports failures — the false-green scenario.
    console.error(
      `\n[run-bun-tests] FAIL: bun exited 0 but JUnit aggregated ${junitFailureCount} failure(s)/error(s) across ${phaseReports.length} phase(s). Exiting non-zero.`,
    );
  }
  printFailureSummary(phaseReports);
  printOverBudgetSummary();
}
process.exitCode = exitCode;
