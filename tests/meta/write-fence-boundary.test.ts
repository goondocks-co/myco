/**
 * Architecture gate: the Deployment's database reaches product code only through the fenced store. The Worker's
 * binding is read where it is wrapped and nowhere else; the native handle is opened, migrated and wrapped by the
 * self-hosted platform modules named here, and becomes a relational store only where it is fenced or checked before
 * serving. A new reader of either raw handle fails this gate by name.
 */
import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';
import { filesUnder } from '../helpers/import-closure.ts';

const SRC = join(import.meta.dir, '../../packages/myco-server/src');
const named = (node: ts.Node | undefined, text: string) => node !== undefined && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === text;

/** Every way a source reaches a raw handle: the binding read as a value, the native driver imported, or the native store built. */
function rawHandleUses(text: string): string[] {
  const uses = new Set<string>();
  const visit = (node: ts.Node): void => {
    if ((ts.isPropertyAccessExpression(node) && named(node.name, 'MYCO_DB')) || (ts.isElementAccessExpression(node) && named(node.argumentExpression, 'MYCO_DB'))
      || (ts.isBindingElement(node) && (named(node.propertyName, 'MYCO_DB') || named(node.name, 'MYCO_DB')))) uses.add('MYCO_DB');
    if ((ts.isImportDeclaration(node) && named(node.moduleSpecifier, 'bun:sqlite'))
      || (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && named(node.arguments[0], 'bun:sqlite'))) uses.add('bun:sqlite');
    if (ts.isCallExpression(node) && named(node.expression, 'sqliteRelationalStore')) uses.add('sqliteRelationalStore');
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true));
  return [...uses];
}

it('finds a raw handle however it is reached, and not where it is only named', () => {
  const sources = ['env.MYCO_DB', "env['MYCO_DB']", 'const { MYCO_DB: db } = env;', "import { Database } from 'bun:sqlite';", "await import('bun:sqlite');",
    'sqliteRelationalStore(sqlite);', "interface Bindings { MYCO_DB: unknown } const names = ['MYCO_DB'];"];
  expect(sources.map(rawHandleUses)).toEqual([['MYCO_DB'], ['MYCO_DB'], ['MYCO_DB'], ['bun:sqlite'], ['bun:sqlite'], ['sqliteRelationalStore'], []]);
});

it('reads a raw handle only where it is wrapped, migrated or checked before serving', () => {
  const found = filesUnder(SRC).filter(file => !/\.test\.tsx?$/.test(file))
    .flatMap(file => rawHandleUses(readFileSync(file, 'utf8')).map(use => `${relative(SRC, file)}: ${use}`));
  expect(found.sort()).toEqual([
    // The Worker's binding becomes the fenced store here, for every request, wake, clock and recovery producer.
    'platform/cloudflare/deployment-store.ts: MYCO_DB',
    // The self-hosted wrap site, and the stamp check that reads before anything serves.
    'platform/bun/env.ts: bun:sqlite', 'platform/bun/env.ts: sqliteRelationalStore', 'platform/bun/database.ts: bun:sqlite', 'platform/bun/database.ts: sqliteRelationalStore',
    // Files no Deployment serves, opened to read a recovery snapshot.
    'platform/bun/snapshot.ts: bun:sqlite', 'platform/bun/snapshot.ts: sqliteRelationalStore',
    // The process entry that opens the handle, the migrator and bootstrap, and the vector index and store checks, which are their own ports.
    'entry/bun.ts: bun:sqlite', 'platform/bun/server-main.ts: bun:sqlite', 'platform/bun/sqlite-library.ts: bun:sqlite', 'platform/bun/sqlite.ts: bun:sqlite',
    'platform/bun/store-maintenance.ts: bun:sqlite', 'platform/bun/vectors.ts: bun:sqlite',
  ].sort());
});
