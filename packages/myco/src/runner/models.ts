/**
 * The models each harness a worker offers can run, listed the way its manifest says (`runner.worker.models`).
 *
 * One path lists every harness: a `command` whose output is one model id per line, or an `exchange` of JSON lines on
 * the harness's standard input and output whose answer holds the list, read page by page where the manifest names a
 * cursor. Nothing here names a harness. A listing is started as a run is, through its driver's `launch`, on the
 * machine's own login: in a directory of its own that holds whatever home the harness is given and goes with it, and
 * without the variables a run never inherits. Its whole process group is stopped once it has answered or once
 * `MODEL_LISTING_TIMEOUT_MS` has passed, so a listing leaves no process and no file behind.
 *
 * What a listing answers is normalized by the same rule the Deployment applies to a stored catalog
 * (`parseModelCatalog`): a model the harness's settings would refuse is not offered, and a list past the bound is cut.
 */
import { parseModelCatalog, type ModelCatalog } from '@goondocks/myco-shared/execution-profile';
import type { Driver } from './events.js';
import { harnessById, type Harness, type ModelListing } from './harnesses.js';
import { sharedLoginFile } from './run-login.js';
import { offTurn, type TakeTurn } from './sign-in-turns.js';
import { driverFor } from './drivers/registry.js';
import { launchEnvironment, recordOf } from './drivers/stream.js';
import { spawnOwnedGroup } from './process-group.js';
import { allocateRunDirectory, discardOwnedRunDirectory } from './run-directory.js';

/** How long one harness's listing may take before it is stopped and reported as failed. */
export const MODEL_LISTING_TIMEOUT_MS = 30_000;

/** Why a listing the worker gave up is not answered. */
const STOPPED = 'the worker stopped';

/** The most output a listing is read for; a harness writing more is stopped and its listing fails. */
const MAX_LISTING_OUTPUT_CHARS = 8 * 1024 * 1024;

/**
 * Every value at a dotted path: `a.b` reads key `b` of key `a`, and `a[].b` reads `b` of every entry of the list at
 * `a`. A step that finds nothing ends that branch.
 */
export function valuesAt(value: unknown, path: string): unknown[] {
  let current: unknown[] = [value];
  for (const step of path.split('.')) {
    const each = step.endsWith('[]');
    const key = each ? step.slice(0, -2) : step;
    current = current.flatMap((item) => {
      const next = recordOf(item)?.[key];
      if (next === undefined) return [];
      if (!each) return [next];
      return Array.isArray(next) ? next : [];
    });
  }
  return current;
}

const first = (value: unknown, path: string | undefined): unknown => (path === undefined ? undefined : valuesAt(value, path)[0]);

/** The facts of one listed entry, read through the manifest's fields, in the shape a catalog keeps. */
function entryOf(item: unknown, listing: Extract<ModelListing, { kind: 'exchange' }>): Record<string, unknown> {
  const { fields } = listing;
  const id = first(item, fields.id);
  const efforts = fields.efforts === undefined ? [] : valuesAt(item, fields.efforts).flatMap((v) => (Array.isArray(v) ? v : [v]));
  return {
    id, label: first(item, fields.label), isDefault: first(item, fields.isDefault),
    resolvesTo: first(item, fields.resolvesTo), upgrade: first(item, fields.upgrade), efforts,
    ...providerOf(id, listing.provider),
  };
}

const providerOf = (id: unknown, provider: ModelListing['provider']): { provider?: string } =>
  provider === 'id-prefix' && typeof id === 'string' && id.includes('/') ? { provider: id.slice(0, id.indexOf('/')) } : {};

/** Whether an answer holds every value `where` names. */
const answers = (message: unknown, where: Readonly<Record<string, string | number>>): boolean =>
  Object.entries(where).every(([path, expected]) => valuesAt(message, path).some((value) => value === expected));

/** The most pages of one listing a worker reads; a harness with more is read no further. */
export const MAX_LISTING_PAGES = 10;

/** `message` with `value` written at the dotted path `at`, the objects on the way made where absent. */
function withValueAt(message: Readonly<Record<string, unknown>>, at: string, value: unknown): Record<string, unknown> {
  const copy = structuredClone(message) as Record<string, unknown>;
  const steps = at.split('.');
  let node = copy;
  for (const step of steps.slice(0, -1)) {
    const next = recordOf(node[step]) ?? {};
    node[step] = next;
    node = next;
  }
  node[steps.at(-1)!] = value;
  return copy;
}

/** What a listing process is given: where it runs, the environment it is started under, and what bounds it. */
export interface ListingOptions { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs?: number; /** The name the program is called by, where it is started by its path. */ argv0?: string }

/**
 * Run one listing and answer the raw entries it listed, or throw saying why it could not. The process leads a group
 * of its own, and the whole group is stopped once it answers, on the timeout, or when `signal` aborts,
 * and is gone before this answers.
 */
export async function runListing(binary: string, listing: ModelListing, options: ListingOptions): Promise<Listed> {
  const timeoutMs = options.timeoutMs ?? MODEL_LISTING_TIMEOUT_MS;
  const deadline = AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]);
  const owned = spawnOwnedGroup(binary, listing.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: [listing.kind === 'exchange' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    ...(options.argv0 === undefined ? {} : { argv0: options.argv0 }),
  }, deadline);
  const { child } = owned;
  let errors = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { if (errors.length < 2000) errors += chunk; });
  child.stdin?.on('error', () => undefined);
  let expired: (() => void) | undefined;
  try {
    owned.assertStarted();
    return await new Promise<Listed>((resolve, reject) => {
      let held = '';
      let read = 0;
      let pages = 0;
      const lines: string[] = [];
      const listed: Record<string, unknown>[] = [];
      const send = (message: Readonly<Record<string, unknown>>): void => { child.stdin?.write(`${JSON.stringify(message)}\n`); };
      const onLine = (line: string): void => {
        if (listing.kind === 'command') { lines.push(line); return; }
        let message: unknown;
        try { message = JSON.parse(line); } catch { return; }
        if (!answers(message, listing.answer.where)) return;
        const list = valuesAt(message, listing.answer.list)[0];
        if (!Array.isArray(list)) { reject(new Error(`its answer held no list at ${listing.answer.list}`)); return; }
        listed.push(...list.map((item) => entryOf(item, listing)));
        pages += 1;
        const cursor = listing.page === undefined ? undefined : valuesAt(message, listing.page.cursor)[0];
        const page = listing.page;
        const more = page !== undefined && typeof cursor === 'string' && cursor !== '';
        if (more && pages < MAX_LISTING_PAGES) {
          send(withValueAt(listing.send.at(-1)!, page.param, cursor));
          return;
        }
        // A page bound reached with a next page still offered leaves the list incomplete.
        resolve({ entries: listed, truncated: more });
      };
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        read += chunk.length;
        if (read > MAX_LISTING_OUTPUT_CHARS) { reject(new Error(`it wrote more than ${MAX_LISTING_OUTPUT_CHARS} characters`)); return; }
        held += chunk;
        let at = held.indexOf('\n');
        while (at >= 0) {
          const line = held.slice(0, at).trim();
          held = held.slice(at + 1);
          if (line.length > 0) onLine(line);
          at = held.indexOf('\n');
        }
      });
      expired = (): void => reject(new Error(options.signal.aborted ? STOPPED : `it did not answer within ${timeoutMs / 1000}s`));
      if (deadline.aborted) expired();
      else deadline.addEventListener('abort', expired, { once: true });
      child.once('error', (error) => reject(new Error(`it could not be started: ${error.message}`)));
      void owned.exit.then((code) => {
        if (held.trim().length > 0) onLine(held.trim());
        held = '';
        if (listing.kind === 'command' && code === 0) {
          resolve({ entries: lines.map((id) => ({ id, ...providerOf(id, listing.provider) })), truncated: false });
          return;
        }
        const said = errors.trim().split('\n').slice(-3).join(' ').slice(0, 300);
        reject(new Error(`it exited ${code < 0 ? 'on a signal' : code} without listing models${said === '' ? '' : `: ${said}`}`));
      }, reject);
      if (listing.kind === 'exchange') for (const message of listing.send) send(message);
    });
  } finally {
    if (expired !== undefined) deadline.removeEventListener('abort', expired);
    await owned.dispose();
  }
}

/** What a listing read: its entries, and whether a next page was left unread. */
export interface Listed { entries: Record<string, unknown>[]; truncated: boolean }

/** The models one harness listed, as a catalog keeps them, or why it could not list them. */
export type HarnessListing = { ok: true; catalog: ModelCatalog } | { ok: false; harness: string; reason: string };

/**
 * List one harness's models through its manifest's declaration, in a directory of the listing's own under `root`, on its
 * turn where the machine's login is used one at a time.
 */
export async function listHarnessModels(id: string, root: string, signal: AbortSignal, clock: () => number = Date.now, takeTurn?: TakeTurn): Promise<HarnessListing | null> {
  const harness = harnessById(id);
  if (harness?.models === undefined) return null;
  const listing = harness.models;
  const driver = driverFor(id);
  if (driver === null) return null;
  const login = sharedLoginFile(harness);
  try {
    const onTurn = login === null || takeTurn === undefined ? offTurn : await takeTurn(login, signal);
    if (onTurn === null) return { ok: false, harness: id, reason: STOPPED };
    return await onTurn(() => listInTurn(harness, listing, driver, root, signal, clock));
  } catch (error) { return { ok: false, harness: id, reason: error instanceof Error ? error.message : String(error) }; }
}

async function listInTurn(harness: Harness, listing: ModelListing, driver: Driver, root: string, signal: AbortSignal, clock: () => number): Promise<HarnessListing> {
  const { id } = harness;
  const cwd = allocateRunDirectory(root, { purpose: 'model-listing', harnessId: id });
  try {
    // Started as a run on the machine's own login is: the same isolation, home and omitted variables.
    const launch = driver.launch({ scratchDir: cwd, credentialEnv: {} });
    const { entries, truncated } = await runListing(launch.program.command, listing, { cwd, env: launchEnvironment(launch.env, launch.omitInherited), signal, argv0: launch.program.argv0 });
    const catalog = parseModelCatalog({
      harness: id, source: { kind: listing.kind, command: [harness.binary, ...listing.args].join(' ') }, signIn: 'worker-login',
      fetchedAt: clock(), models: entries, truncated,
    });
    if (catalog === null) return { ok: false, harness: id, reason: 'its settings take no model, so it has none to list' };
    return { ok: true, catalog };
  } catch (error) {
    return { ok: false, harness: id, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    // Windows can hold the folder a moment after its process ended. A refused removal is queued for the runner's next pass, so the listing stands.
    try { discardOwnedRunDirectory(cwd); } catch { /* queued by the discard itself */ }
  }
}

/** Every listing of `harnesses` whose manifest declares one, each in turn: one harness's failure never stops another's. */
export async function listModels(harnesses: readonly string[], root: string, signal: AbortSignal, clock: () => number = Date.now, takeTurn?: TakeTurn): Promise<HarnessListing[]> {
  const out: HarnessListing[] = [];
  for (const id of harnesses) {
    if (signal.aborted) break;
    const listed = await listHarnessModels(id, root, signal, clock, takeTurn);
    if (listed !== null) out.push(listed);
  }
  return out;
}
