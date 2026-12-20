// Download the last N green full runs (the nightly) that ran the current node matrix, replace the recorded
// runs, and merge those times into scripts/test-durations.json. Only a full run measures every file: a main push
// leaves out the heavy and scale suites, so their weights would never be measured again. `--runs <id>...` names the
// runs instead, such as a pull request's full run, when too few nightlies have run the current matrix.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTestBudget } from './check-test-budget.ts';
import { canRebaselineNodeDurations, type NodeWorkload } from './node-test-durations.ts';
import { testsMatrixInclude, workloadRun } from './node-report-workload.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const named = process.argv[2] === '--runs' ? process.argv.slice(3) : null;
if (named?.some((id) => !/^\d+$/.test(id))) throw new Error('--runs takes workflow run ids');
const count = named?.length ?? Number(process.argv[2] ?? 3);
if (!Number.isSafeInteger(count) || count < 1) throw new Error('refresh count must be a positive integer');

function gh(args: string[]) {
  return execFileSync('gh', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function namedRun(id: string) {
  const { conclusion, jobs, ...run } = JSON.parse(gh(['run', 'view', id, '--json', 'databaseId,url,conclusion,jobs']));
  if (conclusion !== 'success') throw new Error(`run ${id} is not green`);
  // Only a full run has the parity shards; any other run has the same node shards without the heavy and scale suites.
  if (!jobs.some((job: { name: string; conclusion: string }) => /\bparity \(\d+\//.test(job.name) && job.conclusion === 'success')) throw new Error(`run ${id} is not a full run`);
  return run;
}

const listed: unknown = named ? named.map((id) => namedRun(id)) : JSON.parse(gh(['run', 'list', '--branch', 'main', '--workflow', 'nightly.yml', '--status', 'success', '--limit', '40', '--json', 'databaseId,url,displayTitle']));
const include = testsMatrixInclude(fs.readFileSync(path.join(repo, '.github/workflows/ci.yml'), 'utf8'));
const nodeSlots = include.filter((entry) => entry.kind === 'node').length;
if (!Array.isArray(listed)) throw new Error('Expected a workflow run list');
const chosen: { databaseId: number; url: string }[] = [];
for (const run of listed as unknown[]) {
  if (!run || typeof run !== 'object' || !('databaseId' in run) || typeof run.databaseId !== 'number'
    || !('url' in run) || typeof run.url !== 'string') throw new Error('Invalid workflow run');
  if (chosen.length >= count) break;
  const names = gh(['api', '--paginate', `repos/goondocks-co/myco/actions/runs/${run.databaseId}/artifacts`, '--jq', '.artifacts[].name']);
  const nodeArtifacts = names.split('\n').filter((name) => /^test-reports-node-\d+$/.test(name));
  if (nodeArtifacts.length !== nodeSlots) continue;
  chosen.push({ databaseId: run.databaseId, url: run.url });
}
if (chosen.length < count) throw new Error(`found ${chosen.length} green full runs with ${nodeSlots} node shards; need ${count}`);

const downloadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'node-duration-refresh-'));
try {
  const runs = [];
  for (const run of chosen) {
    const dest = path.join(downloadRoot, String(run.databaseId));
    fs.mkdirSync(dest);
    gh(['run', 'download', String(run.databaseId), '--pattern', 'test-reports-node-*', '--dir', dest]);
    runs.push(workloadRun(dest, run.url, include));
    console.log(`recorded ${run.databaseId}: ${runs.at(-1)!.shards.length} node shards`);
  }
  const fixturePath = path.join(repo, 'tests/fixtures/runner/node-ci-durations.json');
  const fixture: NodeWorkload = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  fixture.runs = runs;
  fs.writeFileSync(fixturePath, `${JSON.stringify(fixture)}\n`);
  execFileSync(process.execPath, ['scripts/node-test-durations.ts', 'tests/fixtures/runner/node-ci-durations.json'], { cwd: repo, stdio: 'inherit' });
  const provenancePath = path.join(repo, 'scripts/test-duration-sources.json');
  const sources: string[] = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
  const ids = chosen.map((run) => run.databaseId).join(', ');
  const policy = canRebaselineNodeDurations(fixture)
    ? 'Caps old weights at 1.5x the slowest recorded time for files measured in every run.'
    : 'Keeps the max of the recorded time and the previous weight.';
  const sentence = `ci: node duration refresh from test-reports-node-* artifacts of green full runs ${ids} (${nodeSlots} node shards each). A file's recorded time is its JUnit file-suite time scaled to the phase FINISHED wall time. ${policy}`;
  if (!sources.includes(sentence)) sources.push(sentence);
  fs.writeFileSync(provenancePath, `${JSON.stringify(sources, null, 2)}\n`);
  console.log(sentence);
  for (const refusal of checkTestBudget({ repo, skipRatio: true })) console.log(refusal);
} finally {
  fs.rmSync(downloadRoot, { recursive: true, force: true });
}
