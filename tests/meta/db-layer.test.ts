import { write } from '@myco-server-worker/db/index.js';
import { expect, it } from 'bun:test';
import ts from 'typescript-v6';
import { boundaryInventory, boundarySites, boundaryViolations, changeCountInventory, changeCountSites, changeCountViolations, configurationLiteral, gatedSites, OPERATOR, SERVER, staleStoreAllowances } from '../myco-server/helpers/db-boundary.js';

const source = (text: string) => ts.createSourceFile('core/example.ts', text, ts.ScriptTarget.Latest, true);
const inventory = (text: string) => new Map([['core/example.ts', boundarySites(source(text))]]);

function typedSource(text: string) {
  const file = source(text);
  const host = ts.createCompilerHost({ noLib: true });
  host.getSourceFile = name => name === file.fileName ? file : undefined;
  const program = ts.createProgram([file.fileName], { noLib: true }, host);
  return { file, checker: program.getTypeChecker() };
}

it.each([['server', SERVER], ['operator', OPERATOR]])('keeps SQL producers and store execution in the %s inside db, naming every site outside it', (_, project) => {
  expect(boundaryViolations(boundaryInventory(project))).toEqual([]);
});

it('names only allowances that still reach the store', () => {
  expect(staleStoreAllowances()).toEqual([]);
});

it('counts every way to load a SQLite driver and every snapshot copy, but not an import of its types', () => {
  for (const load of [`import { Database } from 'bun:sqlite'`, `export { Database } from 'bun:sqlite'`, `export * from 'node:sqlite'`, `import sqlite = require('bun:sqlite')`,
    `const { Database } = await import('bun:sqlite')`, `const { Database } = require('bun:sqlite')`, `process.getBuiltinModule('node:sqlite')`]) {
    expect(boundarySites(source(load)).map(site => site.kind), load).toEqual(['sqlite']);
  }
  for (const copy of ['VACUUM INTO ?', 'VACUUM main INTO ?', 'VACUUM "main" INTO ?', 'VACUUM [main] INTO ?']) {
    expect(boundarySites(source(`const a = ${JSON.stringify(copy)};`)).map(site => site.kind), copy).toEqual(['sql']);
  }
  expect(boundarySites(source(`import type { Database } from 'bun:sqlite'; export type { Statement } from 'bun:sqlite'; type D = import('bun:sqlite').Database;`))).toEqual([]);
});

it('counts a native connection method through a narrowed handle, but not a statement or an unrelated method of that name', () => {
  const { file, checker } = typedSource(`
    declare module 'bun:sqlite' {
      class Statement { run(): void; all(): unknown[] }
      class Database { exec(sql: string): void; run(sql: string): void; query(sql: string): Statement; }
    }
    type Only<T, K extends keyof T> = { [P in K]: T[P] };
    type Connection = import('bun:sqlite').Database;
    declare const full: Connection, execOnly: Only<Connection, 'exec'>, runOnly: Only<Connection, 'run'>, queryOnly: Only<Connection, 'query'>;
    full.query(text).all(); queryOnly.query(text); execOnly.exec(text);
    runOnly.run(text); full['run'](text);
    declare const held: import('bun:sqlite').Statement, router: { query(name: string): string; run(name: string): void };
    held.run(); router.query(text); router.run(text);
  `);
  expect(boundarySites(file, checker).map(site => site.kind)).toEqual(['query', 'query', 'exec', 'exec', 'exec']);
});

it('excuses only the configuration literal in the template file', () => {
  const file = source('export const WRANGLER_TEMPLATE = `FROM a WHERE b`; export const other = `FROM a WHERE b`; db.exec(text);');
  expect(boundarySites(file, undefined, configurationLiteral('wrangler-template.ts', file)).map(site => site.kind)).toEqual(['sql', 'exec']);
  expect(configurationLiteral('cloudflare.ts', file)).toBeUndefined();
});

it('counts direct store calls inside db but not SQL text, and leaves allowed and frozen files alone', () => {
  const sites = boundarySites(source('db.prepare(sql); db.batch([]); const text = `SELECT id FROM runs WHERE id = ?`; prepareBound(db, bound);'));
  expect(gatedSites('db/runs/example.ts', sites).map(site => site.kind)).toEqual(['prepare', 'batch']);
  expect(gatedSites('db/kernel/commit.ts', sites)).toEqual([]);
  expect(gatedSites('db/schema-v117.ts', sites)).toEqual([]);
  expect(boundaryViolations(new Map([['db/runs/example.ts', gatedSites('db/runs/example.ts', sites)]]))).toEqual([
    'db/runs/example.ts: direct store calls at line 1 (prepare), line 1 (batch); use a kernel definition and commit',
  ]);
});

it('counts a call compiling a Bound outside db under a known name or by its signature', () => {
  expect(boundarySites(source('prepareClaimCompanion(db, bound);')).map(site => site.kind)).toEqual(['compile']);
  const text = `
    interface Bound { name: string }
    interface PreparedStatement { run(): void }
    declare function renamed(db: unknown, bound: Bound): PreparedStatement;
    declare function unrelated(db: unknown, name: string): PreparedStatement;
    declare function nullable(db: unknown, bound: Bound | string): PreparedStatement | string;
    declare function spread(...args: [unknown, Bound]): PreparedStatement;
    declare const kernel: { renamed(db: unknown, bound: Bound): PreparedStatement };
    declare const held: Bound;
    renamed(null, held);
    unrelated(null, 'x');
    nullable(null, held);
    spread(null, held);
    kernel.renamed(null, held);
  `;
  const { file, checker } = typedSource(text);
  expect(boundarySites(file, checker).map(site => site.line)).toEqual([10, 12, 13, 14]);
});

it('counts a call opening a Bound into its text and values, whatever it is named', () => {
  const { file, checker } = typedSource(`
    interface Bound { name: string }
    declare function renamed(bound: Bound): { sql: string; values: readonly unknown[] };
    declare function described(bound: Bound): { name: string };
    declare function composed(text: string): { sql: string; values: readonly unknown[] };
    declare const held: Bound;
    renamed(held);
    described(held);
    composed('x');
  `);
  expect(boundarySites(file, checker)).toEqual([{ kind: 'compile', line: 7 }]);
});

it('keeps change-count reads to the store adapters', () => {
  expect(changeCountViolations(changeCountInventory(SERVER))).toEqual([]);
});

it('catches the ordinary spellings of a change-count read, and leaves unrelated changes and written results alone', () => {
  const sites = changeCountSites(source(`
    // result.meta.changes
    if (result.meta.changes === 1) done();
    const n = other?.meta?.changes;
    const m = result.meta['changes'];
    const { changes } = result.meta;
    const { meta: { changes: renamed } } = result;
    const { changes: elsewhere } = diff;
    git.changes.push(pending);
    return { results: [], meta: { changes: 0 } };
  `));
  expect(sites.map(site => site.line)).toEqual([3, 4, 5, 6, 7]);
  const reads = new Map([['core/example.ts', sites]]);
  expect(changeCountViolations(reads)).toEqual([
    'core/example.ts: .meta.changes reads at line 3 (changes), line 4 (changes), line 5 (changes), line 6 (changes), line 7 (changes); decide the outcome from a RETURNING row or an in-batch assertion',
  ]);
  expect(changeCountViolations(new Map([['core/example.ts', []]]))).toEqual([]);
});

it('catches a change-count read through an alias of the metadata by its type', () => {
  const text = `
    interface Run { results: unknown[]; meta: { changes: number } }
    declare const run: Run;
    const stats = run.meta;
    stats.changes;
    declare const diff: { changes: number };
    diff.changes;
  `;
  const { file, checker } = typedSource(text);
  expect(changeCountSites(file, checker).map(site => site.line)).toEqual([5]);
});

it('fails every raw site outside db, naming each, and passes a file with none', () => {
  const call = 'db.prepare(sql);';
  expect(boundaryViolations(inventory(call))).toEqual([
    'core/example.ts: boundary sites at line 1 (prepare); move SQL and store execution into db/',
  ]);
  expect(boundaryViolations(inventory(call + call))).toEqual([
    'core/example.ts: boundary sites at line 1 (prepare), line 1 (prepare); move SQL and store execution into db/',
  ]);
  expect(boundaryViolations(inventory(''))).toEqual([]);
  expect(boundaryViolations(inventory('export const fragment = `SELECT id FROM sessions WHERE project_id = ?`;'))).toEqual([
    'core/example.ts: boundary sites at line 1 (sql); move SQL and store execution into db/',
  ]);
});

it('counts store batches, exec and template producers while ignoring comments and RegExp exec', () => {
  const sites = boundarySites(source(`
    // db.prepare(sql); db.batch([]);
    /* export const fragment = 'SELECT id FROM sessions'; */
    db.batch([]); env.db.exec(sql); db['prepare'](sql);
    export const fragment = \`FROM sessions WHERE id = \${id}\`;
    /words/.exec(text); pattern.exec(text);
  `));
  expect(sites.map(site => site.kind)).toEqual(['batch', 'exec', 'prepare', 'sql']);
});

it('reads a statement or a composed fragment as SQL, and a keyword in prose or copy as words', () => {
  const sql = ["UPDATE t AS a SET x = 1", "UPDATE OR IGNORE t AS a SET x = 1", "/* note */ -- more\nDELETE FROM t", "PRAGMA foreign_keys", "CREATE INDEX i ON t(x)", "WHERE a = ?1 AND b = ?2"];
  const words = ["DELETE", "delete", "update names columns it may not set", "Run now or later?", "Create a project?"];
  for (const text of sql) expect(boundarySites(source(`const a = ${JSON.stringify(text)};`)).map(site => site.kind), text).toEqual(['sql']);
  for (const text of words) expect(boundarySites(source(`const a = ${JSON.stringify(text)};`)), text).toEqual([]);
});

it('reads a concatenation as the text it fixes, counting it once and its other operands by themselves', () => {
  const kinds = (text: string) => boundarySites(source(text)).map(site => site.kind);
  expect(kinds(`query({ ...options, sql: "SELECT " + column + " FROM blobs" });`)).toEqual(['sql']);
  expect(kinds(`const a = ("SEL" + "ECT id") + (\` FROM \${table}\`);`)).toEqual(['sql']);
  expect(kinds(`const a = "DELETE FROM " + pick("SELECT id FROM runs") + db.exec(text);`)).toEqual(['sql', 'sql', 'exec']);
  expect(kinds(`const a = "Chosen " + count + " files"; const b = first + second;`)).toEqual([]);
});

it('recognizes store aliases by their type and permits unrelated batch, exec and prepare methods', () => {
  const text = `
    interface Store { prepare(sql: string): unknown; batch(items: unknown[]): void; }
    declare const connection: Store;
    const alias = connection;
    alias.batch([]);
    declare const pattern: { exec(text: string): unknown };
    pattern.exec('ordinary text');
    declare const unrelated: { batch(): void };
    unrelated.batch();
    declare const options: { prepare(record: string): string };
    options.prepare('a record');
    interface PreparedStatement { run(): void }
    declare const narrowed: { prepare(sql: string): PreparedStatement };
    narrowed.prepare(text);
  `;
  const { file, checker } = typedSource(text);
  expect(boundarySites(file, checker).map(site => site.kind)).toEqual(['batch', 'prepare']);
});

it('refuses SQL supplied by a bind-time composition callback', () => {
  expect(()=>Reflect.apply(write,undefined,[{name:'boundary.dynamicSql',sql:(condition:string)=>({sql:condition,values:[]})}]))
    .toThrow('statement SQL must be fixed at definition');
  if(false) {
    // @ts-expect-error Statement text is fixed in the definition, never supplied at bind.
    write({name:'boundary.typedDynamicSql',sql:(condition:string)=>({sql:condition,values:[]})});
  }
});
