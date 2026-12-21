import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { z } from 'zod';
import { servingRelease, servingName } from '@goondocks/myco-shared/server-update';
import { getMachineId } from '../machine-id.js';
import { placeExecutable, readyExecutable } from '../install/place-binary.js';
import { serverProgramPath } from '../paths/server-program.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { getPluginVersion } from '../version.js';
import { assertInstalledBinary, defaultSpec, platformRunner, statusOfService, type ServiceOptions, type ServiceSpec } from './service.js';
import { peekLocalPaths } from './local.js';

const pin = z.object({ release: servingName, owner: z.string().min(1) });
const pinFile = (home: string) => path.join(peekLocalPaths(home).root, 'program.json');
const OWNER_TIMEOUT_MS = 2_000;

export function localOwner(home: string) {
  let user: string | number | undefined = process.geteuid?.();
  if (process.platform === 'win32') {
    const result = platformRunner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { timeoutMs: OWNER_TIMEOUT_MS });
    user = result.status === 0 ? result.stdout?.trim() : undefined;
  }
  if (user === undefined || user === '') throw new Error('Cannot identify the current service account.');
  return JSON.stringify([getMachineId(home), user]);
}

export function localProgram(home: string) {
  const file = pinFile(home);
  if (!fs.existsSync(file)) return null;
  const saved = pin.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  return { ...saved, program: serverProgramPath(home, 'local', saved.release) };
}

export function selectLocalProgram(home: string, release: string | null) {
  if (!release) return fs.rmSync(pinFile(home), { force: true });
  const saved = pin.parse({ release, owner: localOwner(home) });
  atomicWriteFileSync(pinFile(home), JSON.stringify(saved), { mode: 0o600, durable: true });
}

export function plannedLocalProgram(home: string) {
  const current = localProgram(home);
  const release = current?.release ?? servingRelease(getPluginVersion());
  return { release, program: serverProgramPath(home, 'local', release), installed: current !== null };
}

/** A fresh installation owns a copy. Reinstalling keeps the selected release. */
export function firstProgram(spec: ServiceSpec, service: ServiceOptions = {}, source = spec.binaryPath) {
  const platform = service.platform ?? process.platform;
  const home = spec.env.MYCO_HOME!;
  const { release, program, installed } = plannedLocalProgram(home);
  if (!installed || !fs.statSync(program, { throwIfNoEntry: false })?.isFile()) {
    if (release !== servingRelease(getPluginVersion())) throw new Error('Restore the selected server release with myco server install --target local.');
    assertInstalledBinary(source, platform);
    const run = service.runner;
    placeExecutable(source, program, { ready: file => readyExecutable(file, platform, run && ((cmd, args) => {
      const result = run(cmd, args);
      return { ...result, output: result.stdout };
    })) });
  }
  return { release, spec: defaultSpec(program, spec.home, platform, home) };
}

/** Match the manager's process to the serving lease and the operator's OS account. */
export function ownsService(spec: ServiceSpec, pid: number, service: ServiceOptions = {}) {
  const state = statusOfService(spec, { ...service, includePid: true, holderPid: pid });
  if (!state.installed || state.pid !== pid) return false;
  if (process.pid === pid) return true;
  const run = service.runner ?? platformRunner;
  const timeoutMs = OWNER_TIMEOUT_MS;
  if ((service.platform ?? process.platform) === 'win32') {
    const probe = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid).Sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value`], { timeoutMs });
    return probe.status === 0 && probe.stdout?.trim() === 'True';
  }
  const probe = run('ps', ['-p', String(pid), '-o', 'uid='], { timeoutMs });
  return probe.status === 0 && probe.stdout?.trim() === String(process.geteuid?.());
}

const REGISTRATION_REFRESH_MS = 250;

/** Resolve ownership during startup, allowing the manager to finish registering its PID. */
export async function managedLocalService(home: string, program = process.execPath, service: ServiceOptions = {}) {
  try {
    const selected = localProgram(home);
    if (!selected || selected.owner !== localOwner(home) || fs.realpathSync(selected.program) !== fs.realpathSync(program)) return false;
    const spec = defaultSpec(program, undefined, service.platform, home);
    if (ownsService(spec, process.pid, service)) return true;
    await delay(REGISTRATION_REFRESH_MS);
    return ownsService(spec, process.pid, service);
  } catch (error) {
    console.error('Unattended server updates unavailable:', String(error));
    return false;
  }
}
