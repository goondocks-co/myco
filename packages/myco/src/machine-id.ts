/*
 * Copyright 2026 Goondocks.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Machine identity generation — deterministic `{github_user}_{machine_hash}` format.
 *
 * The machine ID uniquely identifies a (user, machine) pair for backup dedup
 * and team sync. It is computed once, cached to `~/.myco/machine_id`,
 * and reused on subsequent calls — one identity per machine, shared across
 * every Grove and every project on that machine.
 *
 * Format: `{github_user}_{machine_hash}` where machine_hash is a truncated
 * SHA-256 of `os.hostname() + os.homedir()`.
 */

import { execFileSync } from '@goondocks/myco-shared/child-process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveMachineIdPath } from './paths/home.js';

/** Length of the truncated machine hash suffix. */
const MACHINE_HASH_LENGTH = 8;

/** Fallback GitHub username when `gh` CLI is unavailable. */
const FALLBACK_GITHUB_USER = 'local';

/**
 * Timeout for the best-effort `gh` username lookup during id generation.
 *
 * The username is only a cosmetic prefix on the machine id; the id's
 * stability comes from the persisted `~/.myco/machine_id` file and the
 * deterministic machine hash, NOT from `gh`. Generation only happens on a
 * cold module cache AND an absent id file, and it now sits on the
 * synchronous synced-write path (`syncRow` → `getTeamMachineId` →
 * `getMachineId`) for processes that never ran `initTeamContext`
 * (MCP server, agent subprocess). A long `gh` timeout there would stall
 * the first synced write. Bound it tightly so a slow/hung/unauthenticated
 * `gh` falls back to FALLBACK_GITHUB_USER fast instead of blocking the
 * write path. The persisted id is unaffected once written.
 */
const GH_USER_TIMEOUT_MS = 1500;

/** The id already read for one resolved path. A different path reads its own file. */
let cachedMachineId: { path: string; id: string } | undefined;

/**
 * Compute a deterministic machine hash from hostname + homedir.
 *
 * Returns the first MACHINE_HASH_LENGTH hex chars of the SHA-256 digest.
 */
function computeMachineHash(): string {
  const raw = `${os.hostname()}${os.homedir()}`;
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  return hash.slice(0, MACHINE_HASH_LENGTH);
}

/**
 * Invoke `gh api user --jq .login` and return the raw stdout. Bounded by
 * GH_USER_TIMEOUT_MS so a slow/hung `gh` can't stall the synced-write path.
 *
 * Seam: the optional `run` parameter lets tests drive both the present and
 * absent/error branches deterministically without invoking the real `gh`
 * binary (which is otherwise flaky under full-suite contention). Production
 * call sites pass nothing and get the real `execFileSync`.
 */
export type GhRunner = () => string;

const defaultGhRunner: GhRunner = () =>
  execFileSync('gh', ['api', 'user', '--jq', '.login'], {
    encoding: 'utf-8',
    timeout: GH_USER_TIMEOUT_MS,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

/**
 * Resolve the current GitHub username via the `gh` CLI.
 *
 * Returns FALLBACK_GITHUB_USER if `gh` is not installed, not authenticated,
 * times out, or returns an empty login. This value is only a cosmetic prefix
 * on the machine id — the id's stability comes from the persisted file and the
 * deterministic hash, so a fallback here never corrupts an existing identity.
 */
export function resolveGitHubUser(run: GhRunner = defaultGhRunner): string {
  try {
    const login = run().trim();
    return login.length > 0 ? login : FALLBACK_GITHUB_USER;
  } catch {
    return FALLBACK_GITHUB_USER;
  }
}

/**
 * Get or generate the machine ID for this host.
 *
 * The first call for a resolved path reads or writes that path's `machine_id`.
 * A later call for the same path returns the id already read. The path is
 * resolved on every call, which reads the home pin when `MYCO_HOME` is unset.
 *
 * @returns the machine ID string
 */
export function getMachineId(home?: string): string {
  const cachePath = resolveMachineIdPath(home);
  // The path above is resolved on every call. A hit returns the id without reading machine_id.
  if (cachedMachineId?.path === cachePath) return cachedMachineId.id;

  try {
    const persisted = fs.readFileSync(cachePath, 'utf-8').trim();
    if (persisted.length > 0) {
      cachedMachineId = { path: cachePath, id: persisted };
      return persisted;
    }
  } catch {
    // No persisted id — fall through to generate.
  }

  const githubUser = resolveGitHubUser();
  const machineHash = computeMachineHash();
  const machineId = `${githubUser}_${machineHash}`;

  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, machineId, 'utf-8');

  cachedMachineId = { path: cachePath, id: machineId };
  return machineId;
}
