import path from 'node:path';
import { versionBinaryPath } from '../../scripts/managed-paths.mjs';

type Target = 'cloudflare' | 'local';
export const serverProgramRoot = (home: string, target: Target) => path.join(home, 'server', target);
export function serverProgramPath(home: string, target: Target, version: string) {
  const root = serverProgramRoot(home, target);
  return versionBinaryPath(root, process.platform, version, root);
}
