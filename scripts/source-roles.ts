// @ts-nocheck
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript-v6';
import { filesUnder, moduleKey, packageAliases, REPO_ROOT, resolveSpecifier, runtimeEdges, withoutShebang } from '../tests/helpers/import-closure.ts';

const packages = ['myco-server', 'myco-server/ui', 'myco', 'myco-shared'];
const server = 'packages/myco-server/src/';
const dashboard = 'packages/myco-server/ui/src/';

function imports(file: string, aliases: ReturnType<typeof packageAliases>) {
  const source = withoutShebang(file, fs.readFileSync(file, 'utf8'));
  const values = new Set(runtimeEdges(source, file).specifiers);
  const all = new Set(values);
  let environment = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
      && ts.isStringLiteralLike(node.moduleSpecifier)) all.add(node.moduleSpecifier.text);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteralLike(node.argument.literal)) all.add(node.argument.literal.text);
    if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) all.add(node.expression.text);
    if (ts.isIdentifier(node) && node.text === 'ServerEnv') environment = true;
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  const edges = new Map<string, boolean>();
  for (const spec of all) {
    // Native entries embed libraries for their own build target. Generated carriers exist only after preparation.
    if (spec.startsWith('../../vendor-src/') && /\.(dylib|so|dll)$/.test(spec)) continue;
    if (/^\.\.\/(server-ui-assets|worker-bundle)\.generated\.js$/.test(spec)
      && !fs.existsSync(path.resolve(path.dirname(file), spec.replace(/js$/, 'ts')))) continue;
    const target = resolveSpecifier(file, spec, aliases);
    if (target.kind !== 'module') continue;
    const key = moduleKey(target.file);
    edges.set(key, values.has(spec) || !!edges.get(key));
  }
  return { edges, environment };
}

interface Role {
  files: string[];
  imports: string[];
  types?: string[];
  deferred?: string[];
}

interface Table {
  roles: Record<string, Role>;
  rings?: string[][];
}

function placement(file: string, table: Table) {
  const matches = Object.entries(table.roles).flatMap(([name, role]: any) => role.files
    .filter((pattern: any) => pattern === file || (pattern.endsWith('**') && file.startsWith(pattern.slice(0, -2))))
    .map((pattern: any) => ({ name, role, rank: pattern.endsWith('**') ? pattern.length : Infinity })))
    .sort((a: any, b: any) => b.rank - a.rank);
  const [best, second] = matches;
  if (!best) throw new Error(`${file}: no source role`);
  if (best.rank === second?.rank) throw new Error(`${file}: equally specific roles ${best.name} and ${second.name}`);
  return best;
}

/** A runtime ring is a maximal mutually reachable set, including a self-import. */
function rings(graph: Map<string, string[]>) {
  const visited = new Set<string>();
  const order: string[] = [];
  const reverse = new Map<string, string[]>();
  function finish(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const target of graph.get(file)!) {
      if (!reverse.has(target)) reverse.set(target, []);
      reverse.get(target)!.push(file);
      finish(target);
    }
    order.push(file);
  }
  for (const file of graph.keys()) finish(file);
  function collect(file: string, group: string[]) {
    if (!visited.delete(file)) return;
    group.push(file);
    for (const parent of reverse.get(file) ?? []) collect(parent, group);
  }
  const groups: string[][] = [];
  for (const file of order.reverse()) {
    const group: string[] = [];
    collect(file, group);
    if (group.length > 1 || (group.length && graph.get(file)!.includes(file))) groups.push(group.sort());
  }
  return groups;
}

export function roleViolations() {
  const tables = new Map(packages.map((pkg: any) => [`packages/${pkg}/src/`,
    JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages', pkg, 'roles.json'), 'utf8')) as Table]));
  const placed = new Map([...tables].flatMap(([prefix, table]: any) => {
    const root = path.join(REPO_ROOT, prefix);
    const aliases = packageAliases(path.dirname(root));
    return filesUnder(root, /\.[cm]?[jt]sx?$/).map((file: any) => {
      const key = moduleKey(file);
      return [key, { ...placement(key.slice(prefix.length), table), ...imports(file, aliases) }] as const;
    });
  }));
  const exceptions: { file: string; rule: string; reason: string }[] =
    JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/role-exceptions.json'), 'utf8'));
  const errors: string[] = [];
  const findings = new Map<string, string[]>();
  const runtime = new Map<string, string[]>();
  for (const [file, { name, role, edges, environment }] of placed) {
    const report = (to: string, kind: string, target: string) => {
      const key = `${file}: ${name} -> ${to} (${kind})`;
      if (!findings.has(key)) findings.set(key, []);
      findings.get(key)!.push(target);
    };
    if (file.startsWith(server)) {
      runtime.set(file.slice(server.length), [...edges].filter(([to, value]: any) => value && to.startsWith(server))
        .map(([to]: any) => to.slice(server.length)));
      if (environment && (name === 'families' || file.startsWith(server + 'db/'))) {
        report('contracts and pure policy', 'ServerEnv', 'take only the required ports');
      }
    }
    for (const [target, value] of edges) {
      const to = placed.get(target)?.name;
      if (!to) {
        if (file.startsWith(dashboard) && value && !target.startsWith(dashboard)) report('outside dashboard', 'value', target);
        continue;
      }
      if (to === name || to === 'shared' || role.imports.includes(to) || role.deferred?.includes(to)) continue;
      if (!value && role.types?.includes(to)) continue;
      report(to, value ? 'value' : 'type', target);
    }
  }
  for (const { file, rule, reason } of exceptions) {
    const key = `${file}: ${rule}`;
    if (!reason?.trim()) errors.push(`Missing reason: ${key}`);
    if (!findings.delete(key)) errors.push(`Stale exception: ${key}`);
  }
  for (const [rule, targets] of findings) errors.push(`${rule} forbidden import: ${targets.join(', ')}`);
  const known = new Set(tables.get(server)!.rings!.map((group: any) => group.sort().join(', ')));
  for (const group of rings(runtime)) {
    const key = group.join(', ');
    if (group.some((file: any) => file.startsWith('db/') || placed.get(server + file)?.name === 'families')) {
      errors.push(`Database family in runtime ring: ${key}`);
    }
    if (!known.delete(key)) errors.push(`New runtime ring: ${key}`);
  }
  for (const group of known) errors.push(`Stale runtime ring: ${group}`);
  return errors;
}
