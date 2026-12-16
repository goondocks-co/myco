import path from 'node:path';
import ts from 'typescript-v6';
import { closureOf, codeOf, moduleKey, packageAliases, pathToEntry, runtimeImportNames, REPO_ROOT } from '../../helpers/import-closure.js';

const ROOT = path.resolve(REPO_ROOT, 'packages/myco-server/src');

const restricted = new Map([
  ['auth/authorization.ts', ['admittedStore']],
  ['pipeline.ts', ['createServer']],
  ['routes.ts', ['ROUTES', 'matchRoute']],
  ['mcp/server.ts', ['callTool', 'createProtocolServer']],
  ['mcp/registry.ts', ['TOOL_REGISTRY', 'entryFor']],
  ['mcp/run-surface.ts', ['RUN_TOOL_REGISTRY']],
]);

const mutable = new Set(['telemetry.ts:telemetrySuppressed', 'db/runs/attributed-writes.ts:knowledgeSlot']);
const storeType = /\b(?:RelationalStore|ServerEnv|BlobStore|D1Database|R2Bucket)\b/;
const ambient = new Set(['globalThis', 'Bun', 'process', 'Deno', 'eval', 'Function', 'self', 'global']);

// A weak key or function argument requires an injected store. Neither yields one.
function holdsStore(node: ts.Node): boolean {
  if (ts.isParameter(node)) return false;
  if (ts.isIdentifier(node)) return storeType.test(node.text);
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === 'WeakMap')
    return !!node.typeArguments?.[1] && holdsStore(node.typeArguments[1]);
  if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'WeakMap')
    return !!node.typeArguments?.[1] && holdsStore(node.typeArguments[1]);
  if (ts.isFunctionLike(node)) return !!node.type && holdsStore(node.type)
    && !node.parameters.some(parameter => parameter.type && holdsStore(parameter.type));
  return ts.forEachChild(node, child => holdsStore(child) || undefined) ?? false;
}

function sharedBinding(file: string, text: string): string | undefined {
  if (!/\b(?:let|var)\b/.test(text) && !storeType.test(text)) return;
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const variable of statement.declarationList.declarations) {
      const name = variable.name.getText(tree);
      if (!(statement.declarationList.flags & ts.NodeFlags.Const) && !mutable.has(`${path.relative(ROOT, file)}:${name}`))
        return `mutable binding ${name}`;
      if (storeType.test(variable.getText(tree)) && holdsStore(variable)) return `shared binding ${name}`;
    }
  }
}

export function authorityPaths(entries: string[], overrides: Record<string, string> = {}) {
  const failures = new Map<string, string>();
  const graph = closureOf(entries.map(name => path.resolve(ROOT, name)), {
    aliases: packageAliases(path.dirname(ROOT)),
    source(file, source) {
      const text = overrides[path.relative(ROOT, file)] ?? source;
      const binding = sharedBinding(file, text);
      if (binding) failures.set(moduleKey(file), binding);
      if (/\b(globalThis|Bun|process|Deno|require|eval|Function|self|global)\b/.test(text)) {
        const tree = ts.createSourceFile(file, codeOf(text, file), ts.ScriptTarget.Latest, true);
        function visit(node: ts.Node) {
          if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
            const access = node.parent;
            if (ts.isPropertyAccessExpression(access) && access.name.text === 'require'
              || ts.isElementAccessExpression(access) && (!ts.isStringLiteral(access.argumentExpression) || access.argumentExpression.text === 'require'))
              failures.set(moduleKey(file), 'import.meta.require');
          }
          if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
            && (ambient.has(node.text)
              || node.text === 'require' && !ts.isCallExpression(node.parent))) failures.set(moduleKey(file), node.text);
          ts.forEachChild(node, visit);
        }
        visit(tree);
      }
      return text;
    },
    inspect(file, source, specifier, resolved) {
      const fail = () => failures.set(moduleKey(file), specifier);
      if (resolved.kind !== 'module') {
        if (resolved.kind === 'builtin' || !['@modelcontextprotocol/server', 'zod/mini', 'semver', '@stablelib/sha256'].includes(specifier)) fail();
        return;
      }
      const target = path.relative(ROOT, resolved.file);
      if (/^(?:entry\/|operator\/|platform\/|index\.ts$)/.test(target)) fail();
      const sensitive = restricted.get(target);
      if (!sensitive) return;
      const from = path.relative(ROOT, file);
      const names = runtimeImportNames(source, file).get(moduleKey(resolved.file));
      for (const name of names ?? ['*']) {
        if (name !== '*' && !sensitive.includes(name)) continue;
        if (from === 'pipeline.ts' && name === 'matchRoute') continue;
        if (['pipeline.ts', 'auth/operation-handler.ts', 'auth/mcp-authorization.ts'].includes(from) && name === 'admittedStore') continue;
        if (from === 'mcp/server.ts' && (name === 'entryFor' || name === 'RUN_TOOL_REGISTRY')) continue;
        if (from === 'mcp/http.ts' && name === 'createProtocolServer') continue;
        fail();
      }
    },
  });
  for (const key of graph.unknowable.keys()) failures.set(key, 'computed module');
  return [...failures].map(([key, reason]) => [...pathToEntry(graph, key), reason].join(' -> '));
}

/** Follow a re-export through a second helper, substituting only the leaf's runtime imports. */
export function throughBarrel(body: string) {
  return authorityPaths(['routes.ts'], {
    'routes.ts': "export * from './api/access.js'",
    'api/access.ts': "export * from './sessions.js'",
    'api/sessions.ts': body,
  });
}
