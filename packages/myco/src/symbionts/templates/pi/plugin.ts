/**
 * Myco extension for Pi.
 *
 * Pi already writes an append-only JSONL per session, so this extension writes
 * no transcript of its own: it hands Pi's own file to the Myco binary, which
 * ships it as byte deltas exactly as it does for every other harness. The
 * store stays Pi's and Myco's retention never touches it.
 *
 * The extension makes no network call. It writes nothing and runs `myco hook
 * <verb>`; the binary owns the credential, the spool, the server-held offset
 * and every refusal. With no binary installed the extension is inert.
 *
 * Pi has no MCP, so Myco's tools are registered natively — enumerated from
 * `myco tool list` at session start rather than declared here, so there is one
 * definition of a tool and a drifted copy cannot exist.
 */
// myco:plugin-marker — Myco owns this file; `myco remove` deletes it while it carries this line.
// myco:member-plugin — a global Myco plugin steps aside for a project that carries this line.
import { spawnSync as startSync, type SpawnSyncReturns } from "node:child_process";
import nodeFs from 'node:fs';
const { accessSync, appendFileSync, closeSync, fstatSync, readSync, renameSync, rmdirSync, readdirSync, constants: fsConstants, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } = nodeFs;
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Type } from "@sinclair/typebox";

// <myco:shared-helpers>
// ---------------------------------------------------------------------------
// Shared plugin helpers — the whole of a native plugin's contact with Myco.
//
// This block is maintained in
//   src/symbionts/templates/_shared/plugin-helpers.ts.snippet
// and injected into each plugin file at install time by SymbiontInstaller.
// The plugin files on disk also carry an inline copy between the
// `// <myco:shared-helpers>` markers so they stay valid TypeScript for
// Vitest imports; a unit test enforces the inline copy matches the snippet.
//
// A plugin makes NO network call. It writes transcript lines and it runs the
// Myco binary's hook verbs. The binary owns credential resolution, the
// write-ahead spool, the offline latch, blob spill, the server-held offset and
// every refusal code; a second implementation of those inside a harness
// runtime would be a second member, and the wire contract only has one.
//
// Contract: the containing file has already defined imports for
//   `readFileSync`, `appendFileSync`, `mkdirSync`, `statSync`, `lstatSync`,
//   `accessSync`,
//   `openSync`, `closeSync`, `writeSync`, `unlinkSync`, `fstatSync`, `readSync`,
//   `renameSync`, `rmdirSync`, `readdirSync`,
//   `constants as fsConstants`, `join`, `dirname`, `resolve`, `homedir`,
//   `spawnSync as startSync`
// and nothing else from the outer file.
//
// Export discipline: opencode's legacy-plugin loader throws on any module
// export that isn't a function, killing the whole plugin at load. Only
// FUNCTION exports may be added to this snippet (or to the plugin files).
//
// DO NOT edit this block inside a plugin file directly — edit the snippet
// and run `node packages/myco/scripts/gen-templates.mjs` to update every
// inlined copy and the bundled templates. Changes here apply to every plugin the next time it
// installs/updates.
// ---------------------------------------------------------------------------

/** Version of the transcript line format. A parser meeting an unknown value fails the segment. */
const MYCO_TRANSCRIPT_FORMAT = 1;

/** How a plugin starts a program: its host may have no console, and Windows would then open a window for each one. */
const spawnSync = ((program: string, args: string[], options: object) => startSync(program, args, { windowsHide: true, ...options })) as typeof startSync;

/** Ceiling on a hook subprocess, so a stalled binary never blocks the harness. */
const MYCO_HOOK_TIMEOUT_MS = 5000;

/**
 * Where the binary reads this install's credential, substituted at install
 * time exactly as a hook command's `--credential` flag is.
 *
 * Declared, never inferred from the environment: a plugin that guessed would
 * let an unrelated variable redirect capture to another Deployment. `registry`
 * is the installed default; a sandbox image renders `env`, which is the only
 * source that admits a loopback `http://` Deployment.
 */
const MYCO_CREDENTIAL_SOURCE = "{{mycoCredentialSource}}";

const RUNTIME_PIN_INSECURE_MODE_MASK = 0o022;

/**
 * Read a `runtime.home` or `runtime.command` pin only when it passes the same
 * trust check the CLI shim uses: a group/other-writable, foreign-owned or
 * symlinked pin is refused, so a hostile local user cannot redirect capture to
 * a runtime they control. The stat is an `lstat` — following a link would
 * report the target's owner and mode. Returns the trimmed value or null.
 */
function readTrustedPin(filePath: string, projectPin = false): string | null {
  try {
    if (process.platform !== "win32") {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink()) return null;
      const myUid = typeof process.getuid === "function" ? process.getuid() : null;
      if (myUid !== null && stat.uid !== myUid) return null;
      if ((stat.mode & 0o777) & RUNTIME_PIN_INSECURE_MODE_MASK) return null;
    }
    const raw = projectPin ? readApprovedProjectPin(filePath) : readFileSync(filePath, "utf-8").trim();
    return raw || null;
  } catch {
    return null;
  }
}

function expandTilde(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/**
 * The `runtime.home` pin for a project: a project pin found by walking up from
 * `directory` when one is given, then the machine pin. Returns an absolute
 * path or null.
 */
function readRuntimeHomePin(directory?: string): string | null {
  let dir = directory === undefined ? null : resolve(directory);
  while (dir !== null) {
    const pin = readAbsolutePin(join(dir, ".myco", "runtime.home"), resolve(dir) !== homedir());
    if (pin) return pin;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return readAbsolutePin(join(homedir(), ".myco", "runtime.home"));
}

/**
 * A trusted pin whose value names an absolute path. A relative value would
 * resolve against whatever directory this process is standing in, so a
 * `runtime.home` committed into a repository would send capture — and the
 * binary this file execs — into a directory that repository controls.
 */
function readAbsolutePin(filePath: string, projectPin = false): string | null {
  const raw = readTrustedPin(filePath, projectPin);
  if (raw === null) return null;
  const expanded = expandTilde(raw);
  return expanded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(expanded) ? expanded : null;
}

/**
 * This project's Myco home, in the binary's precedence (`src/paths/home.ts`):
 * an explicit `MYCO_HOME`, then a trusted project `runtime.home` pin found by
 * walking up from `directory`, then the machine pin, then `~/.myco`. A pinned
 * project reads and writes its selected home without an environment override.
 * Identity is the home, never a path this file guesses.
 *
 * The plugin resolves the home to FIND the binary, so it cannot ask the binary
 * for it; the two implementations are held to the same answers over one
 * fixture tree by tests/symbionts/plugin-home-agreement.test.ts.
 */
function resolveMycoHome(directory?: string): string {
  const configured = process.env.MYCO_HOME?.trim();
  if (configured) return expandTilde(configured);
  const pinned = readRuntimeHomePin(directory);
  if (pinned) return pinned;
  return join(homedir(), ".myco");
}

/**
 * Managed-binary layout; mirrors scripts/managed-paths.mjs, which a plugin
 * cannot import. Agreement is gated by tests/symbionts/pi-binary-resolution.test.ts.
 */
function managedBinaryPath(mycoHome: string): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(localAppData, "Myco", "bin", "myco.exe");
  }
  return join(mycoHome, "bin", "myco");
}

/** A file that exists and (on POSIX) is executable; mode-0644 binaries fail. */
function isRunnableBinary(candidate: string): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The Myco binary, in the contract order: project-scope `runtime.command` pin
 * by upward walk, then the machine pin, then the runnable managed binary, then
 * the bare name. Every step uses one home — the directory-aware
 * `resolveMycoHome(directory)` — so a pinned project's fallbacks come from its
 * own home. The bare name is the last resort: a GUI-launched agent's PATH need
 * not contain it.
 */
function resolveMycoBinary(directory: string): string {
  let dir = resolve(directory);
  while (true) {
    const pin = readTrustedPin(join(dir, ".myco", "runtime.command"), resolve(dir) !== homedir());
    if (pin) return pin;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const home = resolveMycoHome(directory);
  const machinePin = readTrustedPin(join(home, "runtime.command"));
  if (machinePin) return machinePin;
  const managed = managedBinaryPath(home);
  if (isRunnableBinary(managed)) return managed;
  return process.platform === "win32" ? "myco.exe" : "myco";
}

/**
 * Where this agent's plugin-written transcript lives. Must agree with the
 * agent's manifest `transcriptDiscovery` pattern, which names the same
 * routing key and agent beneath `@memberHome/member/transcripts`.
 */
const verifiedRoutingKeys = new Map<string, string>();

function routingKeyFor(directory: string, refresh = true): string | null {
  const held = verifiedRoutingKeys.get(directory);
  if (!refresh && held !== undefined) return held;
  try {
    const run = spawnSync(
      resolveMycoBinary(directory),
      ["member", "routing-key", "--credential", MYCO_CREDENTIAL_SOURCE, "--root", directory],
      {
        cwd: directory,
        env: { ...process.env, MYCO_HOME: resolveMycoHome(directory) },
        timeout: MYCO_HOOK_TIMEOUT_MS,
        maxBuffer: 1024,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const key = typeof run.stdout === "string" ? run.stdout.trim() : "";
    if (run.status === 0 && /^[0-9a-f]{16}\/(?:[A-Za-z0-9._-]{1,64}|~pending-[0-9a-f]{32})$/.test(key)
      && !key.endsWith("/.") && !key.endsWith("/..")) { verifiedRoutingKeys.set(directory, key); return key; }
  } catch { /* An unavailable binary cannot name a capture destination. */ }
  if (held !== undefined) {
    noteOnce(`routing-refresh-${directory}`, `${directory}: routing refresh unavailable — capture remains pinned to its verified destination`);
    return held;
  }
  noteOnce(`routing-${directory}`, `${directory}: could not resolve the member routing key — this session is not captured`);
  return null;
}

/** The member signed in at the Deployment a routing key names, read as a session is first captured; undefined where the credential is the environment's or names none, null where nobody is signed in or it could not be read: what is captured then goes with nobody's next sign-in by itself. */
function signedInMember(directory: string, routingKey: string): string | null | undefined {
  if (MYCO_CREDENTIAL_SOURCE !== "registry") return undefined;
  for (let attempt = 1; ; attempt += 1) try {
    const held = JSON.parse(nodeFs.readFileSync(join(resolveMycoHome(directory), "member", "deployments", `${routingKey.split("/")[0]}.json`), "utf8")) as { memberId?: unknown };
    return typeof held.memberId === "string" && held.memberId.length > 0 ? held.memberId : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT") {
      noteOnce(`member-${directory}`, `${directory}: nobody is signed in where this session goes — what is captured now waits on this machine; \`myco doctor\` says what to do`);
      return null;
    }
    // Windows refuses a file another process has open for a moment; that says nothing of who is signed in.
    if (attempt <= 4 && process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt); continue; }
    noteOnce(`member-${directory}`, `${directory}: who is signed in could not be read — what is captured now waits on this machine; \`myco doctor\` says what to do`);
    return null;
  }
}

function transcriptPathFor(directory: string, agent: string, sessionId: string, routingKey = routingKeyFor(directory)): string | null {
  return routingKey === null ? null : join(resolveMycoHome(directory), "member", "transcripts", routingKey, agent, `${sessionId}.jsonl`);
}

/**
 * One line on stderr per session per subject.
 *
 * Capture that stops has to say so somewhere a person can find it. Repeating
 * it per record would bury the harness's own output, so each subject speaks
 * once for the session it concerns.
 */
const noted = new Set<string>();

function noteOnce(key: string, message: string): void {
  if (noted.has(key)) return;
  noted.add(key);
  try {
    process.stderr.write(`[myco] ${message}\n`);
  } catch {
    // A harness that closed stderr is not a reason to fail capture.
  }
}

type CaptureStatus = "committed" | "refused" | "failed";
type HookAnswer = { additionalContext?: string; promptId?: string; recallPending?: boolean };
type CaptureResult = { status: CaptureStatus; answer?: HookAnswer };

// <myco:capture-store>
const captureMask = (() => {
/** A minted token carries an unpadded base64url random part. */
const TOKEN_BYTES = 32;
const TOKEN_CHARS = Math.ceil(TOKEN_BYTES * 4 / 3);
const TOKEN_BODY = '[A-Za-z0-9_-]{' + TOKEN_CHARS + '}';
const RANDOM_TOKEN_PATTERN = new RegExp('^' + TOKEN_BODY + '$');

function token(prefix: string, digest: 'random' | 'whole' = 'random') {
  const pattern = new RegExp('^' + prefix + TOKEN_BODY + '$');
  return {
    prefix, pattern, bytes: TOKEN_BYTES, digest,
    format: (random: string) => prefix + random,
    digestInput(value: string) {
      if (!pattern.test(value)) throw new TypeError('Invalid token format');
      return digest === 'whole' ? value : value.slice(prefix.length);
    },
  };
}

const SESSION_PREFIX = 'mycosession_';
const MYCO_TOKENS = {
  member: token('mycomember_'),
  run: token('mycotask_'),
  invitation: token('mycoinvite_'),
  sandbox: token('mycosandbox_'),
  device: token('mycodevice_'),
  registration: token('mycoregister_'),
  link: token('mycolink_'),
  grant: token('mycoext_', 'whole'),
  runner: token('mycorun_', 'whole'),
  telemetry: token('mycootel_', 'whole'),
  session: {
    prefix: SESSION_PREFIX, digest: 'signed',
    pattern: new RegExp('^' + SESSION_PREFIX + '[A-Za-z0-9_-]+\\.' + TOKEN_BODY + '$'),
    format: (payload: string) => SESSION_PREFIX + payload,
  },
} as const;

const invitationToken = (projectId?: string | null) => projectId == null ? MYCO_TOKENS.invitation : MYCO_TOKENS.sandbox;
const ENROLLMENT_KEY_PATTERN = new RegExp([MYCO_TOKENS.invitation, MYCO_TOKENS.sandbox].map(kind => kind.pattern.source).join('|'));

const SUBSCRIPTION_TOKEN_PREFIX = 'sk-ant-oat';
const ALNUM = '[A-Za-z0-9]';
const BASE64URL = '[A-Za-z0-9_-]';
const SLACK = '[A-Za-z0-9-]';
const BASE64 = '[A-Za-z0-9+/]';
const TOKEN_FLOOR = 40;
const DOTTED = '(?:\\.[A-Za-z0-9_-]+){0,2}';
const HEX = '[a-f0-9]';
const AWS_BODY = '[A-Z0-9]';
const AWS_LENGTH = 16;
const AWS_FILE = AWS_BODY + '{' + AWS_LENGTH + '}\\b';
const GH_FILE = ALNUM + '{36,}';
const SLACK_FILE = SLACK + '{10,}';
type KeyOptions = { retainBody?: boolean; fixed?: boolean; tail?: string; reject?: RegExp; file?: string };
const PREFIXES: readonly [prefix: string, body: string, floor: number, options?: KeyOptions][] = [
  ['sk_live_', ALNUM, 20], ['rk_live_', ALNUM, 20], ['sk_test_', ALNUM, 20], ['rk_test_', ALNUM, 20],
  ['whsec_', BASE64, 20, { retainBody: true, tail: '=*' }],
  ...['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-', 'xoxs-'].map((prefix): [string, string, number, KeyOptions] =>
    [prefix, SLACK, 12, { file: SLACK_FILE }]),
  ['xoxo-', SLACK, 12], ['xapp-', SLACK, 12], ['xoxe-', SLACK, 12],
  ['xoxe.xoxb-', SLACK, 12], ['xoxe.xoxp-', SLACK, 12], ['xoxe.xapp-', SLACK, 12],
  ['glpat-', BASE64URL, 16, { tail: DOTTED }],
  ...['ghp_', 'gho_', 'ghu_', 'ghr_'].map((prefix): [string, string, number, KeyOptions] =>
    [prefix, ALNUM, 28, { file: GH_FILE }]),
  ['ghs_', BASE64URL, 28, { tail: DOTTED, file: GH_FILE }],
  ['github_pat_', '[A-Za-z0-9_]', 32, { file: '[A-Za-z0-9_]{22,}' }],
  ['AKIA', AWS_BODY, AWS_LENGTH, { fixed: true, file: AWS_FILE }], ['ASIA', AWS_BODY, AWS_LENGTH, { fixed: true }],
  ['AIza', BASE64URL, 30, { file: BASE64URL + '{35}\\b' }],
  ['ya29.', BASE64URL, 24, { tail: '(?:\\.[A-Za-z0-9_-]+)*' }], ['GOCSPX-', BASE64URL, 20],
  ['sk-', BASE64URL, 24, { reject: /^[a-z_-]+$/, file: BASE64URL + '{20,}' }],
  ['hf_', ALNUM, 28, { retainBody: true }], ['npm_', ALNUM, 28, { retainBody: true }],
  ['xai-', ALNUM, 48], ['gsk_', ALNUM, 40], ['pypi-', BASE64URL, 80],
  ['dop_v1_', HEX, 48], ['sbp_', HEX, 32],
  ['SG.', BASE64URL, 20, { tail: '\\.[A-Za-z0-9_-]{40,}' }],
  ['AGE-SECRET-KEY-1', '[023456789ACDEFGHJKLMNPQRSTUVWXYZ]', 52, { retainBody: true }],
  ...Object.values(MYCO_TOKENS).map(({ prefix, digest }): [string, string, number, KeyOptions] =>
    [prefix, BASE64URL, TOKEN_FLOOR, digest === 'signed' ? { tail: '\\.' + BASE64URL + '+' } : {}]),
];

const PROSE_FLOOR = 8;
const COMMAND_FLOOR = 6;
const PRIVATE_HEADER = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/gi;
const PRIVATE_FOOTER = /-----END ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/gi;
const JWT_HEADER = /\beyJ[A-Za-z0-9_-]{10,}/g;
const JWT_TAIL = /\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/y;

function prefixed(context: 'capture' | 'prose' | 'command'): RegExp {
  const alternatives = PREFIXES.map(([prefix, body, floor, options]) => {
    if (context !== 'capture') {
      if (!options?.retainBody) body = BASE64URL;
      floor = context === 'command' && !options?.retainBody ? COMMAND_FLOOR : PROSE_FLOOR;
    }
    const count = options?.fixed && context === 'capture' ? floor : floor + ',';
    return '(' + prefix.replaceAll('.', '\\.') + ')' + body + '{' + count + '}' + (options?.tail ?? '');
  });
  return new RegExp('(?:\\b|(?<=%[0-9A-Fa-f]{2}))(?:' + alternatives.join('|') + ')', context === 'command' ? '' : 'g');
}
const CAPTURE_KEY = prefixed('capture');
const PROSE_KEY = prefixed('prose');
const COMMAND_KEY = prefixed('command');

/** Prompt openings also refuse case-insensitive hints, including labels and incomplete values. */
const FILE_HINT = new RegExp([
  PRIVATE_HEADER.source, /\baws_secret_access_key\b/.source,
  ...PREFIXES.flatMap(([prefix, , , options]) => options?.file ? ['\\b' + prefix + options.file] : []),
  JWT_HEADER.source + '\\.eyJ[A-Za-z0-9_-]{10,}\\.',
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key)\b["']?\s*[:=]\s*["']?[^\s"'<>{}$]{8,}/.source,
].join('|'), 'i');

type Mark = (begin: number, end: number, shape: string, keep?: number) => void;

/** Group one, when present, is the introducer to retain. */
const SHAPES = {
  bearer: /(Bearer(?:[ \t]+|%20))[A-Za-z0-9._~+/:=-]+/gi,
  basic: /(Basic[ \t]+)[A-Za-z0-9+/=]+/gi,
  authToken: /(auth[_-]?token=)[A-Za-z0-9._~+/=-]+/gi,
  installation: new RegExp(btoa('x-access-token:') + '[A-Za-z0-9+/_=-]+', 'g'),
};
const RULES = Object.entries(SHAPES);
const PROSE_RULES = Object.entries({
  ...SHAPES,
  bearer: /(Bearer(?:\s+|%20))[A-Za-z0-9._~+/:=-]+/gi,
  basic: /(Basic\s+)[A-Za-z0-9._~+/=-]+/gi,
  http: /(\bhttps?:\/\/)[^\s/@:'"]+:[^\s/@'"]+(?=@)/gi,
});
const CREDENTIAL_FLOOR = 16;
const LETTER = /[a-z]/i;
const DIGIT = /\d/;
const PRINTABLE = /^[\x20-\x7e]+$/;
const BASIC_GROUP = 4;
const VALUE_FLOOR = 8;
const credentialLike = (value: string) => value.length >= CREDENTIAL_FLOOR && LETTER.test(value) && DIGIT.test(value);

function credential(shape: string, value: string): boolean {
  if (shape === 'installation') return true;
  if (shape !== 'basic') return credentialLike(value);
  if (value.length < VALUE_FLOOR || value.length % BASIC_GROUP !== 0) return false;
  try {
    const decoded = atob(value);
    const colon = decoded.indexOf(':');
    return colon >= 0 && colon < decoded.length - 1 && PRINTABLE.test(decoded);
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidCharacterError') return false;
    throw error;
  }
}

const PASSWORDS = new Set(['PASSWORD', 'PASSWD', 'PASSPHRASE', 'PASSCODE', 'PASS', 'PWD']);
const UNAMBIGUOUS = new Set(['TOKEN', 'SECRET', 'CREDENTIAL', 'CREDENTIALS', ...PASSWORDS]);
const AMBIGUOUS = new Set(['KEY', 'AUTH']);
const QUALIFIERS = new Set([
  'API', 'SECRET', 'PRIVATE', 'ACCESS', 'SIGNING', 'ENCRYPTION', 'MASTER', 'LICENSE',
  'CLIENT', 'SERVICE', 'DEPLOY', 'WEBHOOK', 'AUTH',
]);
const JOINED = new Set(['APIKEY', 'ACCESSKEY', 'PRIVATEKEY', 'SECRETKEY']);
const SUFFIX = /^(?:V?\d+|B64|BASE64|PEM)$/;
const UPPER_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const PART_BREAK = /[_-]|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;
const SPACE = /\s/;
const PLACEHOLDER = /[<>{}$\x60]|^\*+$/;
const MIN_VALUE = new RegExp('^.{' + VALUE_FLOOR + '}', 'su');

/**
 * What a setting's name says about its value. `word`: any value of the floor or longer with no white space.
 * `mixed`: the value must also be shaped like a credential. `opaque`: shaped like a credential and made only of
 * letters, digits, `-` and `_`, so a path, address or dotted name is never taken for a key.
 *
 * KEY and AUTH name a secret outright only when a qualifier is one of the name's earlier parts (`API_KEY`,
 * `SECRET_WRAP_KEY`). Unqualified, an upper-case environment name
 * (`STRIPE_KEY`) holds an opaque credential often enough to mask one; a name in any other casing (`cacheKey`,
 * `embedKey`, a bare `key`) is a field of ordinary data, whose values are ids and hashes, and is not a secret's name.
 */
type ValueRule = 'password' | 'word' | 'mixed' | 'opaque';
function settingRule(name: string): ValueRule | undefined {
  if (!SETTING_NAME.test(name)) return;
  const upper = UPPER_NAME.test(name);
  const parts = upper ? name.split('_') : name.split(PART_BREAK).map(part => part.toUpperCase());
  if (parts.includes('PUBLIC')) return;
  if (SUFFIX.test(parts.at(-1)!) || parts.slice(-3).join('_') === 'SECRET_KEY_BASE') parts.pop();
  const word = parts.pop()!;
  if (PASSWORDS.has(word)) return upper ? 'password' : 'word';
  const ambiguous = AMBIGUOUS.has(word);
  if (!ambiguous && !UNAMBIGUOUS.has(word) && !JOINED.has(word)) return;
  const qualified = !ambiguous || parts.some(part => QUALIFIERS.has(part));
  if (!upper) return qualified ? 'mixed' : undefined;
  return qualified ? 'word' : 'opaque';
}

const OPAQUE = /^[A-Za-z0-9_-]+$/;
/** A value that is itself a constant's name (`ENV_MEMBER_TOKEN="MYCO_MEMBER_TOKEN"` in bundled code) names a setting. */
const CONSTANT_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
function secretSetting(rule: ValueRule | undefined, value: string): boolean {
  if (!rule || !MIN_VALUE.test(value) || PLACEHOLDER.test(value)) return false;
  if (rule === 'password') return true;
  if (SPACE.test(value) || CONSTANT_NAME.test(value)) return false;
  if (rule === 'word') return true;
  return credentialLike(value) && (rule === 'mixed' || OPAQUE.test(value));
}

const ENV_NAME = /\b([A-Z_][A-Z0-9_]*)=/g;
const ENV_VALUE = /(?:"([^"\r\n]*)"|'([^'\r\n]*)')(?!\w)|((?!\()(?:(?!<\/)[^\s"';,)\]}])+)/uy;
const LITERAL = /"[^"\\\r\n]*(?:\\[^\r\n][^"\\\r\n]*)*"/y;
/** A key stands where JSON puts one: after `{` or `,`, or first on its line (indented, or after a diff or quote marker). */
const PRINTED_SETTING = new RegExp('(?:[{,]\\s*|^[ \\t]*(?:[+>-][ \\t]*)?)(' + LITERAL.source + ')\\s*:\\s*(' + LITERAL.source + ')', 'gm');

function decode(literal: string): string {
  return literal.includes('\\') ? JSON.parse(literal) : literal.slice(1, -1);
}

function assignments(text: string, mark: Mark): void {
  for (let name; (name = ENV_NAME.exec(text)) !== null;) {
    const rule = settingRule(name[1]!);
    if (!rule) continue;
    ENV_VALUE.lastIndex = ENV_NAME.lastIndex;
    const match = ENV_VALUE.exec(text);
    if (!match) continue;
    const value = match[1] ?? match[2] ?? match[3]!;
    const begin = ENV_NAME.lastIndex + (match[3] === undefined ? 1 : 0);
    ENV_NAME.lastIndex = ENV_VALUE.lastIndex;
    if (secretSetting(rule, value)) mark(begin, begin + value.length, 'environment');
  }
  for (let pair; (pair = PRINTED_SETTING.exec(text)) !== null;) {
    try {
      if (secretSetting(settingRule(decode(pair[1]!)), decode(pair[2]!))) {
        mark(PRINTED_SETTING.lastIndex - pair[2]!.length + 1, PRINTED_SETTING.lastIndex - 1, 'json');
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

function privateKeys(text: string, mark: Mark): void {
  for (let match; (match = PRIVATE_HEADER.exec(text)) !== null;) {
    PRIVATE_FOOTER.lastIndex = PRIVATE_HEADER.lastIndex;
    const label = match[1]!.toUpperCase();
    PRIVATE_HEADER.lastIndex = text.length;
    for (let end; (end = PRIVATE_FOOTER.exec(text)) !== null;) {
      if (end[1]!.toUpperCase() === label) { PRIVATE_HEADER.lastIndex = PRIVATE_FOOTER.lastIndex; break; }
    }
    mark(match.index, PRIVATE_HEADER.lastIndex, 'privateKey');
  }
}

/** Each candidate consumes its entire first segment, including on a missing dot. */
function webTokens(text: string, mark: Mark): void {
  for (let match; (match = JWT_HEADER.exec(text)) !== null;) {
    JWT_TAIL.lastIndex = JWT_HEADER.lastIndex;
    if (JWT_TAIL.test(text)) mark(match.index, JWT_TAIL.lastIndex, 'jwt');
  }
}

const AUTHORITY = /(?<=[A-Za-z0-9+.-]):\/\/([^\s/?#@:'",;<>()\[\]{}]*:[^\s/?#'",;<>()\[\]{}]+)/g;
function urlPasswords(text: string, mark: Mark): void {
  for (let match; (match = AUTHORITY.exec(text)) !== null;) {
    const authority = match[1]!;
    const at = authority.lastIndexOf('@');
    if (at <= authority.indexOf(':') + 1) continue;
    const begin = AUTHORITY.lastIndex - authority.length;
    mark(begin, begin + at, 'url');
  }
}

function detect(text: string, mark: Mark, prose: boolean): void {
  const keys = prose ? PROSE_KEY : CAPTURE_KEY;
  for (let match; (match = keys.exec(text)) !== null;) {
    const [prefix, , , options] = PREFIXES[match.findIndex((value, index) => index > 0 && value !== undefined) - 1]!;
    if (!prose && options?.reject?.test(match[0].slice(prefix.length))) continue;
    mark(match.index, keys.lastIndex, prefix, prefix.length);
  }
  for (const [shape, pattern] of prose ? PROSE_RULES : RULES) {
    for (let match; (match = pattern.exec(text)) !== null;) {
      const lead = match[1]?.length ?? 0;
      if (!prose && !credential(shape, match[0].slice(lead))) continue;
      mark(match.index + lead, pattern.lastIndex, shape);
    }
  }
  privateKeys(text, mark);
  webTokens(text, mark);
  urlPasswords(text, mark);
  assignments(text, mark);
}

/** Map increasing decoded UTF-16 boundaries to the original spelling of a JSON string. */
function rawOffsets(raw: string, fragment = false) {
  let source = 0;
  let decoded = 0;
  return (offset: number) => {
    while (decoded < offset) {
      const next = raw[source + 1];
      if (raw[source] !== '\\' || (fragment && next !== '"' && next !== '\\')) source++;
      else source += next === 'u' ? 6 : 2;
      decoded++;
    }
    return source;
  };
}


type Span = { begin: number; end: number; keep: number; exact: boolean };
type Mask = { transcript?: boolean; exact: readonly string[]; replacement?: string; exactReplacement?: string; keepPrefix?: boolean; strict?: boolean };
type Offset = (at: number) => number;
type Emit = (begin: number, end: number, exact: boolean, literal?: string) => void;
// Printable ASCII except double quote and backslash. A raw JSON escape consumes its whole spelling.
const MASKABLE = /[\x20-\x21\x23-\x5b\x5d-\x7e]+/g;
const ESCAPE = /\\(?:u[\da-fA-F]{4}|.)/g;
const JSON_OPEN = /^\s*["[{]/;
const STRING_VALUE = /\s*:\s*"/y;
const MAX_JSON_DEPTH = 3;
const MAX_PASSES = 3;
const MIN_NAME = 3; // KEY, PWD
const MIN_SHAPE = 7; // a://:b@

function jsonLine(input: string): boolean {
  if (!JSON_OPEN.test(input)) return false;
  try { JSON.parse(input); return true; }
  catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/* Each pattern and exact value emits one ordered run. Merge only when a new run goes back. */
function merge(earlier: Span[], later: Span[]): Span[] {
  if (!earlier.length) return later;
  const result: Span[] = [];
  let i = 0;
  let j = 0;
  while (i < earlier.length || j < later.length) {
    const first = j === later.length || (i < earlier.length && earlier[i]!.begin <= later[j]!.begin);
    result.push(first ? earlier[i++]! : later[j++]!);
  }
  return result;
}

/** Merge overlaps before translating increasing boundaries through any enclosing strings. */
function flat(text: string, mask: Mask, assigned: boolean, emit: Emit): void {
  let ordered: Span[] = [];
  let run: Span[] = [];
  const mark: Mark = (begin, end, shape, keep = 0) => {
    if (run.length && run[run.length - 1]!.begin > begin) {
      ordered = merge(ordered, run);
      run = [];
    }
    run.push({ begin, end, keep, exact: shape === 'exact' });
  };
  if (assigned) mark(0, text.length, 'json');
  for (const value of mask.exact) {
    if (!value) continue;
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) mark(at, at + value.length, 'exact');
  }
  if (!assigned) detect(text, mark, mask.replacement !== undefined && !mask.strict);
  const spans = merge(ordered, run);
  for (let i = 0; i < spans.length; i++) {
    const { begin, exact } = spans[i]!;
    let { end, keep } = spans[i]!;
    while (i + 1 < spans.length && spans[i + 1]!.begin < end) {
      const next = spans[++i]!;
      end = Math.max(end, next.end);
      keep = Math.min(keep, next.begin - begin);
    }
    const left = begin + (mask.keepPrefix ? keep : 0);
    if (mask.replacement !== undefined) {
      emit(left, end, exact);
      continue;
    }
    const value = text.slice(left, end);
    for (const part of value.matchAll(MASKABLE)) {
      emit(left + part.index, left + part.index + part[0].length, exact);
    }
  }
}

/** Recurse on decoded JSON strings through three layers, then use flat detection at the depth bound. */
function scan(text: string, mask: Mask, min: number, depth: number, assigned: boolean, emit: Emit): void {
  if (text.length < min) return;
  if (depth >= MAX_JSON_DEPTH || !jsonLine(text)) {
    if (depth !== 0 || !mask.transcript || !text.includes('\\')) return flat(text, mask, assigned, emit);
    // A cut line still has escaped word breaks and quoted settings. Only quotes and backslashes shrink in the search copy.
    const search = text.replace(/\\[\\nrt"]/g, pair => pair[1] === '"' || pair[1] === '\\' ? pair[1] : '\n\n');
    const offset = search.length === text.length ? identity : rawOffsets(text, true);
    return flat(search, mask, assigned, (begin, end, exact) => emit(offset(begin), offset(end), exact));
  }
  let cursor = 0;
  let rule: ValueRule | undefined;
  while (cursor < text.length) {
    const quote = text.indexOf('"', cursor);
    if (quote < 0) break;
    LITERAL.lastIndex = quote;
    if (!LITERAL.test(text)) throw new SyntaxError('Could not read the quoted text.');
    cursor = LITERAL.lastIndex;
    const begin = quote + 1;
    STRING_VALUE.lastIndex = cursor;
    const isKey = cursor - begin - 1 >= MIN_NAME && STRING_VALUE.test(text);
    if (cursor - begin - 1 < min && !isKey) {
      rule = undefined;
      continue;
    }
    const value = decode(text.slice(quote, cursor));
    const secret = assigned || secretSetting(rule, value);
    rule = isKey ? settingRule(value) : undefined;
    if (value.length < min) continue;
    const offset: Offset = value.length === cursor - begin - 1 ? identity : rawOffsets(text.slice(begin, cursor - 1));
    scan(value, mask, min, depth + 1, secret, (left, right, exact, literal) => {
      const start = begin + offset(left);
      const end = begin + offset(right);
      if (literal !== undefined) return emit(start, end, exact, literal);
      let from = start;
      if (mask.replacement === undefined && end - start !== right - left) {
        for (const escape of text.slice(start, end).matchAll(ESCAPE)) {
          const at = start + escape.index;
          if (at > from) emit(from, at, exact);
          from = at + escape[0].length;
          // Only decoded MASKABLE characters reach this span. An escaped slash (\/) has no two-byte spelling of '*'.
          if (escape[0].startsWith('\\u')) emit(at + 2, from, exact, '002a');
        }
      }
      if (end > from) emit(from, end, exact);
    });
  }
}

const identity: Offset = at => at;

function replaceSpans(input: string, mask: Mask, min: number): string {
  const out: string[] = [];
  let copied = 0;
  scan(input, mask, min, 0, false, (left, right, exact, literal) => {
    const replacement = literal ?? (exact ? mask.exactReplacement ?? mask.replacement : mask.replacement);
    out.push(input.slice(copied, left), replacement ?? '*'.repeat(right - left));
    copied = right;
  });
  return copied ? out.join('') + input.slice(copied) : input;
}

/** A masked neighbour can expose another word boundary. Only capture repeats, at most three passes. */
function maskSecretShapes(input: string, mask: Mask): string {
  const min = mask.exact.reduce((n, value) => value ? Math.min(n, value.length) : n, MIN_SHAPE);
  const limit = mask.replacement === undefined ? MAX_PASSES : 1;
  for (let pass = 0; pass < limit; pass++) {
    const masked = replaceSpans(input, mask, min);
    if (masked === input) break;
    input = masked;
  }
  return input;
}

/** Keep UTF-8 positions and non-ASCII characters, masking escaped printable ASCII at its original width. */
function maskCapturedSecrets(input: string, exact: readonly string[] = [], transcript = false): string {
  return maskSecretShapes(input, { exact, transcript });
}

function holdsSecret(text: string, context: 'file' | 'command'): boolean {
  if (context === 'command') return COMMAND_KEY.test(text);
  return FILE_HINT.test(text) || maskCapturedSecrets(text) !== text;
}
const OTHER_BITS = 0o077;
const DEPLOYMENTS_DIRNAME = 'deployments';
const RUNNER_DIRNAME = 'runner';
const DEPLOYMENT_DIR_PREFIX = 'd-';
const RUNNER_RECORD_FILENAME = 'runner.json';

function entriesAt(dir: string): string[] {
  try { return nodeFs.readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function runnerRecordFiles(home: string): string[] {
  const root = join(home, RUNNER_DIRNAME);
  return entriesAt(root).filter(entry => entry.startsWith(DEPLOYMENT_DIR_PREFIX)).sort()
    .map(entry => join(root, entry, RUNNER_RECORD_FILENAME));
}

function credentialForms(value: string): string[] {
  for (const kind of Object.values(MYCO_TOKENS)) {
    if (kind.digest === 'random' && kind.pattern.test(value)) return [value, kind.digestInput(value)];
  }
  return [value];
}

/** Only the masker sees these values. Neither the shared plugin nor the hook imports the runner. */
function captureCredentials(home: string, env = process.env) {
  const code = env.MYCO_JOIN_CODE?.trim();
  const values = new Set([env.MYCO_MEMBER_TOKEN?.trim(), env.MYCO_RUN_TOKEN?.trim(), code, code?.split('#')[1]]);
  const dir = join(home, 'member', DEPLOYMENTS_DIRNAME);
  const memberships = entriesAt(dir).filter(name => name.endsWith('.json')).map(name => join(dir, name));
  for (const file of [...memberships, ...runnerRecordFiles(home)]) {
    try {
      const stat = nodeFs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & OTHER_BITS) !== 0)
        || (process.getuid && stat.uid !== process.getuid())) throw new Error('not a private credential record');
      const record = JSON.parse(nodeFs.readFileSync(file, 'utf8')) as { token?: unknown; pending?: { candidate?: unknown; deviceCode?: unknown } };
      for (const value of [record.token, record.pending?.candidate, record.pending?.deviceCode]) if (typeof value === 'string') values.add(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      process.stderr.write('[myco] capture: unreadable private credential record skipped\n');
    }
  }
  const exact = [...values].filter((value): value is string => !!value).flatMap(credentialForms);
  return (active?: string) => {
    const credentials = active && !values.has(active) ? [...exact, ...credentialForms(active)] : exact;
    return (input: string, transcript = false) => maskCapturedSecrets(input, credentials, transcript);
  };
}

function captureMask(home: string, active?: string, env = process.env) {
  return captureCredentials(home, env)(active);
}
return captureMask;
})();
const MEMBER_TRANSCRIPT_RETENTION_MS = 2592000000;
interface WriterClaim { instance: string; at: number; born?: number }

type PluginCaptureStatus = "committed" | "refused" | "failed";

interface PluginCaptureOptions {
  fileSystem?: typeof nodeFs;
  note: (key: string, message: string) => void;
  home: (directory: string) => string;
  routing: (directory: string, refresh?: boolean) => string | null;
  transcript: (directory: string, agent: string, sessionId: string, routingKey?: string | null) => string | null;
  format: number;
  /** The member signed in where `routingKey` sends capture, asked as a session is first captured; undefined where none is said, null where it could not be read. */
  member: (directory: string, routingKey: string) => string | null | undefined;
  released?: (claimPath: string) => void;
  retained?: (directory: string, agent: string, sessionId: string) => void;
  captured?: (claimPath: string, record: Record<string, unknown>) => void;
}

/** The mutation gate and durable raw capture owned by a plugin session. */
function createPluginCaptureStore(options: PluginCaptureOptions) {
  type CaptureStatus = PluginCaptureStatus;
  const fileSystem = options.fileSystem ?? nodeFs;
  const noteOnce = options.note;
  const resolveMycoHome = options.home;
  const routingKeyFor = options.routing;
  const transcriptPathFor = options.transcript;
  const MYCO_TRANSCRIPT_FORMAT = options.format;
  const CLAIM_STALE_MS = 15 * 60 * 1000;

  const CLAIM_TOUCH_MS = 30 * 1000;

  const CLAIM_RECHECK_MS = 1000;

  const CLAIM_GATE_WAIT_MS = 25;
  const CLAIM_GATE_RETRY_MS = 1;
  const claimGateWaiter = new Int32Array(new SharedArrayBuffer(4));

  function claimPathFor(directory: string, agent: string, sessionId: string, routingKey = routingKeyFor(directory)): string | null {
    return routingKey === null ? null : join(resolveMycoHome(directory), "member", "claims", routingKey, `${agent}-${sessionId}.lock`);
  }

  const claimedSessions = new Map<string, boolean>();
  const claimRecheckAt = new Map<string, number>();
  const claimTouchedAt = new Map<string, number>();
  const heldClaimPaths = new Map<string, string>();

  const MYCO_INSTANCE_ID = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  const activeClaimGates = new Set<string>();
  const pendingClaimGateCleanup = new Map<string, string>();
  let claimGateOrdinal = 0;

  function removeClaimGate(gate: string, token: string): void {
    try { fileSystem.unlinkSync(join(gate, token)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { fileSystem.rmdirSync(gate); }
    catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }

  function recoverClaimGate(gate: string): void {
    let tokens: string[];
    try { tokens = fileSystem.readdirSync(gate); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (tokens.length === 0) {
      try { fileSystem.rmdirSync(gate); }
      catch (error) {
        if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      return;
    }
    if (tokens.length !== 1) return;
    const token = tokens[0];
    const match = /^owner-(\d+)-/.exec(token);
    if (!match || Number(match[1]) <= 0) return;
    const birth = /^owner-\d+-birth-(\d+(?:\.\d+)?)-/.exec(token)?.[1];
    if (birth !== undefined) {
      if (writerStatus({ instance: `${match[1]}-gate`, at: 0, born: Number(birth) }) === "dead") removeClaimGate(gate, token);
      return;
    }
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") removeClaimGate(gate, token);
    }
  }

  function withClaimGate<T>(claimPath: string, denied: T, operation: () => T): T {
    if (activeClaimGates.has(claimPath)) return operation();
    const gate = `${claimPath}.operation`;
    const cleanupToken = pendingClaimGateCleanup.get(claimPath);
    if (cleanupToken !== undefined) {
      removeClaimGate(gate, cleanupToken);
      pendingClaimGateCleanup.delete(claimPath);
    }
    const token = `owner-${process.pid}-${PROCESS_BORN_AT === undefined ? "unverified" : `birth-${PROCESS_BORN_AT}`}-${MYCO_INSTANCE_ID}-${++claimGateOrdinal}`;
    const prepared = `${gate}.${token}`;
    fileSystem.mkdirSync(dirname(claimPath), { recursive: true, mode: 0o700 });
    fileSystem.mkdirSync(prepared, { mode: 0o700 });
    try {
      const handle = fileSystem.openSync(join(prepared, token), "wx", 0o600);
      fileSystem.closeSync(handle);
      const deadline = performance.now() + (claimedSessions.get(claimPath) === true ? CLAIM_GATE_WAIT_MS : 0);
      for (let attempt = 0; attempt < 2 || performance.now() < deadline; attempt += 1) {
        try { fileSystem.renameSync(prepared, gate); }
        catch (error) {
          if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          recoverClaimGate(gate);
          if (attempt > 0 && performance.now() < deadline) Atomics.wait(claimGateWaiter, 0, 0, CLAIM_GATE_RETRY_MS);
          continue;
        }
        activeClaimGates.add(claimPath);
        try { return operation(); }
        finally {
          activeClaimGates.delete(claimPath);
          pendingClaimGateCleanup.set(claimPath, token);
          try {
            removeClaimGate(gate, token);
            pendingClaimGateCleanup.delete(claimPath);
          } catch (error) {
            noteOnce(`gate-cleanup-${claimPath}`, `cannot release writer operation for ${claimPath} (${(error as Error)?.message ?? "unknown"}); cleanup retries on the next action`);
          }
        }
      }
      noteOnce(`gate-wait-${claimPath}`, `writer operation for ${claimPath} is busy; this action could not acquire it`);
      return denied;
    } finally {
      removeClaimGate(prepared, token);
    }
  }

  const proofCache = new Map<number, { until: number; birth: number | undefined }>();
  const PROCESS_BIRTH_PRECISION_MS = 1000;
  const PROCESS_PROBE_TIMEOUT_MS = 2000;

  function processBirth(pid: number): number | undefined {
    const cached = proofCache.get(pid);
    if (cached !== undefined && performance.now() < cached.until) return cached.birth;
    const probe = process.platform === "win32"
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`], { encoding: "utf8", timeout: PROCESS_PROBE_TIMEOUT_MS })
      : spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: PROCESS_PROBE_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } });
    const value = Date.parse(probe.stdout?.trim() ?? "");
    const birth = probe.status === 0 && Number.isFinite(value) ? value : undefined;
    proofCache.set(pid, { until: performance.now() + CLAIM_RECHECK_MS, birth });
    return birth;
  }
  const PROCESS_BORN_AT = processBirth(process.pid);

  function writerStatus(holder: WriterClaim): "live" | "dead" | "unknown" {
    const pid = Number(/^(\d+)-/.exec(holder.instance)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || holder.born === undefined) return "unknown";
    try { process.kill(pid, 0); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown"; }
    const birth = pid === process.pid ? PROCESS_BORN_AT : processBirth(pid);
    if (birth === undefined) return "unknown";
    return birth > holder.born + PROCESS_BIRTH_PRECISION_MS ? "dead" : "live";
  }

  function claimHolder(claimPath: string): WriterClaim | null {
    try {
      const [instance, at, born] = fileSystem.readFileSync(claimPath, "utf-8").trim().split(/\s+/);
      if (!instance) return null;
      return { instance, at: Number.parseInt(at ?? "0", 10) || 0, ...(born !== undefined && Number.isFinite(Number(born)) ? { born: Number(born) } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  function writeClaim(claimPath: string): void {
    const handle = fileSystem.openSync(claimPath, "w", 0o600);
    try { fileSystem.writeSync(handle, `${MYCO_INSTANCE_ID} ${Date.now()}${PROCESS_BORN_AT === undefined ? "" : ` ${PROCESS_BORN_AT}`}`); }
    finally { fileSystem.closeSync(handle); }
  }

  function takeClaim(claimPath: string): boolean {
    let handle: number;
    try { handle = fileSystem.openSync(claimPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try { fileSystem.writeSync(handle, `${MYCO_INSTANCE_ID} ${Date.now()}${PROCESS_BORN_AT === undefined ? "" : ` ${PROCESS_BORN_AT}`}`); }
    finally { fileSystem.closeSync(handle); }
    return true;
  }

  function holdsSessionClaim(directory: string, agent: string, sessionId: string, routingKey = routingKeyFor(directory)): boolean {
    const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
    if (claimPath === null) return false;
    if (claimedSessions.get(claimPath) === true) return true;
    if (performance.now() < (claimRecheckAt.get(claimPath) ?? 0)) return false;
    let claimed = false;
    try {
      claimed = withClaimGate(claimPath, false, () => {
        if (takeClaim(claimPath)) return true;
        const holder = claimHolder(claimPath);
        if (holder?.instance === MYCO_INSTANCE_ID) return true;
        if (holder !== null && Date.now() - holder.at <= CLAIM_STALE_MS && writerStatus(holder) !== "dead") return false;
        try { fileSystem.unlinkSync(claimPath); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        return takeClaim(claimPath);
      });
    } catch (error) {
      noteOnce(`claim-error-${claimPath}`, `${agent} session ${sessionId}: cannot acquire its claim (${(error as Error)?.message ?? "unknown"})`);
    }
    claimedSessions.set(claimPath, claimed);
    if (claimed) {
      claimRecheckAt.delete(claimPath);
      claimTouchedAt.set(claimPath, performance.now());
      heldClaimPaths.set(claimPath, claimPath);
      releaseClaimsWhenProcessEnds();
    } else {
      claimRecheckAt.set(claimPath, performance.now() + CLAIM_RECHECK_MS);
      noteOnce(`claim-wait-${claimPath}`, `${agent} session ${sessionId}: waiting for its writer claim; acquisition retries on later actions`);
    }
    return claimed;
  }

  let claimExitHookInstalled = false;
  function releaseClaimsWhenProcessEnds(): void {
    if (claimExitHookInstalled) return;
    claimExitHookInstalled = true;
    try {
      process.once("exit", () => {
        for (const [key, claimPath] of heldClaimPaths) {
          try {
            withClaimGate(claimPath, undefined, () => {
              if (claimHolder(claimPath)?.instance === MYCO_INSTANCE_ID) fileSystem.unlinkSync(claimPath);
            });
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
            noteOnce(`exit-${key}`, `could not give up the claim on ${key} at exit (${(error as Error)?.message ?? "unknown"}) — retained capture waits for verified writer recovery`);
          }
        }
      });
    } catch (error) {
      noteOnce("exit-hook", `could not register the exit hook (${(error as Error)?.message ?? "unknown"}) — retained claims carry their process birth proof for recovery`);
    }
  }

  function keepsSessionClaim(directory: string, agent: string, sessionId: string, routingKey = routingKeyFor(directory)): boolean {
    const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
    if (routingKey === null || claimPath === null || !holdsSessionClaim(directory, agent, sessionId, routingKey)) return false;
    const key = claimPath;
    const holder = claimHolder(claimPath);
    if (holder?.instance !== MYCO_INSTANCE_ID) {
      claimedSessions.set(key, false);
      claimRecheckAt.set(key, performance.now() + CLAIM_RECHECK_MS);
      claimTouchedAt.delete(key);
      heldClaimPaths.delete(key);
      noteOnce(key, `another instance took session ${sessionId}; this one stops writing`);
      return false;
    }
    const touched = claimTouchedAt.get(key) ?? 0;
    if (performance.now() - touched >= CLAIM_TOUCH_MS) {
      writeClaim(claimPath);
      claimTouchedAt.set(key, performance.now());
    }
    return true;
  }

  function releaseSessionClaim(directory: string, agent: string, sessionId: string): void {
    for (const [key, claimPath] of heldClaimPaths) {
      if (!claimPath.endsWith(`/${agent}-${sessionId}.lock`) && !claimPath.endsWith(`\\${agent}-${sessionId}.lock`)) continue;
      try {
        const released = withClaimGate(claimPath, false, () => {
          if (claimHolder(claimPath)?.instance === MYCO_INSTANCE_ID) fileSystem.unlinkSync(claimPath);
          return true;
        });
        if (!released) continue;
        claimedSessions.delete(key);
        claimRecheckAt.delete(key);
        claimTouchedAt.delete(key);
        heldClaimPaths.delete(key);
        options.released?.(claimPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        noteOnce(`release-${key}`, `${agent} session ${sessionId}: could not give up its claim (${(error as Error)?.message ?? "unknown"}) — retained capture waits for verified writer recovery`);
      }
    }
  }

  function appendRaw(directory: string, file: string, record: Record<string, unknown>, committed: () => void, mode: 'a+' | 'wx' = 'a+'): void {
    fileSystem.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const handle = fileSystem.openSync(file, mode, 0o600);
    try {
      const size = fileSystem.fstatSync(handle).size;
      const tail = Buffer.alloc(1);
      const unfinished = size > 0 && fileSystem.readSync(handle, tail, 0, 1, size - 1) === 1 && tail[0] !== 0x0a;
      fileSystem.appendFileSync(handle, `${unfinished ? "\n" : ""}${captureMask(resolveMycoHome(directory))(JSON.stringify({ v: MYCO_TRANSCRIPT_FORMAT, ...record }))}\n`, "utf8");
      committed();
      if (unfinished) noteOnce(`tail-${file}-${size}`, `${file}: isolated an unfinished capture tail at byte ${size}`);
    } finally { fileSystem.closeSync(handle); }
  }

  const ownedSessions = new Map<string, string | null>();

  /** Add whose a session is to the record the member reads (`session-owner.ts`), once from here: the first line of a session stands. */
  function recordOwner(directory: string, routingKey: string, sessionId: string, memberId: string | null | undefined): void {
    const session = `${routingKey}/${sessionId}`;
    if (memberId === undefined || ownedSessions.has(session)) return;
    const file = join(resolveMycoHome(directory), "member", "session-owners", `${routingKey.split("/")[0]}.log`);
    fileSystem.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    fileSystem.appendFileSync(file, `\n${JSON.stringify([sessionId, memberId])}\n`, { mode: 0o600 });
    ownedSessions.set(session, memberId);
  }

  /** The member a session's first capture here is by, on record before it is; null, which holds the session, where that cannot be read or written down. */
  function ownerNow(directory: string, routingKey: string, sessionId: string): string | null | undefined {
    const memberId = ownedSessions.get(`${routingKey}/${sessionId}`) ?? options.member(directory, routingKey);
    try { recordOwner(directory, routingKey, sessionId, memberId); return memberId; }
    catch (error) {
      noteOnce(`owner-${sessionId}`, `session ${sessionId}: who captured it could not be written down (${(error as Error).message}) — what is captured now waits on this machine; \`myco doctor\` says what to do`);
      return null;
    }
  }

  const IMMUTABLE_CAPTURE = "immutable-v1";
  let pendingCaptureOrdinal = 0;
  const replayingCapture = new Set<string>();
  const replayedCaptureSizes = new Map<string, number>();

  function retainPendingCapture(directory: string, agent: string, sessionId: string, record: Record<string, unknown>): CaptureStatus {
    const routingKey = routingKeyFor(directory, false);
    const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
    if (claimPath === null || routingKey === null) return "refused";
    try {
      const holder = claimHolder(claimPath);
      if (holder !== null && holder.instance !== MYCO_INSTANCE_ID && writerStatus(holder) === "live") return "refused";
      const pendingDir = `${claimPath}.pending`;
      fileSystem.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
      const ordinal = ++pendingCaptureOrdinal;
      const file = join(pendingDir, `${MYCO_INSTANCE_ID}-${String(ordinal).padStart(16, "0")}.jsonl`);
      let committed = false;
      try {
        appendRaw(directory, file, { ...record, _captureSnapshot: IMMUTABLE_CAPTURE, _captureScope: { directory, agent, sessionId, memberId: ownerNow(directory, routingKey, sessionId) }, captureId: typeof record.captureId === "string" ? record.captureId
          : record.type === "prompt" && typeof record.submissionId === "string" ? `submission-${record.submissionId}` : `${MYCO_INSTANCE_ID}-${ordinal}` }, () => { committed = true; }, "wx");
      } catch (error) {
        if (!committed) throw error;
        noteOnce(`pending-close-${file}`, `${file}: capture retained; descriptor cleanup failed (${(error as Error).message})`);
      }
      options.retained?.(directory, agent, sessionId);
      noteOnce(`pending-${claimPath}`, `${agent} session ${sessionId}: capture retained pending writer verification`);
      return "committed";
    } catch (error) {
      noteOnce(`pending-error-${claimPath}`, `${agent} session ${sessionId}: cannot retain pending capture (${(error as Error)?.message ?? "unknown"})`);
      return "failed";
    }
  }

  function flushPendingCapture(directory: string, agent: string, sessionId: string, routingKey: string): void {
    const claimPath = claimPathFor(directory, agent, sessionId, routingKey)!;
    if (replayingCapture.has(claimPath)) return;
    const pendingDir = `${claimPath}.pending`;
    let files: string[];
    try { files = fileSystem.readdirSync(pendingDir).sort(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    const cutoff = Date.now() - MEMBER_TRANSCRIPT_RETENTION_MS;
    for (const name of files) {
      if (!name.endsWith(".jsonl.damaged")) continue;
      const file = join(pendingDir, name);
      try {
        const stat = fileSystem.lstatSync(file);
        if (stat.isFile() && stat.mtimeMs <= cutoff) fileSystem.unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") noteOnce(`cleanup-${file}`, `${file}: cannot remove damaged capture (${(error as Error).message})`);
      }
    }
    files = files.filter(name => name.endsWith(".jsonl") && replayedCaptureSizes.get(join(pendingDir, name)) !== fileSystem.statSync(join(pendingDir, name)).size);
    if (files.length === 0) return;
    const transcript = transcriptPathFor(directory, agent, sessionId, routingKey)!;
    const captured = new Set<string>();
    const submissions = new Map<string, string | undefined>();
    for (const line of fileSystem.readFileSync(transcript, "utf8").split("\n").filter(Boolean)) {
      let row: Record<string, unknown>;
      try { row = JSON.parse(line); } catch { continue; }
      if (typeof row.captureId === "string") captured.add(row.captureId);
      if (row.type === "prompt" && typeof row.submissionId === "string") {
        captured.add(`submission-${row.submissionId}`);
        submissions.set(row.submissionId, typeof row.promptId === "string" ? row.promptId : undefined);
      }
    }
    replayingCapture.add(claimPath);
    try {
      for (const name of files) {
        if (!name.endsWith(".jsonl")) continue;
        const file = join(pendingDir, name);
        const text = fileSystem.readFileSync(file, "utf8");
        const end = text.lastIndexOf("\n") + 1;
        let damaged = end !== text.length;
        let immutable = false;
        const lines = text.slice(0, end).split("\n").filter(Boolean);
        for (const [index, line] of lines.entries()) {
          let row: Record<string, unknown>;
          try {
            row = JSON.parse(line);
            if (typeof row !== "object" || row === null || typeof row.captureId !== "string") throw new Error("record has no capture identity");
          } catch (error) {
            damaged = true;
            noteOnce(`damaged-${file}-${index}`, `${file}: damaged pending capture at line ${index + 1} retained for inspection (${(error as Error).message})`);
            continue;
          }
          if (lines.length === 1 && row._captureSnapshot === IMMUTABLE_CAPTURE) immutable = true;
          if (captured.has(row.captureId as string)) continue;
          // Whose it is goes on record before the file that says so does; the transcript itself names no member.
          const scope = row._captureScope as { memberId?: string | null } | null | undefined;
          if (typeof scope === "object" && scope !== null) { recordOwner(directory, routingKey, sessionId, scope.memberId); delete scope.memberId; }
          if (typeof row.submissionId === "string" && submissions.has(row.submissionId)) row.promptId = submissions.get(row.submissionId);
          appendRaw(directory, transcript, row, () => {
            captured.add(row.captureId as string);
            if (row.type === "prompt" && typeof row.submissionId === "string") submissions.set(row.submissionId, typeof row.promptId === "string" ? row.promptId : undefined);
            options.captured?.(claimPath, row);
          });
        }
        replayedCaptureSizes.set(file, Buffer.byteLength(text));
        // Immutable records retire after replay; mutable legacy files require a dead producer.
        const instance = name.slice(0, -".jsonl".length);
        const pid = Number(/^(\d+)-/.exec(instance)?.[1]);
        let dead = false;
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); }
          catch (error) { dead = (error as NodeJS.ErrnoException).code === "ESRCH"; }
        }
        if ((dead || immutable) && fileSystem.statSync(file).size === Buffer.byteLength(text)) {
          if (damaged) fileSystem.renameSync(file, `${file}.damaged`);
          else fileSystem.unlinkSync(file);
        }
      }
    } finally { replayingCapture.delete(claimPath); }
  }

  const hasPendingCapture = (claimPath: string): boolean => {
    try { return fileSystem.readdirSync(`${claimPath}.pending`).some(name => name.endsWith(".jsonl")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  };

  function appendTranscriptLine(
    directory: string,
    agent: string,
    sessionId: string,
    record: Record<string, unknown>,
  ): CaptureStatus {
    const routingKey = routingKeyFor(directory, false);
    const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
    const filePath = transcriptPathFor(directory, agent, sessionId, routingKey);
    if (routingKey === null || claimPath === null || filePath === null || !holdsSessionClaim(directory, agent, sessionId, routingKey)) return "refused";
    let committed = false;
    try {
      return withClaimGate<CaptureStatus>(claimPath, "refused", () => {
        if (!keepsSessionClaim(directory, agent, sessionId, routingKey)) return "refused";
        // Capture kept before this line says whose the session is first; the line that opens a transcript comes before it is replayed.
        if (record.type !== "session") flushPendingCapture(directory, agent, sessionId, routingKey);
        if ((record.type !== "session" || !hasPendingCapture(claimPath)) && ownerNow(directory, routingKey, sessionId) === null) return "refused";
        appendRaw(directory, filePath, record, () => {
          committed = true;
          if (record.type === "prompt" && typeof record.submissionId === "string") options.captured?.(claimPath, record);
        });
        return "committed";
      });
    } catch (error) {
      noteOnce(`write-${agent}-${sessionId}`, committed
        ? `${filePath}: record appended; descriptor cleanup failed (${(error as Error)?.message ?? "unknown"})`
        : `cannot write ${filePath}: ${(error as Error)?.message ?? "unknown"} — this session is not captured`);
      return committed ? "committed" : "failed";
    }
  }

  function recoverInbox(directory: string, agent: string, sessionId: string): boolean {
    const routingKey = routingKeyFor(directory, false);
    const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
    const transcript = transcriptPathFor(directory, agent, sessionId, routingKey);
    if (claimPath === null || routingKey === null || transcript === null) return false;
    return withClaimGate(claimPath, false, () => {
      let size = 0;
      try { size = fileSystem.statSync(transcript).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (size === 0) appendRaw(directory, transcript, { type: "session", sessionId, agent, cwd: directory, at: new Date().toISOString() }, () => {});
      flushPendingCapture(directory, agent, sessionId, routingKey);
      return true;
    });
  }
  return { recoverInbox, processBirth, withClaimGate, claimPathFor, holdsSessionClaim, releaseSessionClaim, keepsSessionClaim, appendTranscriptLine, retainPendingCapture, flushPendingCapture, claimHolder, writerStatus, MYCO_INSTANCE_ID, CLAIM_STALE_MS, CLAIM_RECHECK_MS };
}
// </myco:capture-store>
const captureStore = createPluginCaptureStore({
  fileSystem: nodeFs,
  retained: wakePendingCapture,
  note: noteOnce, home: resolveMycoHome, routing: routingKeyFor, transcript: transcriptPathFor, format: MYCO_TRANSCRIPT_FORMAT, member: signedInMember,
  released: (claimPath) => { transcriptSessions.delete(claimPath); },
  captured: (claimPath, record) => {
    if (typeof record.submissionId === "string") transcriptSessions.get(claimPath)?.submissions?.set(record.submissionId, typeof record.promptId === "string" ? { promptId: record.promptId } : {});
  },
});
const { withClaimGate, claimPathFor, holdsSessionClaim, releaseSessionClaim, keepsSessionClaim, appendTranscriptLine, retainPendingCapture, flushPendingCapture, MYCO_INSTANCE_ID, CLAIM_STALE_MS, CLAIM_RECHECK_MS } = captureStore;
/**
 * Run one Myco hook verb, handing it `payload` on stdin.
 *
 * The resolved home travels to the binary as `MYCO_HOME`. The binary walks the
 * same pin from the directory it is given, so both sides reach the same home on
 * their own; naming it here settles the one case where they could not — a
 * harness that moves the spawned process's working directory, which would leave
 * this file's transcript under the pinned home and the hook's spool, registry
 * and retention under whatever the new directory resolves. The side that has
 * already resolved a home says which one, and `MYCO_HOME` is what the binary
 * reads first.
 *
 * What the hook says on stderr is noted, each line once per session: a hook
 * that refuses to capture (a command missing `--symbiont` or `--credential`,
 * no membership) exits 0 and says why only there.
 *
 * Returns the hook's parsed response, or null when Myco is not installed, the
 * binary fails, or the output is not the expected shape. Never throws and
 * never rejects: a capture path that breaks the host is worse than one that
 * captures nothing, and a plugin-only install legitimately has no binary.
 */
const pendingToolRecalls = new Set<string>();

function runMycoHook(
  directory: string,
  agent: string,
  sessionId: string,
  verb: string,
  payload: Record<string, unknown> | ((routingKey: string) => Record<string, unknown>),
  routingKey?: string | null,
): HookAnswer | null {
  const recall = verb === "prompt-recall";
  const prompt = verb === "user-prompt-submit";
  if (recall && !pendingToolRecalls.has(sessionId)) return null;
  if (recall || prompt || verb === "stop" || verb === "session-end") pendingToolRecalls.delete(sessionId);
  if (verb === "session-end") openReplies.delete(replyKey(directory, agent, sessionId));
  const key = routingKey === undefined ? routingKeyFor(directory) : routingKey;
  // The instance that does not speak for this session runs nothing: a second
  // participant would spawn a second hook per turn, mint an id nothing uses
  // and place a second context block in front of the model.
  //
  // Re-checked rather than remembered, exactly as the write path is. An
  // instance displaced while idle would otherwise keep injecting from a memo
  // taken before it lost the session — and an agent whose transcript it never
  // writes, like Pi, would reach that state on every session, since a claim
  // taken once and never touched goes stale on its own.
  const claimPath = claimPathFor(directory, agent, sessionId, key);
  if (key === null || claimPath === null || !holdsSessionClaim(directory, agent, sessionId, key)) return null;
  try {
    const answer = withClaimGate<HookAnswer | null>(claimPath, null, () => {
      if (!keepsSessionClaim(directory, agent, sessionId, key)) return null;
      const input = typeof payload === "function" ? payload(key) : payload;
      const pluginRoot = join(resolveMycoHome(directory), "member", "transcripts");
      const transcriptPath = input.transcript_path;
      const withinPluginRoot = typeof transcriptPath === "string"
        && (transcriptPath.startsWith(`${pluginRoot}/`) || transcriptPath.startsWith(`${pluginRoot}\\`));
      if (withinPluginRoot && transcriptPath !== transcriptPathFor(directory, agent, sessionId, key)) {
        noteOnce(`route-changed-${agent}-${sessionId}`, `${agent} session ${sessionId}: routing changed during capture — this hook waits for the next action`);
        return null;
      }
      return callMycoHook(directory, agent, sessionId, verb, input);
    });
    if (answer?.recallPending === true && (prompt || (recall && !answer.additionalContext))) pendingToolRecalls.add(sessionId);
    return answer;
  } catch (error) {
    noteOnce(`claim-error-${claimPath}`, `${agent} session ${sessionId}: cannot verify its claim (${(error as Error)?.message ?? "unknown"})`);
    return null;
  }
}

function callMycoHook(directory: string, agent: string, sessionId: string, verb: string, payload: Record<string, unknown>): HookAnswer | null {
      try {
        const run = spawnSync(
          resolveMycoBinary(directory),
          ["hook", verb, "--symbiont", agent, "--credential", MYCO_CREDENTIAL_SOURCE],
          {
            cwd: directory,
            env: { ...process.env, MYCO_HOME: resolveMycoHome(directory) },
            input: JSON.stringify(payload),
            timeout: MYCO_HOOK_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
            encoding: "utf-8",
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        const said = typeof run.stderr === "string" ? run.stderr : "";
        for (const line of said.split("\n").map((l) => l.trim().replace(/^\[myco\]\s*/, "")).filter(Boolean)) {
          noteOnce(`hook-said-${agent}-${sessionId}-${line}`, `${agent} session ${sessionId}: ${line}`);
        }
        if (run.error) throw run.error;
        if (run.status !== 0) throw new Error(`exited ${run.status ?? run.signal}`);
        const stdout = run.stdout;
        const trimmed = typeof stdout === "string" ? stdout.trim() : "";
        if (!trimmed) return {};
        if (!trimmed.startsWith("{")) return { additionalContext: trimmed };
        return JSON.parse(trimmed) as HookAnswer;
      } catch (error) {
        noteOnce(`hook-${agent}-${sessionId}`, `${agent} session ${sessionId}: could not run \`myco hook ${verb}\`: ${(error as Error)?.message ?? "unknown"} — this session is not captured`);
        return null;
      }
}

function wakePendingCapture(directory: string, agent: string, sessionId: string): void {
  const routingKey = routingKeyFor(directory, false);
  if (routingKey === null) return;
  callMycoHook(directory, agent, sessionId, "stop", transcriptHookPayload(directory, agent, sessionId, routingKey));
}

/** Completed initialization obligations and a hook answer awaiting its prompt append. */
const transcriptSessions = new Map<string, {
  header: boolean;
  started: boolean;
  pendingPrompt?: { submission: string; answer: HookAnswer };
  submissions?: Map<string, HookAnswer>;
}>();

function transcriptHookPayload(directory: string, agent: string, sessionId: string, routingKey: string): Record<string, unknown> {
  return {
    ...(agent === "cline" ? { conversationId: sessionId } : { session_id: sessionId }),
    transcript_path: transcriptPathFor(directory, agent, sessionId, routingKey),
    cwd: directory,
  };
}

/** Initialize before any turn record; each obligation completes only after its operation succeeds. */
function initializeTranscriptSession(directory: string, agent: string, sessionId: string, routingKey = routingKeyFor(directory, false)): CaptureResult {
  const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
  if (routingKey === null || claimPath === null || !holdsSessionClaim(directory, agent, sessionId, routingKey)) return { status: "refused" };
  try {
    return withClaimGate<CaptureResult>(claimPath, { status: "refused" }, () => {
      if (!keepsSessionClaim(directory, agent, sessionId, routingKey)) return { status: "refused" };
      const state = transcriptSessions.get(claimPath) ?? { header: false, started: false };
      transcriptSessions.set(claimPath, state);
      if (!state.header) {
        const status = appendTranscriptLine(directory, agent, sessionId, {
          type: "session",
          sessionId,
          agent,
          cwd: directory,
          at: new Date().toISOString(),
        });
        if (status !== "committed") return { status };
        state.header = true;
      }
      flushPendingCapture(directory, agent, sessionId, routingKey);
      if (state.started) return { status: "committed" };
      const answer = runMycoHook(directory, agent, sessionId, "session-start", transcriptHookPayload(directory, agent, sessionId, routingKey), routingKey);
      if (answer === null) return { status: "failed" };
      state.started = true;
      return { status: "committed", answer };
    });
  } catch (error) {
    noteOnce(`init-${agent}-${sessionId}`, `${agent} session ${sessionId}: cannot initialize capture (${(error as Error)?.message ?? "unknown"})`);
    return { status: "failed" };
  }
}

/** The host can report several text parts before it reports one end. */
const openReplies = new Map<string, { submissionId?: string; promptId?: string; failed: boolean }>();
const replyKey = (directory: string, agent: string, sessionId: string) => JSON.stringify([directory, agent, sessionId]);

function captureTurnEnd(directory: string, agent: string, sessionId: string): void {
  const key = replyKey(directory, agent, sessionId);
  const reply = openReplies.get(key);
  if (!reply) return;
  if (reply.failed) {
    openReplies.delete(key);
    return;
  }
  try {
    const status = captureTranscriptLine(directory, agent, sessionId, {
      type: "turn_ended", sessionId, submissionId: reply.submissionId, promptId: reply.promptId, at: new Date().toISOString(),
    });
    if (status === "committed") openReplies.delete(key);
  } catch (error) {
    noteOnce(`end-${key}`, `${agent} session ${sessionId}: cannot capture turn end (${(error as Error).message})`);
  }
}

/** All plugin turn records require the same session initialization obligations. */
function captureTranscriptLine(directory: string, agent: string, sessionId: string, record: Record<string, unknown>): CaptureStatus {
  const initialized = initializeTranscriptSession(directory, agent, sessionId);
  const status = initialized.status === "committed" ? appendTranscriptLine(directory, agent, sessionId, record) : initialized.status;
  const captured = status === "refused" ? retainPendingCapture(directory, agent, sessionId, record) : status;
  if (record.type === "response") {
    const key = replyKey(directory, agent, sessionId);
    const prior = openReplies.get(key);
    const submissionId = typeof record.submissionId === "string" ? record.submissionId : undefined;
    const promptId = typeof record.promptId === "string" ? record.promptId : undefined;
    openReplies.set(key, { submissionId, promptId, failed: captured !== "committed"
      || (prior?.failed === true && prior.submissionId === submissionId && prior.promptId === promptId) });
  }
  return captured;
}

function captureTranscriptPrompt(directory: string, agent: string, sessionId: string, text: string, submission?: string, origin: "human" | "agent_dispatch" = "human"): CaptureResult {
  const result = appendTranscriptPrompt(directory, agent, sessionId, text, submission, origin);
  if (result.status === "committed") {
    const key = replyKey(directory, agent, sessionId);
    if (!openReplies.has(key) || openReplies.get(key)?.submissionId !== submission) {
      openReplies.set(key, { submissionId: submission, promptId: result.answer?.promptId, failed: false });
    }
  }
  return result;
}

/** Retain a prompt identity until its transcript append commits. */
function appendTranscriptPrompt(directory: string, agent: string, sessionId: string, text: string, submission?: string, origin: "human" | "agent_dispatch" = "human"): CaptureResult {
  const record = { type: "prompt", sessionId, submissionId: submission, text, origin, at: new Date().toISOString() };
  const routingKey = routingKeyFor(directory);
  const initialized = initializeTranscriptSession(directory, agent, sessionId, routingKey);
  if (initialized.status !== "committed") return initialized.status === "refused"
    ? { status: retainPendingCapture(directory, agent, sessionId, record) }
    : initialized;
  const claimPath = claimPathFor(directory, agent, sessionId, routingKey);
  if (routingKey === null || claimPath === null) return { status: "refused" };
  try {
    const result = withClaimGate<CaptureResult>(claimPath, { status: "refused" }, () => {
      if (!keepsSessionClaim(directory, agent, sessionId, routingKey)) return { status: "refused" };
      const state = transcriptSessions.get(claimPath)!;
      if (submission !== undefined) {
        if (state.submissions === undefined) {
          state.submissions = new Map();
          for (const line of readFileSync(transcriptPathFor(directory, agent, sessionId, routingKey)!, "utf8").split("\n").filter(Boolean)) {
            let row: Record<string, unknown>;
            try { row = JSON.parse(line); } catch { continue; }
            if (row.type === "prompt" && typeof row.submissionId === "string") state.submissions.set(row.submissionId, typeof row.promptId === "string" ? { promptId: row.promptId } : {});
          }
        }
        const captured = state.submissions.get(submission);
        if (captured !== undefined) return { status: "committed", answer: captured };
      }
      const answer = submission !== undefined && state.pendingPrompt !== undefined && state.pendingPrompt.submission === submission ? state.pendingPrompt.answer
        : origin === "agent_dispatch" ? { promptId: globalThis.crypto.randomUUID() }
        : runMycoHook(directory, agent, sessionId, "user-prompt-submit", { ...transcriptHookPayload(directory, agent, sessionId, routingKey), prompt: text }, routingKey);
      if (answer !== null && submission !== undefined) state.pendingPrompt = { submission, answer };
      const status = appendTranscriptLine(directory, agent, sessionId, { ...record, promptId: answer?.promptId });
      if (status === "committed") delete state.pendingPrompt;
      return { status, answer: answer ?? undefined };
    });
    return result.status === "committed" ? result
      : { status: retainPendingCapture(directory, agent, sessionId, { ...record, promptId: result.answer?.promptId }), answer: result.answer };
  } catch (error) {
    noteOnce(`prompt-${agent}-${sessionId}`, `${agent} session ${sessionId}: cannot capture prompt (${(error as Error)?.message ?? "unknown"})`);
    return { status: "failed" };
  }
}

// <myco:project-pin-trust>
import pinFs from 'node:fs';
import pinOs from 'node:os';
import pinPath from 'node:path';
import { createHash as pinHash, randomUUID as pinNonce } from 'node:crypto';

const PROJECT_PIN_TRUST_DIRECTORY = 'project-pin-trust';
const PROJECT_PIN_GIT_TRUST_DIRECTORY = 'myco-project-pin-trust';
const PROJECT_PIN_MODE = 0o644;
const PROJECT_PIN_APPROVAL_MODE = 0o600;
const PROJECT_PIN_DIRECTORY_MODE = 0o700;
const PROJECT_PIN_UNSAFE_MODE = 0o022;
const pinUserHome = () => process.env.HOME || process.env.USERPROFILE || pinOs.homedir();
const pinDigest = value => pinHash('sha256').update(value).digest('hex');

function pinObjectIdentity(directory) {
  const stat = pinFs.statSync(directory);
  return [pinFs.realpathSync(directory), stat.dev, stat.ino, stat.birthtimeMs];
}

function projectPinContext(filePath) {
  const directory = pinPath.dirname(filePath);
  const root = pinFs.realpathSync(pinPath.dirname(directory));
  let repo = root;
  while (true) {
    const dotGit = pinPath.join(repo, '.git');
    if (pinFs.existsSync(dotGit)) {
      const stat = pinFs.lstatSync(dotGit);
      if (stat.isSymbolicLink()) throw new Error('git directory is a symlink');
      let common = dotGit;
      let linked = false;
      if (!stat.isDirectory()) {
        const match = /^gitdir: (.+)\s*$/.exec(pinFs.readFileSync(dotGit, 'utf8').trim());
        if (!match) throw new Error('invalid git directory');
        const admin = pinFs.realpathSync(pinPath.resolve(repo, match[1]));
        const commonFile = pinPath.join(admin, 'commondir');
        common = admin;
        if (pinFs.existsSync(commonFile)) {
          common = pinFs.realpathSync(pinPath.resolve(admin, pinFs.readFileSync(commonFile, 'utf8').trim()));
          const backlink = pinFs.realpathSync(pinPath.resolve(admin, pinFs.readFileSync(pinPath.join(admin, 'gitdir'), 'utf8').trim()));
          if (backlink !== pinFs.realpathSync(dotGit) || pinPath.dirname(admin) !== pinPath.join(common, 'worktrees')) throw new Error('unregistered worktree');
          linked = true;
        }
      }
      return { identity: JSON.stringify([pinObjectIdentity(common), pinPath.relative(repo, root), pinPath.basename(filePath)]), root: repo, linked };
    }
    const parent = pinPath.dirname(repo);
    if (parent === repo) return { identity: JSON.stringify([pinObjectIdentity(root), pinPath.basename(filePath)]), root, linked: false };
    repo = parent;
  }
}

function pinTrustLocation(homeDir) {
  const dotGit = pinPath.join(homeDir, '.git');
  if (!pinFs.existsSync(dotGit)) return { directory: pinPath.join(homeDir, '.myco', PROJECT_PIN_TRUST_DIRECTORY), anchor: homeDir };
  const stat = pinFs.lstatSync(dotGit);
  let metadata;
  if (stat.isDirectory()) metadata = pinFs.realpathSync(dotGit);
  else if (stat.isFile()) {
    const match = /^gitdir: (.+)\s*$/.exec(pinFs.readFileSync(dotGit, 'utf8').trim());
    if (!match) throw new Error('invalid user-home Git metadata pointer');
    metadata = pinFs.realpathSync(pinPath.resolve(homeDir, match[1]));
  } else throw new Error('user-home Git metadata must not be a symlink');
  let current = metadata;
  while (pinPath.basename(current) !== '.git') {
    if (pinFs.existsSync(pinPath.join(current, '.git'))) throw new Error('user-home Git metadata must be outside working trees');
    const parent = pinPath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { directory: pinPath.join(metadata, PROJECT_PIN_GIT_TRUST_DIRECTORY), anchor: metadata };
}

function projectPinRecord(filePath, homeDir, value) {
  return pinPath.join(pinTrustLocation(homeDir).directory, `${pinDigest(projectPinContext(filePath).identity)}${value === undefined ? "" : "-" + pinDigest(value.trim())}.json`);
}

/** Approval files stay within private user state, including protected metadata for a home checkout. */
function assertPinTrustDirectory(directory, homeDir) {
  const { anchor } = pinTrustLocation(homeDir);
  const authority = pinFs.realpathSync(anchor);
  let current = pinPath.resolve(directory);
  while (current !== pinPath.resolve(anchor)) {
    if (pinFs.existsSync(current)) {
      if (!pinFs.statSync(current).isDirectory()) throw new Error('project pin approval path is not a directory');
      const physical = pinFs.realpathSync(current);
      const relative = pinPath.relative(authority, physical);
      if (relative === '..' || relative.startsWith(`..${pinPath.sep}`) || pinPath.isAbsolute(relative)) throw new Error('project pin trust must remain in private user state');
      if (pinFs.lstatSync(current).isSymbolicLink() || pinFs.existsSync(pinPath.join(current, '.git'))) throw new Error('project pin trust must be outside project checkouts');
    }
    const parent = pinPath.dirname(current);
    if (parent === current) throw new Error('project pin trust must remain in private user state');
    current = parent;
  }
}

function assertProjectPinDirectory(filePath) {
  const directory = pinPath.dirname(filePath);
  if (pinFs.existsSync(directory) && pinFs.realpathSync(directory) !== pinPath.join(pinFs.realpathSync(pinPath.dirname(directory)), '.myco')) throw new Error('pin directory is a symlink');
}

function assertPinStat(stat, safeMode = true) {
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('pin must be a regular file');
  if (process.platform !== 'win32' && ((safeMode && (stat.mode & PROJECT_PIN_UNSAFE_MODE)) || (typeof process.getuid === 'function' && stat.uid !== process.getuid()))) throw new Error('pin ownership or permissions are unsafe');
}

/** One approved value, read once from the checked file, or no authority to follow it. */
function readApprovedProjectPin(filePath, homeDir = pinUserHome()) {
  try {
    const base = projectPinRecord(filePath, homeDir);
    assertPinTrustDirectory(pinPath.dirname(base), homeDir);
    const prefix = pinPath.basename(base, '.json') + '-';
    if (!pinFs.readdirSync(pinPath.dirname(base)).some(name => name.startsWith(prefix) && name.endsWith('.json'))) return null;
    const context = projectPinContext(filePath);
    assertProjectPinDirectory(filePath);
    const fd = pinFs.openSync(filePath, pinFs.constants.O_RDONLY | (pinFs.constants.O_NOFOLLOW ?? 0));
    try {
      assertPinStat(pinFs.fstatSync(fd));
      const value = pinFs.readFileSync(fd, 'utf8').trim();
      if (!value) return null;
      const record = projectPinRecord(filePath, homeDir, value);
      assertPinStat(pinFs.lstatSync(record));
      const approved = JSON.parse(pinFs.readFileSync(record, 'utf8'));
      return approved.identity === context.identity && (context.linked || approved.roots?.includes(context.root))
        && approved.valueDigest === pinDigest(value) ? value : null;
    } finally { pinFs.closeSync(fd); }
  } catch {
    return null;
  }
}

function projectPinIsTrusted(filePath, homeDir = pinUserHome()) {
  return readApprovedProjectPin(filePath, homeDir) !== null;
}

/** Validate the pin and approval destinations without changing either one. */
function preflightProjectPinWrite(filePath, homeDir = pinUserHome()) {
  assertProjectPinDirectory(filePath);
  projectPinContext(filePath);
  if (pinFs.existsSync(filePath)) assertPinStat(pinFs.lstatSync(filePath), false);
  const record = projectPinRecord(filePath, homeDir);
  assertPinTrustDirectory(pinPath.dirname(record), homeDir);
  for (const target of [pinPath.dirname(filePath), pinPath.dirname(record)]) {
    let ancestor = target;
    while (!pinFs.existsSync(ancestor)) ancestor = pinPath.dirname(ancestor);
    pinFs.accessSync(ancestor, pinFs.constants.W_OK);
  }
}

function approvalData(filePath, value, homeDir, ownerHome) {
  const context = projectPinContext(filePath);
  const record = projectPinRecord(filePath, homeDir, value);
  let roots = [];
  if (pinFs.existsSync(record)) {
    assertPinStat(pinFs.lstatSync(record));
    const approved = JSON.parse(pinFs.readFileSync(record, 'utf8'));
    if (approved.identity === context.identity && approved.valueDigest === pinDigest(value.trim())) roots = approved.roots ?? [];
  }
  return JSON.stringify({ identity: context.identity, roots: [...new Set([...roots, context.root])], valueDigest: pinDigest(value.trim()), ownerHome: pinPath.resolve(ownerHome ?? process.env.MYCO_HOME ?? pinPath.join(homeDir, '.myco')) }) + '\n';
}

function withPinApproval(filePath, value, homeDir, ownerHome, writePin) {
  preflightProjectPinWrite(filePath, homeDir);
  if (!value.trim()) throw new Error('pin is empty');
  const record = projectPinRecord(filePath, homeDir, value);
  pinFs.mkdirSync(pinPath.dirname(record), { recursive: true, mode: PROJECT_PIN_DIRECTORY_MODE });
  const lock = pinPath.join(pinPath.dirname(record), '.write.lock');
  pinFs.mkdirSync(lock, { mode: PROJECT_PIN_DIRECTORY_MODE });
  const temporary = pinPath.join(lock, 'approval.json');
  try {
    pinFs.writeFileSync(temporary, approvalData(filePath, value, homeDir, ownerHome), { mode: PROJECT_PIN_APPROVAL_MODE, flag: 'wx' });
    pinFs.chmodSync(temporary, PROJECT_PIN_APPROVAL_MODE);
    return writePin(() => pinFs.renameSync(temporary, record));
  } finally { pinFs.rmSync(lock, { recursive: true, force: true }); }
}

/** Explicit approval of an existing pin never changes the pin itself. */
function trustProjectPin(filePath, homeDir = pinUserHome(), ownerHome) {
  assertPinStat(pinFs.lstatSync(filePath));
  const value = pinFs.readFileSync(filePath, 'utf8').trim();
  const record = projectPinRecord(filePath, homeDir, value);
  if (readApprovedProjectPin(filePath, homeDir) === value) {
    const approved = JSON.parse(pinFs.readFileSync(record, 'utf8'));
    const owner = pinPath.resolve(ownerHome ?? process.env.MYCO_HOME ?? pinPath.join(homeDir, '.myco'));
    if (approved.ownerHome === owner) return;
  }
  withPinApproval(filePath, value, homeDir, ownerHome, publish => {
    if (pinFs.readFileSync(filePath, 'utf8').trim() !== value) throw new Error('pin changed during approval');
    publish();
  });
}

/** Publish the pin and its approval together; a failed approval leaves the prior pin intact. */
function writeTrustedProjectPin(filePath, value, options = {}) {
  const homeDir = options.homeDir ?? pinUserHome();
  return withPinApproval(filePath, value, homeDir, options.ownerHome, publish => {
    const previous = pinFs.existsSync(filePath) ? { bytes: pinFs.readFileSync(filePath), mode: pinFs.statSync(filePath).mode & 0o777 } : null;
    const mode = previous ? previous.mode & ~PROJECT_PIN_UNSAFE_MODE : PROJECT_PIN_MODE;
    const staged = `${filePath}.${pinNonce()}`;
    let changed = false;
    try {
      pinFs.mkdirSync(pinPath.dirname(filePath), { recursive: true });
      if (options.replace) {
        pinFs.writeFileSync(staged, value, { mode, flag: 'wx' });
        pinFs.chmodSync(staged, mode);
        pinFs.renameSync(staged, filePath);
        changed = true;
      } else {
        const fd = pinFs.openSync(filePath, 'wx', PROJECT_PIN_MODE);
        changed = true;
        try { pinFs.writeFileSync(fd, value); pinFs.fchmodSync(fd, PROJECT_PIN_MODE); } finally { pinFs.closeSync(fd); }
      }
      publish();
    } catch (error) {
      if (changed) {
        try {
          if (previous) { pinFs.writeFileSync(staged, previous.bytes, { mode: previous.mode, flag: 'wx' }); pinFs.chmodSync(staged, previous.mode); pinFs.renameSync(staged, filePath); }
          else pinFs.rmSync(filePath);
        } catch (rollback) { throw new AggregateError([error, rollback], 'project pin publication and rollback failed'); }
      }
      throw error;
    } finally { pinFs.rmSync(staged, { force: true }); }
  });
}

function projectPinTrustFiles(ownerHome, homeDir = pinUserHome()) {
  const { directory } = pinTrustLocation(homeDir);
  if (!pinFs.existsSync(directory)) return [];
  assertPinTrustDirectory(directory, homeDir);
  return pinFs.readdirSync(directory).filter(name => name.endsWith('.json')).flatMap(name => {
    const file = pinPath.join(directory, name);
    assertPinStat(pinFs.lstatSync(file));
    const record = JSON.parse(pinFs.readFileSync(file, 'utf8'));
    return record.ownerHome === pinPath.resolve(ownerHome) ? [file] : [];
  });
}

/** Purge only this installation's grants from the user's shared approval store. */
function removeProjectPinTrust(ownerHome, homeDir = pinUserHome()) {
  const { directory } = pinTrustLocation(homeDir);
  if (!pinFs.existsSync(directory)) return;
  assertPinTrustDirectory(directory, homeDir);
  const lock = pinPath.join(directory, '.write.lock');
  pinFs.mkdirSync(lock, { mode: PROJECT_PIN_DIRECTORY_MODE });
  try {
    for (const file of projectPinTrustFiles(ownerHome, homeDir)) pinFs.unlinkSync(file);
  } finally { pinFs.rmSync(lock, { recursive: true, force: true }); }
  if (pinFs.readdirSync(directory).length === 0) pinFs.rmdirSync(directory);
}
// </myco:project-pin-trust>
// </myco:shared-helpers>

const AGENT = "pi";

/** Ceiling on a tool dispatch, longer than a hook because a tool does real work. */
const MYCO_TOOL_TIMEOUT_MS = 10000;
/** The most one tool command may answer. */
const MYCO_TOOL_MAX_BYTES = 10 * 1024 * 1024;

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, boolean | { description?: string }> };
}

/**
 * Pi's session id is the basename of its transcript minus the timestamp
 * prefix and extension, matching the id the manifest's discovery pattern
 * captures so both name one session.
 */
function deriveSessionId(transcriptPath: string): string {
  const base = basename(transcriptPath).replace(/\.jsonl$/, "");
  const underscore = base.indexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

/** What one `myco tool` command answered. A union local to this file, which stands alone and imports nothing of Myco's. */
type ToolAnswer =
  | { kind: "answered"; result: unknown }
  /** Myco ran and refused, in its own words. */
  | { kind: "refused"; message: string }
  /** The binary never ran. */
  | { kind: "not_started"; reason: string }
  /** The binary ran and gave no answer this file can read. */
  | { kind: "unreadable"; reason: string };

/** Why a binary that did start was stopped before it finished, by the code the spawn reports. */
const STOPPED: Readonly<Record<string, string>> = {
  ETIMEDOUT: `it did not finish within ${MYCO_TOOL_TIMEOUT_MS / 1000} seconds`,
  ENOBUFS: `it answered more than ${MYCO_TOOL_MAX_BYTES / (1024 * 1024)} MB`,
};

/**
 * The one way this extension runs a `myco tool` command: bounded, and decoded whatever status it exits with. Its stderr
 * is for a person at a terminal and is not read; a launch that throws is an answer like any other.
 */
function runMycoTool(directory: string, args: readonly string[]): ToolAnswer {
  let run: SpawnSyncReturns<string>;
  try {
    run = spawnSync(resolveMycoBinary(directory), ["tool", ...args, "--json", "--credential", MYCO_CREDENTIAL_SOURCE], {
      cwd: directory,
      timeout: MYCO_TOOL_TIMEOUT_MS,
      maxBuffer: MYCO_TOOL_MAX_BYTES,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    return { kind: "not_started", reason: errorCode(error) };
  }
  if (run.error) {
    const code = errorCode(run.error);
    return Object.hasOwn(STOPPED, code) ? { kind: "unreadable", reason: STOPPED[code] } : { kind: "not_started", reason: code };
  }
  return decodeToolAnswer(run) ?? { kind: "unreadable", reason: `it exited ${run.status ?? run.signal} without an answer in the expected form` };
}

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown";
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === "string";

/**
 * The envelope `myco tool` prints, or null for anything else: a result from a command that succeeded, or a refusal
 * carrying a code and words. A code this file does not know keeps its words.
 */
function decodeToolAnswer(run: SpawnSyncReturns<string>): ToolAnswer | null {
  let envelope: unknown;
  try { envelope = JSON.parse(run.stdout); } catch { return null; }
  if (!isRecord(envelope)) return null;
  if (envelope.ok === true) return run.status === 0 && Object.hasOwn(envelope, "result") ? { kind: "answered", result: envelope.result } : null;
  const refusal = envelope.ok === false && isRecord(envelope.error) ? envelope.error : null;
  return refusal !== null && isText(refusal.code) && isText(refusal.message) ? { kind: "refused", message: refusal.message } : null;
}

/** Whether a listed element carries a name, and the optional fields this file reads in the form it reads them. */
function isListedTool(value: unknown): value is ListedTool {
  if (!isRecord(value) || !isText(value.name) || !isOptionalString(value.description)) return false;
  if (value.inputSchema === undefined) return true;
  if (!isRecord(value.inputSchema)) return false;
  const properties = value.inputSchema.properties;
  return properties === undefined || (isRecord(properties) && Object.values(properties).every((property) =>
    typeof property === "boolean" || (isRecord(property) && isOptionalString(property.description))));
}

/** What a person is told of an answer that carries no result. */
function failureWords(failure: Exclude<ToolAnswer, { kind: "answered" }>): string {
  switch (failure.kind) {
    case "refused": return failure.message;
    case "not_started": return `Myco could not be started on this machine (${failure.reason}).`;
    case "unreadable": return `Myco ran but its answer could not be read: ${failure.reason}.`;
  }
}

/**
 * Every Myco tool the installed binary serves, or null when it could not list them, which is said once.
 *
 * Enumerated rather than declared: the binary answers from the same catalogue
 * the Deployment validates against, so a schema this file could drift from
 * does not exist. Without a list the extension degrades to capture alone.
 */
function listMycoTools(directory: string): ListedTool[] | null {
  const answer = runMycoTool(directory, ["list"]);
  if (answer.kind === "answered" && Array.isArray(answer.result) && answer.result.every(isListedTool)) return answer.result;
  const failure = answer.kind === "answered" ? { kind: "unreadable" as const, reason: "its list of tools is not in the expected form" } : answer;
  noteOnce(`tools-unlisted-${directory}`, `Myco's tools are not available in this session yet, and the next session start tries again: ${failureWords(failure)}`);
  return null;
}

/** Dispatch one Myco tool through the binary; anything but a result is thrown in the words a person can act on. */
function callMycoTool(directory: string, toolName: string, input: unknown): unknown {
  const answer = runMycoTool(directory, ["call", toolName, "--input", JSON.stringify(input ?? {})]);
  if (answer.kind !== "answered") throw new Error(failureWords(answer));
  return answer.result;
}

/**
 * A listed tool's schema as Pi wants it. Every property is accepted as an
 * optional string or object and the binary validates: re-deriving types here
 * would be the second copy this design exists to avoid.
 */
function schemaFor(tool: ListedTool) {
  const properties = tool.inputSchema?.properties ?? {};
  const shape: Record<string, ReturnType<typeof Type.Optional>> = {};
  for (const [key, prop] of Object.entries(properties)) {
    shape[key] = Type.Optional(Type.Any({ description: typeof prop === "boolean" ? undefined : prop.description }));
  }
  return Type.Object(shape);
}

/** The part of Pi's handler context this extension reads: the project and the session's own transcript. */
interface PiContext {
  cwd?: string;
  sessionManager?: { getSessionFile?: () => string | undefined };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default function (pi: any) {
  const directory = process.cwd();
  let registered = false;

  /** Pi hands every handler `(event, ctx)`; the transcript and the project come from the context. */
  const sessionOf = (ctx: PiContext | undefined): { transcriptPath: string; sessionId: string; cwd: string } | null => {
    const transcriptPath = ctx?.sessionManager?.getSessionFile?.();
    if (!transcriptPath) return null;
    return { transcriptPath, sessionId: deriveSessionId(transcriptPath), cwd: ctx?.cwd || directory };
  };

  const registerTools = (): void => {
    if (registered) return;
    const listed = listMycoTools(directory);
    // Every listed tool is read before any is registered, and only a whole list registers: anything else leaves the
    // next session start to try again.
    if (listed === null || listed.length === 0) return;
    registered = true;
    for (const tool of listed) {
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        description: tool.description ?? "",
        parameters: schemaFor(tool),
        // Pi calls execute(toolCallId, params, signal, onUpdate, ctx) and reads `content`; a throw marks the call failed.
        execute: async (_toolCallId: string, params: unknown) => {
          const result = callMycoTool(directory, tool.name, params);
          return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }], details: result };
        },
      });
    }
  };

  pi.on("session_start", async (_event: unknown, ctx: PiContext) => {
    registerTools();
    const session = sessionOf(ctx);
    if (!session) return;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "session-start", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    if (answer?.additionalContext) {
      pi.sendMessage(
        { customType: "myco-context", content: answer.additionalContext, display: false },
        { deliverAs: "nextTurn" },
      );
    }
  });

  /**
   * Prompt submit: run the hook and hand the served block back as a custom
   * message. Pi writes the prompt into its own transcript, so nothing is
   * written here, and the prompt id the hook answers with is not stamped.
   */
  pi.on("before_agent_start", async (event: { prompt?: string }, ctx: PiContext) => {
    const session = sessionOf(ctx);
    const text = event?.prompt;
    if (!session || typeof text !== "string" || !text.trim()) return undefined;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "user-prompt-submit", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      prompt: text,
      cwd: session.cwd,
    });
    if (!answer?.additionalContext) return undefined;
    return { message: { customType: "myco-prompt-context", content: answer.additionalContext, display: false } };
  });

  pi.on("tool_result", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "prompt-recall", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    if (answer?.additionalContext) pi.sendMessage(
      { customType: "myco-prompt-context", content: answer.additionalContext, display: false },
      { deliverAs: "steer" },
    );
  });

  /** Turn end: ship whatever Pi has appended to its transcript since the last pass. */
  pi.on("agent_end", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    runMycoHook(session.cwd, AGENT, session.sessionId, "stop", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
  });

  pi.on("session_shutdown", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    runMycoHook(session.cwd, AGENT, session.sessionId, "session-end", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    // A session resumed in a new Pi process takes the session at once.
    releaseSessionClaim(session.cwd, AGENT, session.sessionId);
  });

  pi.on("session_before_compact", async (_event: unknown, ctx: PiContext) => {
    const session = sessionOf(ctx);
    if (!session) return;
    const answer = runMycoHook(session.cwd, AGENT, session.sessionId, "post-compact", {
      session_id: session.sessionId,
      transcript_path: session.transcriptPath,
      cwd: session.cwd,
    });
    if (answer?.additionalContext) {
      pi.sendMessage(
        { customType: "myco-context", content: answer.additionalContext, display: false },
        { deliverAs: "nextTurn" },
      );
    }
  });

  // Last: tell a global Myco extension, loaded after this one, that this
  // project's capture is handled here. A binary that cannot run leaves the
  // global extension capturing rather than both silent.
  if (isRunnableBinary(resolveMycoBinary(directory))) {
    (globalThis as Record<symbol, unknown>)[Symbol.for("myco.member-extension")] = directory;
  }
}
