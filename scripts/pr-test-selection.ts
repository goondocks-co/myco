import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const PARITY_TEST: string = 'tests/parity/parity.test.ts';
/** The server's source gates: `check:pr` runs this file on every change, so it may read source text outside `tests/meta`. */
export const SERVER_GATES_TEST: string = 'tests/myco-server/gates.test.ts';
const PARITY_SCENARIO = /^tests\/parity\/scenarios\/[^/]+\.ts$/;

export const isTestFile = (file: string): boolean => /^tests\/.*\.test\.[cm]?[jt]sx?$/.test(file);
const MODULE_FILE = /\.[cm]?[jt]sx?$/;
const INDEX_FILE = /(?:^|\/)index\.[cm]?[jt]sx?$/;
const require = createRequire(import.meta.url);
let compiler: typeof import('typescript-v6') | undefined;

/** Whether a changed path is reachable through the parity entry or its dynamically loaded scenarios. */
function reachesParity(dependencies: Map<string, Set<string>>, changed: Set<string>) {
  const pending = [PARITY_TEST, ...[...dependencies.keys()].filter((file) => PARITY_SCENARIO.test(file))];
  const visited = new Set();
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    if (changed.has(file)) return true;
    visited.add(file);
    pending.push(...(dependencies.get(file) ?? []));
  }
  return false;
}

/** Bounded imports for ordinary tests, transitive imports and populated upgrades for parity. */
export function affectedTests({ root, files, changed }: { root: string; files: string[]; changed: string[] }): Array<{ file: string; tier: number }> {
  const ts = compiler ??= require('typescript-v6') as typeof import('typescript-v6');
  const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
  const changedSet = new Set(changed);
  const config = ts.readConfigFile(path.join(root, 'tsconfig.json'), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const converted = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root);
  if (converted.errors.length) throw new Error(converted.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'));
  const options = { ...converted.options, baseUrl: converted.options.baseUrl ?? root, paths: {
    ...converted.options.paths,
    '@goondocks/myco-shared/*': ['packages/myco-shared/src/*'],
    '@goondocks/myco-server/*': ['packages/myco-server/src/operator/*'],
  } };
  const host = { ...ts.sys, fileExists: (file: string) => ts.sys.fileExists(file) || changedSet.has(relative(file)) };
  const cache = ts.createModuleResolutionCache(root, (file) => file, options);
  const dependencies = new Map<string, Set<string>>();
  const exports = new Map<string, Set<string>>();
  for (const file of files.filter((file) => MODULE_FILE.test(file) && fs.existsSync(path.join(root, file)))) {
    const absolute = path.join(root, file);
    const text = fs.readFileSync(absolute, 'utf8');
    const resolve = (specifier: string) => {
      const resolved = ts.resolveModuleName(specifier, absolute, options, host, cache).resolvedModule;
      return resolved && relative(resolved.resolvedFileName);
    };
    dependencies.set(file, new Set(ts.preProcessFile(text, true, true).importedFiles.map((imported) => resolve(imported.fileName)).filter(value => value !== undefined)));
    if (INDEX_FILE.test(file) && !file.startsWith('tests/')) {
      const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
      exports.set(file, new Set(tree.statements.flatMap((node) => ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
        ? [resolve(node.moduleSpecifier.text)] : []).filter(value => value !== undefined)));
    }
  }
  const source = new Set(changed.filter((file) => !file.startsWith('tests/') && MODULE_FILE.test(file)));
  const intersects = (imports: Set<string>, targets: Set<string>) => [...imports].some((file) => targets.has(file));
  const throughIndex = new Set([...exports].filter(([, imports]) => intersects(imports, source)).map(([file]) => file));
  const direct = new Set([...source, ...changed.filter((file) => file.startsWith('tests/') && !isTestFile(file))]);
  // A test that imports a changed JSON file (a duration table, a recorded workload) runs with the changed tests.
  const data = new Set(changed.filter((file) => file.endsWith('.json')));
  const affected = new Set([...direct, ...throughIndex]);
  // Populated upgrades consume schema steps through the migrator, beyond static import depth.
  const schemaChanged = changed.some((file) => /^packages\/myco-server\/(?:src\/db\/|migrations\/)/.test(file));
  const parityAffected = schemaChanged || reachesParity(dependencies, changedSet);
  const helpers = new Set([...dependencies].filter(([file, imports]) => file.startsWith('tests/') && !isTestFile(file) && intersects(imports, affected)).map(([file]) => file));
  return [...dependencies].flatMap(([file, imports]) => {
    if (!isTestFile(file)) return [];
    const tier = changedSet.has(file) || intersects(imports, data) ? 0 : intersects(imports, direct) || (parityAffected && file === PARITY_TEST) ? 1
      : intersects(imports, throughIndex) || intersects(imports, helpers) ? 2 : null;
    return tier === null ? [] : [{ file, tier }];
  });
}
