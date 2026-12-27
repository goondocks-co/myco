import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { ensurePrivateFile, pathIsAbsent, readPrivateJson, writePrivateFileAtomic } from './store.js';
import type { Login, Owner } from './session-owner.js';
import type { SessionState } from './session-state.js';

export const CAPTURE_LOSS_FILE = 'capture-losses.json';
/** The counts of one member's losses, or of capture nobody can be told to have made; those of capture that names nobody are in `CAPTURE_LOSS_FILE`. */
const MEMBER_LOSS_FILE = /^capture-losses\.[0-9a-f]{16}\.json$/;
const lossFileOf = (memberId: Owner): string => memberId === undefined ? CAPTURE_LOSS_FILE : `capture-losses.${lossKey(memberId ?? '').slice(0, 16)}.json`;
export const MAX_RECENT_CAPTURE_LOSSES = 500;
export type CaptureLossKind = 'payload' | 'plan' | 'record' | 'transcript';
export const CAPTURE_LOSS_DAY_MS = 24 * 60 * 60 * 1000;
export const CAPTURE_LOSS_DAYS = 7;
const RETAIN_LOSS_DAYS = 30;
export interface CaptureLoss { key: string; kind: CaptureLossKind; at: number; count?: number }
export type CaptureLossTotals = { payloads: number; plans: number; records: number; transcripts: number };
type DatedLosses = CaptureLossTotals & { day: number; lastAt: number };
type ImportedDay = [day: number, payloads: number, plans: number, records: number, transcripts: number];
type ImportedLosses = CaptureLossTotals & { key: string; days?: ImportedDay[]; undated?: CaptureLossTotals };
interface Losses extends CaptureLossTotals { version: 1; recent: string[]; lastAt?: number; imports?: ImportedLosses[]; days?: DatedLosses[]; undated?: CaptureLossTotals }
export const CAPTURE_LOSS_FIELDS = ['payloads', 'plans', 'records', 'transcripts'] as const;
const validCaptureLossTotals = (value: CaptureLossTotals): boolean => value !== null && typeof value === 'object' && CAPTURE_LOSS_FIELDS.every((field) => Number.isSafeInteger(value[field]) && value[field] >= 0);
const validOptionalTotals = (value: CaptureLossTotals | undefined): boolean => value === undefined || validCaptureLossTotals(value);
const addCount = (previous: number, added: number): number => Math.min(Number.MAX_SAFE_INTEGER, previous + added);
const emptyTotals = (): CaptureLossTotals => ({ payloads: 0, plans: 0, records: 0, transcripts: 0 });
const lossKey = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
const maxTotals = (source: CaptureLossTotals, previous?: CaptureLossTotals): CaptureLossTotals => Object.fromEntries(CAPTURE_LOSS_FIELDS.map(field => [field, Math.max(previous?.[field] ?? 0, source[field])])) as CaptureLossTotals;
const addTotals = (target: CaptureLossTotals, source: CaptureLossTotals, previous?: CaptureLossTotals): void => {
  for (const field of CAPTURE_LOSS_FIELDS) target[field] = addCount(target[field], Math.max(0, source[field] - (previous?.[field] ?? 0)));
};
const dayTotals = (counts: Losses, day: number, at: number): DatedLosses => {
  let bucket = counts.days!.find(entry => entry.day === day);
  if (!bucket) counts.days!.push(bucket = { ...emptyTotals(), day, lastAt: at });
  bucket.lastAt = Math.max(bucket.lastAt, at);
  return bucket;
};
const validDays = (days: DatedLosses[] | undefined): boolean => days === undefined || Array.isArray(days) && days.every(day => validCaptureLossTotals(day) && Number.isSafeInteger(day.day) && Number.isFinite(day.lastAt));

const recordingFailures = new Set<string>();

/** Accounting failure is reported once per process and never escapes into delivery. */
export function attemptCaptureLossRecording(scope: string, record: () => boolean | void): boolean {
  try { return record() !== false; }
  catch (error) {
    if (!recordingFailures.has(scope)) {
      recordingFailures.add(scope);
      try { process.stderr.write(`[myco] capture loss accounting unavailable: ${error instanceof Error ? error.message : String(error)}; delivery continues\n`); } catch { /* stderr may also be unavailable */ }
    }
    return false;
  }
}

/** Bounded project accounting, independent of session-state retirement and refusal-log rotation: one member's losses, or those of capture that names nobody. */
export class CaptureLossLedger {
  constructor(private readonly dir: string, private readonly now: () => number = Date.now, memberId?: Owner, private readonly name: string = lossFileOf(memberId)) {}

  get file(): string { return path.join(this.dir, this.name); }

  read(): Losses {
    const file = this.file;
    const read = readPrivateJson<Losses>(file);
    if (!read.ok && read.reason === 'missing' && pathIsAbsent(file)) return { version: 1, ...emptyTotals(), recent: [] };
    if (!read.ok) throw new Error(`Capture loss counts could not be read (${read.reason})`);
    const value = read.value;
    if (value && typeof value === 'object') {
      value.records ??= 0;
      value.transcripts ??= 0;
      if (Array.isArray(value.imports)) for (const entry of value.imports) {
        if (entry !== null && typeof entry === 'object') entry.transcripts ??= 0;
      }
    }
    if (value?.version !== 1 || !validCaptureLossTotals(value) || !Array.isArray(value.recent)
      || value.recent.some((key) => typeof key !== 'string')
      || !validDays(value.days)
      || !validOptionalTotals(value.undated)
      || (value.imports !== undefined && (!Array.isArray(value.imports) || value.imports.some((entry) => !entry || typeof entry.key !== 'string' || !validCaptureLossTotals(entry) || entry.days !== undefined && (!Array.isArray(entry.days) || entry.days.some(day => !Array.isArray(day) || day.length !== CAPTURE_LOSS_FIELDS.length + 1 || day.some(n => !Number.isSafeInteger(n)))) || !validOptionalTotals(entry.undated))))) throw new Error('Capture loss counts could not be read');
    return value;
  }

  record(losses: readonly CaptureLoss[]): boolean {
    if (losses.length === 0) return true;
    return attemptCaptureLossRecording(this.dir, () => this.mutate((counts) => {
      let changed = false;
      for (const loss of losses) {
        const count = loss.count ?? 1;
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid capture loss count');
        if (count === 0) continue;
        const key = lossKey(`${loss.kind}:${loss.key}`);
        if (counts.recent.includes(key)) continue;
        const field: keyof CaptureLossTotals = `${loss.kind}s`;
        const day = Math.floor(loss.at / CAPTURE_LOSS_DAY_MS);
        if (!Number.isSafeInteger(day) || !Number.isFinite(loss.at) || Number.isNaN(new Date(loss.at).getTime())) throw new Error('Invalid capture loss time');
        const dated = dayTotals(counts, day, loss.at);
        dated[field] = addCount(dated[field], count);
        counts[field] = addCount(counts[field], count);
        counts.lastAt = Math.max(counts.lastAt ?? loss.at, loss.at);
        counts.recent.push(key);
        changed = true;
      }
      return changed;
    }));
  }

  private mutate(change: (counts: Losses) => boolean): void {
    const lock = path.join(this.dir, '.capture-losses.lock');
    ensurePrivateFile(lock);
    withFileLockSync(lock, () => {
      const counts = this.read();
      if (counts.days === undefined) {
        counts.undated = maxTotals(counts);
        counts.days = [];
      }
      counts.undated ??= emptyTotals();
      if (!change(counts)) return;
      const today = Math.floor(this.now() / CAPTURE_LOSS_DAY_MS);
      counts.days = counts.days.filter(entry => entry.day > today - RETAIN_LOSS_DAYS && entry.day <= today);
      counts.recent = counts.recent.slice(-MAX_RECENT_CAPTURE_LOSSES);
      if (counts.imports) counts.imports = counts.imports.slice(-MAX_RECENT_CAPTURE_LOSSES);
      writePrivateFileAtomic(this.file, JSON.stringify(counts));
    }, { wait: false });
  }

  /** Import a held directory's ledgers, each member's into their own, before its repository's migration removes them. */
  static transfer(sourceDir: string, targetDir: string, stableIdentity: string): void {
    const names = pathIsAbsent(sourceDir) ? [] : fs.readdirSync(sourceDir).filter((name) => MEMBER_LOSS_FILE.test(name));
    for (const name of [CAPTURE_LOSS_FILE, ...names]) {
      new CaptureLossLedger(targetDir, Date.now, undefined, name).take(new CaptureLossLedger(sourceDir, Date.now, undefined, name).read(), stableIdentity);
    }
  }

  private take(source: Losses, stableIdentity: string): void {
    if (CAPTURE_LOSS_FIELDS.every((field) => source[field] === 0)) return;
    const key = lossKey(stableIdentity);
    this.mutate((counts) => {
      const previous = counts.imports?.find((entry) => entry.key === key);
      if (CAPTURE_LOSS_FIELDS.every((field) => source[field] <= (previous?.[field] ?? 0))) return false;
      const dated = source.days !== undefined && (previous === undefined || previous.days !== undefined);
      addTotals(counts, source, previous);
      addTotals(counts.undated!, dated ? source.undated ?? emptyTotals() : source, dated ? previous?.undated : previous);
      if (dated) for (const day of source.days!) {
        const prior = previous?.days?.find(entry => entry[0] === day.day);
        const merged = dayTotals(counts, day.day, day.lastAt);
        for (const [index, field] of CAPTURE_LOSS_FIELDS.entries()) merged[field] = addCount(merged[field], Math.max(0, day[field] - (prior?.[index + 1] ?? 0)));
      }
      counts.imports = [...(counts.imports ?? []).filter((entry) => entry.key !== key), {
        key, ...maxTotals(source, previous),
        days: source.days?.map(day => [day.day, day.payloads, day.plans, day.records, day.transcripts]),
        undated: source.undated && CAPTURE_LOSS_FIELDS.some(field => source.undated![field] > 0) ? source.undated : undefined,
      }];
      counts.lastAt = Math.max(counts.lastAt ?? 0, source.lastAt ?? 0);
      return true;
    });
  }
}

/** Queue loss accounting with the receipt that gives the capture an explicit disposition. */
export function recordSessionLoss(state: SessionState, key: string, kind: CaptureLossKind, at: number): void {
  (state.pendingLosses ??= []).push({ key, kind, at });
}

/** The members whose losses `login` is told of: their own, and those of capture that names nobody. */
export const lossesToldTo = (login: Login | null): Array<string | undefined> => login?.memberId === undefined ? [undefined] : [undefined, login.memberId];

export function readCaptureLoss(dir: string, login: Login | null = null): { readable: true; payloads: number; plans: number; records: number } | { readable: false } {
  try {
    const told = emptyTotals();
    for (const memberId of lossesToldTo(login)) addTotals(told, new CaptureLossLedger(dir, Date.now, memberId).read());
    return { readable: true, payloads: told.payloads, plans: told.plans, records: told.records };
  } catch {
    process.stderr.write('[myco] member: capture loss counts could not be read\n');
    return { readable: false };
  }
}
