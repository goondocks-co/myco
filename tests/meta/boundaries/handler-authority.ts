import path from 'node:path';
import ts from 'typescript-v6';
import { closureOf, codeOf, moduleKey, packageAliases, pathToEntry, runtimeImportNames, REPO_ROOT } from '../../helpers/import-closure.js';

const ROOT = path.resolve(REPO_ROOT, 'packages/myco-server/src');

const restricted = new Map([
  ['auth/authorization.ts', ['authorizedMemberStore']],
  ['pipeline.ts', ['createServer']],
  ['routes.ts', ['ROUTES', 'matchRoute']],
  ['mcp/server.ts', ['callTool', 'createProtocolServer']],
  ['mcp/registry.ts', ['TOOL_REGISTRY', 'entryFor']],
  ['mcp/run-surface.ts', ['RUN_TOOL_REGISTRY']],
]);

export function authorityPaths(entries: string[], overrides: Record<string, string> = {}) {
  const failures = new Map<string, string>();
  const graph = closureOf(entries.map(name => path.resolve(ROOT, name)), {
    aliases: packageAliases(path.dirname(ROOT)),
    source(file, source) {
      const text = overrides[path.relative(ROOT, file)] ?? source;
      if (/^(?:export )?(?:let|var) /m.test(text)) {
        const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
        for (const statement of tree.statements) {
          if (!ts.isVariableStatement(statement) || statement.declarationList.flags & ts.NodeFlags.Const) continue;
          for (const variable of statement.declarationList.declarations) {
            if (variable.type && /\b(?:RelationalStore|ServerEnv|BlobStore|D1Database|R2Bucket)\b/.test(variable.type.getText(tree)))
              failures.set(moduleKey(file), 'shared binding');
          }
        }
      }
      if (/\b(globalThis|Bun|process|Deno|require|eval)\b/.test(text)) {
        const tree = ts.createSourceFile(file, codeOf(text, file), ts.ScriptTarget.Latest, true);
        function visit(node: ts.Node) {
          if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
            && (['globalThis', 'Bun', 'process', 'Deno', 'eval'].includes(node.text)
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
        if (from === 'pipeline.ts' && (name === 'matchRoute' || name === 'authorizedMemberStore')) continue;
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
