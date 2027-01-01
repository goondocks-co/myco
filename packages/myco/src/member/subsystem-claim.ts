/**
 * Which Myco home on this machine owns a piece of machine-wide work, such as the agents' settings. Two homes would
 * otherwise overwrite each other's. A claim is a file under `resolveClaimsHome()/claims/`, one area for every home, and
 * its owner is the path of the home that took it. It stands until its owner releases it or another home takes it over.
 */
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { defaultMycoHome } from '@myco/paths/home.js';

/** The symbiont-config (hooks/MCP) management subsystem — the one claim in use. */
export const SYMBIONT_CONFIG_SUBSYSTEM = 'symbiont-config';

export interface SubsystemClaim {
  subsystem: string;
  /** The owning home's path. */
  owner: string;
  /** The pid that took the claim — informational only. */
  pid: number;
  claimed_at: number;
}

/** Injectable seams so the claim store is testable against a folder of its own. */
export interface ClaimDeps {
  /** Override the shared claims storage root (default: `resolveClaimsHome()`). Tests inject a temp dir here. */
  claimsHome?: string;
  /** Owner pid to record (default: this process). */
  pid?: number;
  /** Clock (default: Date.now). */
  now?: () => number;
}

/**
 * The machine-global location for subsystem claims: the canonical default home (`~/.myco`, under the user's home
 * directory), whatever home this process runs under.
 *
 * Every home on a machine reads and writes the one claims area: the default home and any
 * non-default home alike, whether a process reaches its home through `MYCO_HOME`, a project's `.myco/runtime.home` pin or
 * the machine pin. No environment variable moves it: a variable a launch script sets is lost the moment a verb is
 * reached another way (a pin that names the binary itself), and a home that reads claims from its own directory
 * thinks it owns the machine's global configuration (#1561 plan §6.3).
 */
export function resolveClaimsHome(): string {
  return defaultMycoHome();
}

function claimsDir(claimsHome: string): string {
  return path.join(claimsHome, 'claims');
}

function claimPath(subsystem: string, claimsHome: string): string {
  return path.join(claimsDir(claimsHome), `${subsystem}.json`);
}

export function readClaim(subsystem: string, claimsHome = resolveClaimsHome()): SubsystemClaim | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(claimPath(subsystem, claimsHome), 'utf-8')) as Partial<SubsystemClaim>;
    if (typeof parsed.owner === 'string' && typeof parsed.pid === 'number' && typeof parsed.subsystem === 'string') {
      return parsed as SubsystemClaim;
    }
    return null;
  } catch {
    return null;
  }
}

/** Assert ownership of `subsystem` for `owner`. Idempotent (overwrites). Best-effort. */
export function claimSubsystem(subsystem: string, owner: string, deps: ClaimDeps = {}): void {
  const home = deps.claimsHome ?? resolveClaimsHome();
  const claim: SubsystemClaim = {
    subsystem,
    owner,
    pid: deps.pid ?? process.pid,
    claimed_at: (deps.now ?? Date.now)(),
  };
  try {
    fs.mkdirSync(claimsDir(home), { recursive: true });
    atomicWriteFileSync(claimPath(subsystem, home), JSON.stringify(claim, null, 2) + '\n');
  } catch { /* best-effort — a missing claim just means the peer doesn't defer */ }
}

/** Release a claim. Only the recorded owner may release it. */
export function releaseSubsystemClaim(subsystem: string, owner: string, deps: ClaimDeps = {}): void {
  const home = deps.claimsHome ?? resolveClaimsHome();
  const claim = readClaim(subsystem, home);
  if (claim && claim.owner === owner) {
    try { fs.unlinkSync(claimPath(subsystem, home)); } catch { /* already gone */ }
  }
}

/**
 * True when a DIFFERENT daemon holds a claim on `subsystem`. The caller
 * (`self`, an owner token) should defer the subsystem's work. A claim by
 * `self`, or no claim at all, returns false. Durable: the claim stands until
 * explicitly released, so this is a pure function of the on-disk marker — no
 * process-liveness check.
 */
export function isClaimedByPeer(subsystem: string, self: string, deps: ClaimDeps = {}): boolean {
  const home = deps.claimsHome ?? resolveClaimsHome();
  const claim = readClaim(subsystem, home);
  return claim !== null && claim.owner !== self;
}
