import { deploymentUrl } from '../member/registry.js';
import { resolveHomeDir, resolveMycoHome } from '../paths/home.js';
import { stopService } from '../server/service.js';
import { listWorkerUnits } from '../runner/service.js';
import { workerLockPath } from '../runner/instance.js';
import { parseFlags } from './flags.js';
import { run as runRunnerCli } from './runner.js';
import { type RunnerCliDeps } from './runner-deps.js';
import { removeWorkerService, type WorkerServiceDeps } from './worker-service.js';

export const WORKER_HELP = `myco worker uninstall --server <url> removes an installed legacy worker service.
Use myco runner register <host> and myco runner install to run Myco’s work.
`;

export async function run(args: string[], deps: WorkerServiceDeps & RunnerCliDeps = {}): Promise<boolean> {
  const out = deps.stdout ?? console.log;
  const err = deps.stderr ?? console.error;
  const verb = args[0];
  if (verb === '--help' || verb === '-h') { out(WORKER_HELP); return true; }
  if (verb !== 'uninstall' && verb !== '--server') return runRunnerCli(args, deps);

  const named = parseFlags(args).flags.get('server');
  if (named === undefined || named === 'true') {
    if (verb !== 'uninstall') return runRunnerCli(args, deps);
    err('myco worker uninstall: name the legacy service with --server <url>.');
    return false;
  }
  const url = deploymentUrl(named);
  const mycoHome = deps.mycoHome ?? resolveMycoHome();
  const platform = deps.platform ?? process.platform;
  const units = listWorkerUnits(deps.home ?? resolveHomeDir(), platform).filter(unit => unit.mycoHome === mycoHome);
  const exact = units.find(unit => unit.serverUrl !== null && deploymentUrl(unit.serverUrl) === url);
  if (verb === '--server') {
    if (exact === undefined) return runRunnerCli(['run', ...args], deps);
    out(`This legacy worker is retired. Remove it with myco worker uninstall --server ${url} and register a runner with myco runner register ${url}.`);
    // A loaded launchd job can restart on network state even after a clean exit.
    if (platform === 'darwin' && process.env.XPC_SERVICE_NAME === exact.spec.unit.label) {
      stopService(exact.spec, { platform, runner: deps.runner });
    }
    return true;
  }

  const matches = units.filter(unit => unit.serverUrl !== null && workerLockPath('', unit.serverUrl) === workerLockPath('', url));
  if (exact === undefined && matches.length > 1) {
    err('myco worker uninstall: multiple legacy services share this origin. Name the exact address printed by myco doctor.');
    return false;
  }
  const installed = exact ?? matches[0];
  if (installed?.serverUrl == null) {
    out(`No legacy worker service is installed for ${url}.`);
    return true;
  }
  const removed = removeWorkerService(installed.serverUrl, { ...deps, mycoHome });
  if ('unsupported' in removed) { err(removed.unsupported); return false; }
  out(`${installed.serverUrl}: ${removed.removed ? 'legacy worker service stopped and removed' : 'no legacy worker service was installed'}.`);
  return true;
}
