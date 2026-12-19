// The pull request gate stays inside one runner-time budget, and the test suite does not grow while it is
// already larger than the product. Usage: npm run check:test-budget, or
// node scripts/check-test-budget.ts [base-ref]   (base: $BASE_SHA, else origin/main)
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recordedNodeDurations, type NodeWorkload } from './node-test-durations.ts';

export interface PlannedPhase { files?: string[]; estimatedMs?: number }
export interface PlannedShard { kind: string; phases?: PlannedPhase[] }
export interface PlannedMatrix { ordinary?: PlannedShard[] }
export interface LineCounts { test: number; product: number }
export interface BudgetCheck {
  repo?: string;
  base?: string;
  plan?: PlannedMatrix;
  declared?: Record<string, number>;
  recorded?: Record<string, number>;
  budgetMs?: number;
  skipRatio?: boolean;
  skipPlan?: boolean;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIVE_MINUTES_MS = 5 * 60 * 1000;

/** Pull request node runner time the build job allows. The planned time after demotion, rounded up to 5 minutes. */
export const PR_NODE_RUNNER_BUDGET_MS: number = 7_200_000;
/** A pull request file with no recorded CI time is charged at least this much. */
export const UNRECORDED_PR_FILE_FLOOR_MS: number = 5_000;

export function roundUpFiveMinutes(milliseconds: number): number {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) throw new Error(`Planned runner time must be a nonnegative number, got ${milliseconds}`);
  return Math.ceil(milliseconds / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
}

/** Node files in a shard-planner matrix. DOM phases are not included. */
export function nodePlanFiles(matrix: PlannedMatrix): string[] {
  const shards = (matrix?.ordinary ?? []).filter((entry) => entry.kind === 'node');
  return shards.flatMap((shard) => (shard.phases ?? []).flatMap((phase) => phase.files ?? []));
}

/**
 * Charge each pull request file at the larger of its declared weight and its recorded CI time.
 * A file with no recorded time is charged at least `floor`. `atFloor` names those files.
 */
export function chargeNodeFiles(files: string[], declared: Record<string, number>, recorded: Record<string, number>, floor: number = UNRECORDED_PR_FILE_FLOOR_MS): { total: number; atFloor: string[] } {
  const atFloor = [];
  let total = 0;
  for (const file of files) {
    const declaredMs = declared?.[file];
    const known = Number.isFinite(declaredMs) && declaredMs > 0 ? declaredMs : 0;
    const recordedMs = recorded?.[file];
    if (recordedMs === undefined) {
      if (known < floor) atFloor.push(file);
      total += Math.max(known, floor);
    } else {
      total += Math.max(known, recordedMs);
    }
  }
  return { total, atFloor };
}

export function formatRunnerTime(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${seconds}s (${minutes}m ${rest}s)`;
}

export function runnerBudgetRefusal(actualMs: number, budgetMs: number = PR_NODE_RUNNER_BUDGET_MS, floorFiles: string[] = []): string {
  const floorNote = floorFiles.length === 0 ? ''
    : ` Files charged at the ${formatRunnerTime(UNRECORDED_PR_FILE_FLOOR_MS)} floor, because they have no recorded CI time: ${floorFiles.join(', ')}.`;
  return `Pull request node runner time is ${formatRunnerTime(actualMs)}, over the ${formatRunnerTime(budgetMs)} budget.${floorNote} `
    + 'Make room by deleting or demoting tests, never by raising the budget.';
}

/** Throws the runner-time refusal when the plan is over the budget. */
export function assertRunnerBudget(actualMs: number, budgetMs: number = PR_NODE_RUNNER_BUDGET_MS, floorFiles: string[] = []): void {
  if (actualMs <= budgetMs) return;
  throw new Error(runnerBudgetRefusal(actualMs, budgetMs, floorFiles));
}

export function isTestLineFile(file: string): boolean {
  return /^tests\/.*\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/.test(file);
}

export function isProductLineFile(file: string): boolean {
  if (file.includes('.generated.')) return false;
  return /^packages\/[^/]+\/src\/.*\.(?:ts|tsx)$/.test(file) || /^packages\/[^/]+\/ui\/src\/.*\.(?:ts|tsx)$/.test(file);
}

/** Non-blank lines that are not a comment. An empty file is zero. */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 0;
  let start = 0;
  const consider = (line: string) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/')) return;
    lines += 1;
  };
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    consider(text.slice(start, index));
    start = index + 1;
  }
  if (start < text.length) consider(text.slice(start));
  return lines;
}

export function formatRatio(counts: LineCounts): string {
  if (!(counts.product > 0)) return `undefined (${counts.test} test lines / ${counts.product} product lines)`;
  return `${(counts.test / counts.product).toFixed(3)} (${counts.test} test lines / ${counts.product} product lines)`;
}

/** True when test lines grew and the head ratio is above 1 and higher than the base ratio; deleting product code alone never refuses. */
export function ratioRoseAboveOne(before: LineCounts, after: LineCounts): boolean {
  if (!(before.product > 0) || !(after.product > 0)) return true;
  const aboveOne = after.test > after.product;
  const rose = after.test * before.product > before.test * after.product;
  return aboveOne && rose && after.test > before.test;
}

/** The file that records each test-line allowance the owner approved: `{ "exceptions": { "<id>": { "lines", "approved", "why" } } }`. */
export const RATIO_EXCEPTIONS_FILE = 'scripts/test-ratio-exceptions.json';

function exceptionsAt(repo: string, revision: string): Record<string, { lines: number }> {
  if (git(repo, ['ls-tree', '--name-only', revision, RATIO_EXCEPTIONS_FILE]).trim() === '') return {};
  const exceptions = JSON.parse(git(repo, ['show', `${revision}:${RATIO_EXCEPTIONS_FILE}`])).exceptions;
  for (const [id, entry] of Object.entries(exceptions ?? {})) {
    if (!Number.isSafeInteger((entry as { lines?: unknown }).lines) || (entry as { lines: number }).lines <= 0) throw new Error(`${RATIO_EXCEPTIONS_FILE} at ${revision}: ${id} needs a positive whole number of lines`);
  }
  return exceptions ?? {};
}

/** Test lines the ratio may grow by: only exceptions that HEAD adds and the base lacks, so each one is spent once. */
export function ratioAllowance(repo: string, base: string): number {
  const before = exceptionsAt(repo, base);
  return Object.entries(exceptionsAt(repo, 'HEAD')).filter(([id]) => !(id in before)).reduce((sum, [, entry]) => sum + entry.lines, 0);
}

export function ratioRefusal(before: LineCounts, after: LineCounts): string {
  const added = after.test - before.test;
  return `Test-to-product line ratio rose from ${formatRatio(before)} to ${formatRatio(after)} while above 1.0 `
    + `(${added} test lines added). Make room by deleting test code.`;
}

function git(repo: string, args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Bytes of a git command. Bun's execFileSync rejects the `buffer` encoding Node accepts. */
function gitBytes(repo: string, args: string[], input: string | Buffer) {
  const result = spawnSync('git', ['-C', repo, ...args], { input, maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    const detail = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : String(result.stderr ?? result.error?.message ?? '');
    throw new Error(`git ${args[0] ?? ''} failed: ${detail.trim()}`);
  }
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

/** Test and product line counts at one git revision. Generated product files are excluded. */
export function lineCountsAt(repo: string, revision: string): LineCounts {
  const names = git(repo, ['ls-tree', '-r', '--name-only', revision]).split('\n').filter(Boolean);
  const wanted = names.filter((file) => isTestLineFile(file) || isProductLineFile(file));
  const counts = { test: 0, product: 0 };
  if (wanted.length === 0) return counts;
  const output = gitBytes(repo, ['cat-file', '--batch'], `${wanted.map((file) => `${revision}:${file}`).join('\n')}\n`);
  let offset = 0;
  for (const file of wanted) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) throw new Error(`git cat-file returned no header for ${file}`);
    const header = output.toString('utf8', offset, headerEnd);
    const size = Number(header.split(' ')[2]);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`git cat-file could not read ${revision}:${file} (${header})`);
    const start = headerEnd + 1;
    const text = output.toString('utf8', start, start + size);
    const lines = countLines(text);
    if (isTestLineFile(file)) counts.test += lines;
    else counts.product += lines;
    offset = start + size + 1;
  }
  return counts;
}

function pullRequestPlan(repo: string): PlannedMatrix {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-test-budget-'));
  const planFile = path.join(directory, 'plan.json');
  try {
    const result = spawnSync(process.execPath, ['scripts/run-bun-tests.ts'], {
      cwd: repo,
      env: {
        ...process.env,
        MYCO_TEST_SCOPE: 'pr',
        MYCO_RUNNER_DRY_RUN: '1',
        MYCO_RUNNER_MATRIX_PLAN_FILE: planFile,
        MYCO_RUNNER_REPORT_DIR: directory,
      },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0) {
      throw new Error(`The pull request test plan failed to build (exit ${result.status ?? 'signal'}).\n${result.stderr ?? ''}${result.stdout ?? ''}`);
    }
    return JSON.parse(fs.readFileSync(planFile, 'utf8'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function mergeBase(repo: string, base: string) {
  try {
    return git(repo, ['merge-base', base, 'HEAD']).trim();
  } catch (error) {
    throw new Error(`Cannot find the merge base of ${base} and HEAD. Fetch it first (\`git fetch origin main\`), or pass the base ref. ${error instanceof Error && 'stderr' in error && error.stderr != null ? error.stderr : error instanceof Error ? error.message : String(error)}`);
  }
}

function weightsIn(repo: string) {
  const declared: Record<string, number> = JSON.parse(fs.readFileSync(path.join(repo, 'scripts/test-durations.json'), 'utf8')).files ?? {};
  const workload: NodeWorkload = JSON.parse(fs.readFileSync(path.join(repo, 'tests/fixtures/runner/node-ci-durations.json'), 'utf8'));
  return { declared, recorded: recordedNodeDurations(workload) };
}

/** Returns refusals for one repository. An explicit plan skips the shard planner. */
export function checkTestBudget(options: BudgetCheck = {}): string[] {
  const repo = options.repo ?? repoRoot;
  const refusals = [];
  if (!options.skipPlan) {
    const matrix = options.plan ?? pullRequestPlan(repo);
    const weights = options.declared && options.recorded ? { declared: options.declared, recorded: options.recorded } : weightsIn(repo);
    const charge = chargeNodeFiles(nodePlanFiles(matrix), weights.declared, weights.recorded);
    const budget = options.budgetMs ?? PR_NODE_RUNNER_BUDGET_MS;
    if (charge.total > budget) refusals.push(runnerBudgetRefusal(charge.total, budget, charge.atFloor));
    else console.log(`Pull request node runner time ${formatRunnerTime(charge.total)} is within ${formatRunnerTime(budget)}.`);
  }
  if (!options.skipRatio) {
    const base = mergeBase(repo, options.base ?? 'origin/main');
    const before = lineCountsAt(repo, base);
    const counted = lineCountsAt(repo, 'HEAD');
    const allowance = ratioAllowance(repo, base);
    if (allowance > 0) console.log(`An owner-approved exception in ${RATIO_EXCEPTIONS_FILE} allows ${allowance} more test lines in this change.`);
    const after = { test: counted.test - Math.min(allowance, Math.max(0, counted.test - before.test)), product: counted.product };
    if (ratioRoseAboveOne(before, after)) refusals.push(ratioRefusal(before, after));
    else console.log(`Test-to-product line ratio ${formatRatio(after)} did not rise above 1.0 from ${formatRatio(before)}.`);
  }
  return refusals;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const base = process.argv[2] || process.env.BASE_SHA || 'origin/main';
  if (process.env.GITHUB_ACTIONS && (!/^[a-f0-9]{40}$/.test(base) || /^0{40}$/.test(base))) {
    console.error(`In CI the base must be the commit the change is checked against, as 40 hex characters; got ${JSON.stringify(base)}. `
      + 'Set BASE_SHA to the pull request base (github.event.pull_request.base.sha) or the commit before the push (github.event.before).');
    process.exit(2);
  }
  let refusals;
  try {
    refusals = checkTestBudget({ repo: repoRoot, base });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  if (refusals.length > 0) {
    for (const refusal of refusals) console.error(refusal);
    process.exit(1);
  }
}
