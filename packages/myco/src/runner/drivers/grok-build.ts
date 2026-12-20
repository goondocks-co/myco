/**
 * Grok Build's home directory, as a run reads it, and the check every launch passes before its session starts.
 *
 * Grok Build reads its settings, rules, hooks, tool servers and instructions from the directory `GROK_HOME` names, and
 * adds what other agents keep in the user's home. So a run has a home of its own: its settings deny every tool of the
 * harness's own by rule, ask for the rest, read nothing of another agent's and start no agent of their own. A denial
 * holds over any approval from any source, so the machine's own denials are carried and its approvals are not.
 *
 * The run's instructions go into that home: the run's folder is not one the harness trusts, so it reads no
 * instructions there.
 *
 * The login stays where it is. The harness refreshes it in place, so the run is pointed at the machine's own file; a
 * stored key is used instead only where no login is in reach, since a login is preferred to a key.
 *
 * Settings the harness does not understand are skipped without an error. So before a session starts the harness is
 * asked, under the run's exact environment and folder, what it loaded, and a run whose answer is not the one written
 * here does not start. The denials are given on its command line too, where no later change to a file reaches them.
 */
import nodeFs from 'node:fs';
const { existsSync, readFileSync, statSync, writeFileSync } = nodeFs;
import { dirname, isAbsolute, join } from 'node:path';
import { parse, stringify, type TomlTableWithoutBigInt } from 'smol-toml';
import type { LaunchSpec } from '../events.js';
import { credentialFile, harnessById } from '../harnesses.js';
import { RUN_INSTRUCTIONS_FILES } from '../mcp-config.js';
import { spawnOwnedGroup } from '../process-group.js';
import { runnerRequestSignal } from '../request.js';
import type { LaunchCheck, PreparedRunHome } from './run-home.js';
import { numberOf, recordOf, stringOf } from './stream.js';

const CONFIG_FILE = 'config.toml';
/** The instructions file the harness reads in its home. */
const INSTRUCTIONS_FILE = 'AGENTS.md';
/** The variable naming the file the harness signs in with. */
const LOGIN_VARIABLE = 'GROK_AUTH_PATH';

/** The harness's own tools, each denied whole: a run works through Myco's tools alone. */
export const GROK_DENIED_TOOLS: readonly string[] = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Task'];

/** What it reads of each other agent's configuration, every part of it off. */
const COMPAT_OFF = {
  claude: { skills: false, rules: false, agents: false, mcps: false, hooks: false, sessions: false },
  cursor: { skills: false, rules: false, agents: false, mcps: false, hooks: false, sessions: false },
  codex: { skills: false, hooks: false, sessions: false },
};

/** The settings of a run beside its rules. */
const RUN_SETTINGS = {
  ui: { permission_mode: 'ask' },
  subagents: { enabled: false },
  // Its script tool starts agents that the setting above does not stop, and goes with workflows.
  workflows: { enabled: false },
  skills: { ignore: ['~/.agents'] },
  cli: { auto_update: false },
  features: { telemetry: false },
  // Without this mark it offers to import another agent's settings into the run's.
  claude_compat: { imported: true },
  compat: COMPAT_OFF,
};

/** The organization's two settings files, which the harness reads beside its own in its home and in the folder of the whole machine. */
const POLICY_FILES = ['requirements.toml', 'managed_config.toml'];
/** Where the harness reads the settings of everyone on the machine, under any home. */
const SYSTEM_FOLDER = '/etc/grok';

/** The permission table of one of the machine's settings files, null where it has none; a file that cannot be read is an error, never none. */
function permissionAt(at: string): Record<string, unknown> | null {
  if (!existsSync(at)) return null;
  try { return recordOf(parse(readFileSync(at, 'utf8')).permission); } catch (error) {
    throw new Error(`the machine's Grok Build settings (${at}) cannot be read, so the rules in them cannot be kept: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The denials the machine's own settings hold, in both forms the harness reads. Those of the whole machine reach a run by themselves, so they are only read. */
function machineDenials(machineHome: string): { deny: unknown[]; rules: unknown[] } {
  for (const file of POLICY_FILES) permissionAt(join(SYSTEM_FOLDER, file));
  const tables = [CONFIG_FILE, ...POLICY_FILES].map((file) => permissionAt(join(machineHome, file)));
  return {
    deny: tables.flatMap((permission) => [permission?.deny ?? []].flat()),
    rules: tables.flatMap((permission) => [permission?.rules ?? []].flat()).filter((rule) => recordOf(rule)?.action === 'deny'),
  };
}

/** The rules the command line takes as they are written: it reads a comma as the end of one rule, so a rule that holds one is in the settings alone. */
const denyFlags = (deny: readonly unknown[]): string[] =>
  deny.filter((rule): rule is string => typeof rule === 'string' && !rule.includes(',')).map((rule) => `--deny=${rule}`);

/** Write a run's home and answer how it is signed in and checked. */
export function prepareGrokRunHome(home: string, spec: LaunchSpec): PreparedRunHome {
  const login = credentialFile(harnessById('grok-build')!)!;
  const machine = machineDenials(dirname(login));
  const deny = [...new Set([...GROK_DENIED_TOOLS, ...machine.deny])];
  const config = join(home, CONFIG_FILE);
  const settings = { ...RUN_SETTINGS, permission: { deny, ...(machine.rules.length === 0 ? {} : { rules: machine.rules }) } };
  writeFileSync(config, stringify(settings as TomlTableWithoutBigInt), { mode: 0o600 });
  const given = RUN_INSTRUCTIONS_FILES.map((name) => join(spec.scratchDir, name)).find((file) => existsSync(file));
  const instructions = given === undefined ? null : join(home, INSTRUCTIONS_FILE);
  if (given !== undefined) writeFileSync(join(home, INSTRUCTIONS_FILE), readFileSync(given), { mode: 0o600 });
  return {
    env: Object.keys(spec.credentialEnv).length > 0 ? {} : { [LOGIN_VARIABLE]: login },
    args: denyFlags(deny),
    // Its background service, which holds the run's key, leads a group of its own and outlives it.
    detaches: true,
    refusal: async (launch) => {
      const refused = refusalOf(await inspected(launch), { config, instructions, rules: deny.length + machine.rules.length, folders: [home, dirname(login), SYSTEM_FOLDER] });
      return refused === null ? null : `Grok Build was not started for this run: ${refused}`;
    },
  };
}

/** What the harness says it loaded for this launch; null where it gave no answer within a harness probe's time. */
async function inspected({ command, env, cwd, runDirectory, signal }: LaunchCheck): Promise<unknown> {
  const owner = spawnOwnedGroup(command, ['inspect', '--json'], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] },
    runnerRequestSignal(signal), runDirectory);
  let printed = '';
  owner.child.stdout?.setEncoding('utf8');
  owner.child.stdout?.on('data', (chunk: string) => { printed += chunk; });
  try {
    owner.assertStarted();
    if (await owner.exit !== 0) return null;
    return JSON.parse(printed) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  } finally { await owner.dispose(); }
}

/** Whether two paths are one file, however each is spelled: the harness prints a name in the case it looked for. */
function sameFile(a: string, b: string): boolean {
  try {
    const [left, right] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })];
    return left.dev === right.dev && left.ino === right.ino;
  } catch { return false; }
}

/** How a rule source that is a settings file of the harness's own is marked after its path. */
const CONFIG_SOURCE = / \(config\)$/;
/** Whether a skipped rule is another agent's: named as another agent's settings name theirs, or as a whole file outside the harness's own folders. */
const anothersRule = (rule: string, folders: readonly string[]): boolean => rule.startsWith('permissions.')
  || (isAbsolute(rule) && existsSync(rule) && !folders.some((folder) => dirname(rule) === folder || sameFile(dirname(rule), folder)));
/** The one warning the run's own settings cause: the harness heeds the import mark and does not list it among its settings. */
const expectedWarning = (warning: Record<string, unknown> | null): boolean => warning?.kind === 'unknown-field' && warning.path === 'claude_compat';

/** What a run's home holds, which the harness's answer must show it loaded, and the folders of the harness's own settings. */
interface WrittenHome { config: string; instructions: string | null; rules: number; folders: readonly string[] }

/** Why a launch that answered this must not start its session, in words a person can act on; null where it may. */
function refusalOf(answer: unknown, written: WrittenHome): string | null {
  const found = recordOf(answer);
  const permissions = recordOf(found?.permissions);
  const loaded = numberOf(permissions?.loaded);
  const lists = [permissions?.sources, permissions?.skipped, found?.hooks, found?.mcpServers, found?.projectInstructions, found?.configWarnings ?? []];
  if (loaded === null || !lists.every(Array.isArray)) return 'its answer to grok inspect could not be read. Run grok inspect --json on this runner, and update Grok Build or Myco if it fails or looks different';
  const [sources, skipped, hooks, servers, files, warnings] = lists as unknown[][];
  if (!sources!.some((source) => typeof source === 'string' && CONFIG_SOURCE.test(source) && sameFile(source.replace(CONFIG_SOURCE, ''), written.config))) {
    return 'it did not read the settings written for the run, so nothing would hold the run to its rules. Check this runner’s Grok Build version';
  }
  const rule = skipped!.map(recordOf).find((entry) => !anothersRule(stringOf(entry?.rule) ?? '', written.folders));
  if (rule !== undefined) return `it skipped a rule (${stringOf(rule?.rule) ?? 'unnamed'}: ${stringOf(rule?.reason) ?? 'no reason given'}). Correct or remove that rule in this machine’s Grok Build settings`;
  const warning = warnings!.map(recordOf).find((entry) => !expectedWarning(entry));
  if (warning !== undefined) return `a setting did not load (${stringOf(warning?.path) ?? 'unnamed'}: ${stringOf(warning?.reason) ?? 'no reason given'}). Correct it in ${SYSTEM_FOLDER} if it is set there, or check this runner’s Grok Build version`;
  if (loaded < written.rules) return `it loaded ${loaded} of the ${written.rules} rules written for the run. Check this runner’s Grok Build version`;
  const enabled = (entries: unknown[]): Array<Record<string, unknown>> => entries.map((entry) => recordOf(entry) ?? {}).filter((entry) => entry.disabled !== true);
  const placeOf = (entry: Record<string, unknown>): string => stringOf(entry.path) ?? stringOf(recordOf(entry.source)?.path) ?? 'a place it did not name';
  const [hook] = enabled(hooks!);
  if (hook !== undefined) return `a hook that is not the run’s is on (${stringOf(hook.target) ?? 'unnamed'}, from ${placeOf(hook)}). Remove it or turn it off`;
  const [server] = enabled(servers!);
  if (server !== undefined) return `a tool server that is not the run’s is on (${stringOf(server.name) ?? 'unnamed'}, from ${placeOf(server)}). Remove it or turn it off`;
  const read = enabled(files!).map(placeOf);
  const foreign = read.find((file) => written.instructions === null || !sameFile(file, written.instructions));
  if (foreign !== undefined) return `it would read instructions that are not the run’s (${foreign}). Move that file out of its reach`;
  return written.instructions !== null && read.length === 0 ? 'it did not read the run’s instructions. Check this runner’s Grok Build version' : null;
}
