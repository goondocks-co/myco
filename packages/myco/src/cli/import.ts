import { count } from '@goondocks/myco-shared/count-words';
import { SPORE_IMPORT_GUIDANCE } from '@goondocks/myco-shared/setup-guidance';
import { IMPORT_STOP_WORDS } from '@myco/member/import-feedback.js';
/**
 * `myco import` — bring this machine's existing agent history to its Deployment.
 *
 * The same pass runs once automatically when a machine joins. This is the
 * repeatable form, and the reason it exists is that the automatic bound is
 * deliberately narrow: a harness keeps its transcripts for weeks, so the
 * default window is close to the floor on some of them, and a machine whose
 * archive survived longer has history the join-time pass will not reach.
 *
 * What it reports is measured rather than declared: per agent, how many
 * transcripts were found on disk and how many were imported, plus what could
 * not be placed. A store that holds three sessions and a store that was pruned
 * to three both report three found, which is the truth in each case.
 */
import { getMachineId } from '../machine-id.js';
import { importUntilSettled, IMPORT_PACE_PER_MINUTE, type ImportOptions, type ImportReport } from '../member/import.js';
import { runLegacyImport, type LegacyImportReport } from '../member/legacy-import.js';
import { parseDirectoryMapping, type DirectoryMapping } from '../symbionts/transcript-attribution.js';
import type { FetchLike } from '../member/transport.js';
import { folderTranscriptDiscovery } from '../symbionts/settings-folders.js';

export const IMPORT_HELP = `Usage: myco import [options]

Bring this machine's existing agent transcripts to its Deployment. Runs once
automatically when you join; run it again with a wider window to reach further
back.

Options:
  --days <n>         How far back to look, in days (default: the Deployment's)
  --max <n>          Most sessions per agent (default: the Deployment's)
  --agent <name>     Only this agent's transcripts
  --project <id>     Only this project's
  --server <url>     Which Deployment, when this machine belongs to several
  --legacy <path>    Also bring a Myco 1.4 vault: its sessions, their titles,
                     prompts, plans, spores and spore history, each into the
                     project of the same id. <path> is a 1.4 home (~/.myco), a
                     grove directory, or a myco.db file; repeat for several.
                     The vault is read, never written. Importing spores and
                     their history requires an admin and Allow spore import
                     in Settings → Advanced (off by default).
  --map <dir>=<root> Import transcripts recorded in <dir> (or, with a trailing
                     *, in every sibling directory named like it) into the
                     project connected at <root>. For worktrees that no longer
                     exist; repeat for several.
  --dry-run          Report what would be imported, and import nothing
  --help             Show this message
`;

interface Parsed {
  error?: string;
  help?: true;
  options: ImportOptions;
  legacy?: string[];
}

const POSITIVE = /^[1-9][0-9]{0,6}$/;

export function parseArgs(args: readonly string[]): Parsed {
  const options: ImportOptions = {};
  const legacy: string[] = [];
  const mappings: DirectoryMapping[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const value = (): string | undefined => args[i + 1];
    switch (arg) {
      case '--help': case '-h':
        return { help: true, options };
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--days': case '--max': {
        const raw = value();
        if (raw === undefined || !POSITIVE.test(raw)) return { error: `${arg} needs a whole number of at least 1`, options };
        if (arg === '--days') options.windowDays = Number(raw); else options.maxPerAgent = Number(raw);
        i += 1;
        break;
      }
      case '--agent': case '--project': case '--server': {
        const raw = value();
        // The value is never echoed back: a mistyped flag should not print
        // whatever followed it into a shell history or a log.
        if (raw === undefined || raw.startsWith('--')) return { error: `${arg} needs a value`, options };
        if (arg === '--agent') options.agent = raw;
        else if (arg === '--project') options.project = raw;
        else options.serverUrl = raw;
        i += 1;
        break;
      }
      case '--legacy': {
        const raw = value();
        if (raw === undefined || raw.startsWith('--')) return { error: `${arg} needs a path`, options };
        legacy.push(raw);
        i += 1;
        break;
      }
      case '--map': {
        const raw = value();
        const mapping = raw === undefined ? null : parseDirectoryMapping(raw);
        if (mapping === null) return { error: `${arg} needs <dir>=<root>, both absolute`, options };
        mappings.push(mapping);
        i += 1;
        break;
      }
      default:
        return { error: `unknown option ${arg}`, options };
    }
  }
  if (mappings.length > 0) options.mappings = mappings;
  return legacy.length > 0 ? { options, legacy } : { options };
}

export interface ImportCliDeps {
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  cwd?: string;
  mycoHome?: string;
  machineId?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  signal?: AbortSignal;
}

/**
 * What a person is told about each transcript that was not imported.
 *
 * The Deployment answers stable names, which are the right shape for a wire
 * and the wrong one for a screen: "session_held" and "cap" describe the rule
 * that fired rather than what happened to the person's history. An unmapped
 * name is deliberately not printed raw — it is counted as skipped, so a new
 * reason added on the server reads as vague rather than as jargon until
 * somebody gives it words.
 */
const SKIP_WORDS: Readonly<Record<string, string>> = {
  held: 'already here',
  session_held: 'already here under another name',
  tombstoned: 'deleted from this Deployment',
  vault_sourced: 'already brought from Myco 1.4',
  replaced: 'the file changed since it was written',
  'another-member': 'captured by another person who uses this computer',
  cut: 'the file changed while it was being sent, so its end may be missing',
  window: 'older than this Deployment reaches back',
  cap: 'past the per-agent limit',
  quota: 'refused for the Deployment\'s storage quota; update the Deployment',
};

/** What a person is told about a pass that stopped early, in the same vocabulary. */
export const STOPPED_WORDS = IMPORT_STOP_WORDS;

export const stoppedByLine = (cause: string): string => `stoppedBy: ${cause}`;

const causeLines = (causes: Record<string, number> | undefined, singular: string, plural: string, stopped: boolean | string): string[] =>
  Object.entries(causes ?? {}).map(([cause, n]) => {
    const group = `${n} ${n === 1 ? singular : plural}: ${cause}`;
    return (stopped === true || stopped === cause) ? stoppedByLine(group) : `  ${group}`;
  });

const skipWords = (reason: string, n: number): string => `${n} ${SKIP_WORDS[reason] ?? 'skipped'}`;

/** The unbound directories a report names, busiest first. */
const UNBOUND_DIRECTORIES_SHOWN = 20;

/** Every line the report is worth printing as, in the order a person reads them. */
export function reportLines(report: ImportReport, dryRun: boolean): string[] {
  const lines: string[] = [];
  if (report.refused !== undefined) return [`1 import refused: ${report.refused}`, stoppedByLine(`${report.refused}; resolve this and run the same command again`)];
  const verb = dryRun ? 'would import' : 'imported';
  for (const project of report.projects) {
    lines.push(`${project.projectId} (${project.root})`);
    if (project.notAttempted) { lines.push('  not attempted; run the import again to bring this project'); continue; }
    for (const agent of project.agents) {
      const notes = Object.entries(agent.skipped).map(([reason, n]) => skipWords(reason, n));
      if (agent.vanished > 0) notes.push(`${agent.vanished} removed before they could be sent`);
      if (agent.trimmed > 0) notes.push(`${agent.trimmed} past the offer limit`);
      lines.push(`  ${agent.agent}: ${agent.found} found, ${agent.imported} ${verb}${notes.length === 0 ? '' : ` (${notes.join(', ')})`}`);
    }
    const stopped = project.endedBy !== undefined && !project.continued;
    const groups = Object.entries(project.causes ?? {});
    lines.push(...causeLines(project.causes, 'import problem', 'import problems', stopped));
    if (stopped && groups.length === 0) lines.push(stoppedByLine(project.stoppedBy ?? report.stoppedBy ?? STOPPED_WORDS[project.endedBy!] ?? STOPPED_WORDS.failed!));
  }
  if (report.stoppedBy !== undefined && !report.projects.some((p) => p.endedBy !== undefined && !p.continued)) lines.push(stoppedByLine(report.stoppedBy));
  if (report.active > 0) lines.push(`${report.active} transcripts are still being written and were left to the agent writing them.`);
  if (report.unattributable > 0) lines.push(`${report.unattributable} transcripts name no project and were left alone.`);
  if (report.dropped > 0) lines.push(`${report.dropped} transcripts are scratchpad, sub-agent or automation runs that capture leaves out, and were left out here too.`);
  if (report.excluded > 0) lines.push(`${report.excluded} transcripts belong to sessions deleted in Myco 1.4 and were left out.`);
  if (report.unbound > 0) {
    lines.push(`${report.unbound} transcripts belong to projects this Deployment does not hold:`);
    const dirs = Object.entries(report.unboundDirectories).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [dir, n] of dirs.slice(0, UNBOUND_DIRECTORIES_SHOWN)) lines.push(`  ${n} in ${dir}`);
    if (dirs.length > UNBOUND_DIRECTORIES_SHOWN) lines.push(`  and ${dirs.length - UNBOUND_DIRECTORIES_SHOWN} more directories`);
    if (report.mappable !== 0) lines.push('For a removed checkout, use --map <recorded-directory>=<connected-repository-root>.');
  }
  if (report.narrowed !== undefined) lines.push(`Skipped by --project: ${report.narrowed.join(', ')}.`);
  if (lines.length === 0) lines.push('Nothing to import.');
  return lines;
}

/**
 * Run the import and report it.
 *
 * The outcome is RETURNED, never written to `process.exitCode` here: a verb
 * that stamps the process it runs in cannot be called twice in one process, and
 * `cli.ts` is the one place that knows this invocation is the whole purpose.
 */
async function runImportCommand(args: readonly string[], deps: ImportCliDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? ((l) => process.stdout.write(`${l}\n`));
  const err = deps.stderr ?? ((l) => process.stderr.write(`${l}\n`));

  const refuse = (reason: string): false => {
    err(`myco import: ${reason}`);
    out(`1 import refused: ${reason}`);
    out(stoppedByLine(`${reason}; resolve this and run the same command again`));
    return false;
  };

  const parsed = parseArgs(args);
  if (parsed.error !== undefined) { err(`myco import: ${parsed.error}`); return false; }
  if (parsed.help === true) { out(IMPORT_HELP.trimEnd()); return true; }

  const machineId = deps.machineId ?? getMachineId();
  const dryRun = parsed.options.dryRun === true;
  let exclude: ReadonlySet<string> | undefined;
  let legacyComplete = true;
  if (parsed.legacy !== undefined) {
    const legacy = await runLegacyImport(
      { sources: parsed.legacy, serverUrl: parsed.options.serverUrl, dryRun, project: parsed.options.project },
      { fetch: deps.fetch, now: deps.now, mycoHome: deps.mycoHome, machineId, sleep: deps.sleep, signal: deps.signal, pace: IMPORT_PACE_PER_MINUTE, progress: (l) => err(`myco import: ${l}`) },
    );
    if (legacy.refused !== undefined) { for (const line of legacyReportLines(legacy, dryRun)) out(line); return refuse(legacy.refused); }
    for (const line of legacyReportLines(legacy, dryRun)) out(line);
    legacyComplete = legacyImportComplete(legacy);
    if (deps.signal?.aborted) return false;
    exclude = new Set(legacy.deleted);
  }

  const report = await importUntilSettled({ ...parsed.options, ...(exclude === undefined ? {} : { exclude }) }, {
    fetch: deps.fetch, now: deps.now, cwd: deps.cwd, mycoHome: deps.mycoHome, machineId, sleep: deps.sleep, signal: deps.signal, pace: IMPORT_PACE_PER_MINUTE, discovery: folderTranscriptDiscovery,
    progress: (l) => err(`myco import: ${l}`),
  });
  if (report.refused !== undefined) { return refuse(report.refused); }
  for (const line of reportLines(report, dryRun)) out(line);
  return legacyComplete && transcriptImportComplete(report);
}

/**
 * Whether a 1.4 vault import finished with nothing refused, failed, stopped
 * short, or deleted in 1.4 yet already on the Deployment.
 */
export const legacyImportComplete = (report: LegacyImportReport): boolean =>
  report.projects.every((p) => p.endedBy === undefined && p.refusals.length === 0 && p.failures.length === 0 && p.deletedButHeld.length === 0);

/** Whether a transcript import finished every Project it started, with nothing refused. */
export const transcriptImportComplete = (report: ImportReport): boolean =>
  report.refused === undefined && report.projects.every((p) => p.endedBy === undefined);

/** What a 1.4 vault import came to, per project, in the order a person reads it. */
export function legacyReportLines(report: LegacyImportReport, dryRun: boolean, options: { policySummary?: boolean } = {}): string[] {
  const lines: string[] = [];
  for (const p of report.projects) {
    lines.push(`${p.projectId} (${p.root ?? 'no project root recorded'}) from 1.4: ${count(p.vault.sessions, 'session')}, ${count(p.vault.prompts, 'prompt')}, ${count(p.vault.plans, 'plan')}, ${count(p.vault.spores, 'spore')}, ${count(p.vault.lineage, 'spore history event')}`);
    if (dryRun) {
      lines.push(`  would bring ${count(p.sessions.distinct, 'session')} (${p.sessions.deleted} deleted in 1.4 left out, unless the Deployment already holds them)`);
      if (p.unmatchedDeletes.length > 0) lines.push(`  ${count(p.unmatchedDeletes.length, 'session')} deleted in 1.4 could not be matched to a transcript: ${p.unmatchedDeletes.join(', ')}`);
      for (const [machine, n] of Object.entries(p.otherMachines)) lines.push(`  would leave ${count(n, 'session')} captured on ${machine} to that machine`);
      for (const stored of p.unaliased) lines.push(`  kept stored id: ${stored}`);
      if (p.lineage.malformed > 0) lines.push(`  would skip ${count(p.lineage.malformed, 'spore history event')} in a shape no Deployment takes`);
      continue;
    }
    const s = p.sessions;
    lines.push(`  sessions: ${s.distinct} distinct, ${s.deleted} deleted; ${count(s.transcriptsShipped, 'transcript')} sent, ${s.transcriptsHeld} already here, ${s.fromVault} from the vault; ${s.alreadyHeld} were already here and kept what was captured; ${s.resumed} finished by an earlier run`);
    if (p.sessions.deleted > 0) lines.push(`  ${count(p.sessions.deleted, 'session')} deleted in 1.4 ${p.sessions.deleted === 1 ? 'was' : 'were'} left out, from the vault and from your agents' transcripts`);
    if (p.deletedButHeld.length > 0) lines.push(`  ${count(p.deletedButHeld.length, 'session')} deleted in 1.4 ${p.deletedButHeld.length === 1 ? 'is' : 'are'} already on the Deployment; delete from the dashboard: ${p.deletedButHeld.join(', ')}`);
    if (p.anotherMember.length > 0) lines.push(`  ${count(p.anotherMember.length, 'session was', 'sessions were')} captured by another person who uses this computer and left for them to send`);
    if (p.stillWriting.length > 0) lines.push(`  ${count(p.stillWriting.length, 'session is', 'sessions are')} still being written; run the import again later to finish: ${p.stillWriting.join(', ')}`);
    if (p.unmatchedDeletes.length > 0) lines.push(`  ${count(p.unmatchedDeletes.length, 'session')} deleted in 1.4 could not be matched to a transcript; delete from the dashboard what reappears: ${p.unmatchedDeletes.join(', ')}`);
    for (const [machine, n] of Object.entries(p.otherMachines)) lines.push(`  ${count(n, 'session was', 'sessions were')} captured on ${machine}, not this machine; run \`myco import --legacy <this vault>\` on ${machine} for the rest`);
    lines.push(`  sent ${count(p.prompts, 'prompt')}, ${count(p.responses, 'response')}, ${count(p.plans.sent, 'plan')} (${p.plans.empty} empty, ${p.plans.unsent} of deleted or unknown sessions)`);
    lines.push(`  spores: ${p.spores.saved} saved, ${p.spores.duplicate} already here${p.spores.refused > 0 ? `, ${p.spores.refused} refused` : ''}; history: ${p.lineage.recorded} recorded, ${p.lineage.duplicate} already here${p.lineage.refused > 0 ? `, ${p.lineage.refused} refused` : ''}`);
    if ((p.spores.kept ?? 0) > 0) lines.push(`  spores: ${p.spores.kept} kept with existing source links`);
    for (const stored of p.unaliased) lines.push(`  kept stored id: ${stored}`);
    const groups = Object.entries(p.causes ?? {});
    lines.push(...causeLines(p.causes, 'record or upload', 'records or uploads', p.endedBy === undefined ? false : p.stoppedBy ?? true));
    if (p.endedBy !== undefined && groups.length === 0) lines.push(`  ${stoppedByLine(p.stoppedBy ?? STOPPED_WORDS[p.endedBy] ?? STOPPED_WORDS.failed!)}`);
    if (p.malformed.length > 0) lines.push(`  ${count(p.malformed.length, 'spore history record')} skipped: the stored shape is not accepted; keep the original vault for recovery`);
    for (const malformed of p.malformed) lines.push(`  skipped ${malformed}`);
    for (const refusal of p.refusals) lines.push(`  refused ${refusal}`);
    for (const failure of p.failures) lines.push(`  failed ${failure}; run the import again to retry it`);
    if (p.notAttempted !== undefined) lines.push(`  not attempted: ${count(p.notAttempted.sessions, 'session')}, ${count(p.notAttempted.spores, 'spore')}, ${count(p.notAttempted.lineage, 'spore history event')}; run the import again to bring them`);
  }
  if (!dryRun && options.policySummary !== false) {
    const summary = legacyPolicySummary(report.projects);
    if (summary !== null) lines.push(summary);
  }
  if (report.projects.length === 0) lines.push('The 1.4 vault holds nothing to import.');
  return lines;
}

/** One summary for the knowledge the Deployment chose to leave in the vault. */
export function legacyPolicySummary(projects: LegacyImportReport['projects']): string | null {
  const counts = projects.reduce((total, p) => ({ spores: total.spores + (p.spores.notImported ?? 0), lineage: total.lineage + (p.lineage.notImported ?? 0) }), { spores: 0, lineage: 0 });
  return counts.spores + counts.lineage === 0 ? null
    : `${counts.spores} spore${counts.spores === 1 ? '' : 's'} and ${counts.lineage} spore history event${counts.lineage === 1 ? '' : 's'} stayed in the 1.4 vault, not imported by this Deployment's settings. `
      + 'This Deployment does not import 1.4 spores unless an admin allows it. ' + SPORE_IMPORT_GUIDANCE + ' The vault is left untouched.';
}

/** Ctrl-C stops requests and leaves acknowledged progress available to the next run. */
export async function withImportInterrupt<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal !== undefined) return work(signal);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  try { return await work(controller.signal); }
  finally { process.off('SIGINT', stop); }
}

export async function run(args: readonly string[], deps: ImportCliDeps = {}): Promise<boolean> {
  return withImportInterrupt(deps.signal, (signal) => runImportCommand(args, { ...deps, signal }));
}
