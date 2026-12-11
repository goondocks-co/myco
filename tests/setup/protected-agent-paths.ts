import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const manifests = fileURLToPath(new URL('../../packages/myco/src/symbionts/manifests/', import.meta.url));

/** Home paths declared by each manifest, including registration and credentials. */
function homePaths(value: unknown): string[] {
  if (typeof value === 'string') return value.startsWith('~/') ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(homePaths);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(homePaths);
  return [];
}

/** Shared containers are protected at the declared application subtree; a declaration of the bare container names none. */
function agentRoot(homePath: string): string | null {
  const parts = homePath.slice(2).split('/'), depth = ({ '.local': 3, '.config': 2, '.codeium': 2 } as Record<string, number>)[parts[0]!];
  if (depth !== undefined) return parts.length < depth ? null : parts.slice(0, depth).join('/');
  if (parts[0] === 'Library') return path.posix.dirname(homePath.slice(2));
  return parts[0]!;
}

export function protectedAgentPaths(home: string): string[] {
  const roots = fs.readdirSync(manifests).filter((name) => name.endsWith('.yaml'))
    .flatMap((name) => homePaths(parse(fs.readFileSync(path.join(manifests, name), 'utf8'))))
    .map(agentRoot).filter((root) => root !== null);
  return [...new Set([...roots, '.agents'])].map((root) => path.join(home, root));
}
