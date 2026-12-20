/**
 * A configuration directory of the run's own, for a harness pointed at one by
 * a variable.
 *
 * The directory is inside the run's own and goes when the run does, so what
 * the harness writes beside its configuration (sessions, history, logs) is the
 * run's and never the machine's. It is built from nothing on every attempt: a
 * worker killed mid-run leaves a home behind, and the run it belongs to is
 * claimed again under the same id. Only the worker's user can read it.
 *
 * What goes into the directory is each harness's own: which of the machine's
 * settings are carried, how its login reaches the run, and which settings are
 * the run's rather than the machine's.
 */
import nodeFs from 'node:fs';
const { mkdirSync, rmSync } = nodeFs;
import { join } from 'node:path';
import type { LaunchSpec } from '../events.js';

/** A launch as its harness is about to be started: the program, its whole environment and its folder. */
export interface LaunchCheck {
  command: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The run's directory, which records every process started for it. */
  runDirectory: string;
  signal: AbortSignal;
}

/** What a written home adds to its launch. */
export interface PreparedRunHome {
  /** Variables beside the one naming the home. */
  env: Record<string, string>;
  /** Arguments before the harness's own. */
  args: readonly string[];
  /** Whether the harness starts processes that lead groups of their own, which end with the run. */
  detaches: boolean;
  /** Asked before the session starts: why this launch must not go ahead, or null where it may. */
  refusal(launch: LaunchCheck): Promise<string | null>;
}

/** Writes what a harness that reads a configuration directory of the run's own finds there. */
export type RunHomeWriter = (home: string, spec: LaunchSpec) => PreparedRunHome | void;

/** The name of a harness's configuration directory inside a run's. */
export const runHomeName = (harness: string): string => `${harness}-home`;

/** An empty directory named `name` inside the run's directory, replacing whatever an earlier attempt left there. */
export function freshRunHome(scratchDir: string, name: string): string {
  const home = join(scratchDir, name);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}
