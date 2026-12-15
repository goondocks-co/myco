import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeRecoverySql, type RecoverySql } from '@myco/server/recovery-sql.js';
import { runStatements as apply } from './helpers/sql-statements.js';

const partText = (written: RecoverySql) => written.parts.map((part) => fs.readFileSync(part.file, 'utf8')).join('');

it('preserves exact typed values, rowids, sequence high-water and FTS through bounded recovery SQL', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-sql-'));
  const file = path.join(root, 'source.sqlite');
  const source = new Database(file, { safeIntegers: true });
  const recovered = new Database(':memory:', { safeIntegers: true });
  const text = "Recovery 🌱 'quoted';\0tail\n".repeat(9000);
  const bytes = new Uint8Array(512 * 1024).map((_, index) => index % 256);
  try {
    source.exec(`CREATE TABLE parents(id INTEGER PRIMARY KEY);
      CREATE TABLE children(id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER REFERENCES parents(id), body TEXT, payload BLOB, untyped);
      INSERT INTO parents VALUES(9223372036854775806);
      INSERT INTO children(id) VALUES(71); DELETE FROM children;
      CREATE VIRTUAL TABLE children_fts USING fts5(body,content='children',content_rowid='id');
      CREATE VIRTUAL TABLE children_terms USING fts5vocab(children_fts,'row');
      CREATE TRIGGER child_update AFTER UPDATE ON children BEGIN
        INSERT INTO children_fts(children_fts,rowid,body) VALUES('delete',old.id,old.body);
        INSERT INTO children_fts(rowid,body) VALUES(new.id,new.body);
      END;`);
    source.query('INSERT INTO children VALUES(42,9223372036854775806,?,?,1.0)').run(text, bytes);
    source.exec("INSERT INTO children_fts(children_fts) VALUES('rebuild')");
    const output = path.join(root, 'recovery.sql');
    const report = writeRecoverySql(file, output);
    expect(report.rows).toBe(2);
    const sql = partText(report);
    expect(Math.max(...sql.split(';\n').map((statement) => Buffer.byteLength(statement)))).toBeLessThan(90_000);
    recovered.exec('PRAGMA foreign_keys=ON; BEGIN');
    apply(recovered, sql);
    recovered.exec('COMMIT');
    expect(recovered.query('SELECT *,typeof(untyped) AS stored_type FROM children').get())
      .toEqual({ id: 42n, parent_id: 9223372036854775806n, body: text, payload: bytes, untyped: 1, stored_type: 'real' });
    expect(recovered.query("SELECT rowid FROM children_fts WHERE children_fts MATCH 'Recovery'").get()).toEqual({ rowid: 42n });
    expect(recovered.query("SELECT doc FROM children_terms WHERE term='recovery'").get()).toEqual({ doc: 1n });
    recovered.exec("UPDATE children SET body='Updated finding' WHERE id=42");
    expect(recovered.query("SELECT rowid FROM children_fts WHERE children_fts MATCH 'Updated'").get()).toEqual({ rowid: 42n });
    expect(recovered.query('INSERT INTO children(body) VALUES(\'next\') RETURNING id').get()).toEqual({ id: 72n });
    expect(recovered.query('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(source.query('SELECT body,payload FROM children').get()).toEqual({ body: text, payload: bytes });
    expect(() => writeRecoverySql(file, output)).toThrow('destination already exists');
  } finally { recovered.close(); source.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('refuses cyclic dependencies before publishing an import file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-cycle-'));
  const file = path.join(root, 'source.sqlite');
  const source = new Database(file);
  try {
    source.exec('CREATE TABLE a(id INTEGER PRIMARY KEY,b INTEGER REFERENCES b(id)); CREATE TABLE b(id INTEGER PRIMARY KEY,a INTEGER REFERENCES a(id));');
    expect(() => writeRecoverySql(file, path.join(root, 'recovery.sql'))).toThrow('cyclic table dependencies');
    expect(fs.readdirSync(root)).toEqual(['source.sqlite']);
  } finally { source.close(); fs.rmSync(root, { recursive: true, force: true }); }
});


it('bounds a whole wide recovery row and preserves every typed column', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-wide-'));
  const file = path.join(root, 'source.sqlite');
  const source = new Database(file), recovered = new Database(':memory:');
  let mf: Miniflare | undefined;
  const values = ["界'\0".repeat(3000), 'b'.repeat(15_000), 'c'.repeat(15_000), 'd'.repeat(15_000)];
  try {
    source.exec('CREATE TABLE wide(a TEXT,b TEXT,c TEXT,d TEXT)');
    source.query('INSERT INTO wide VALUES(?,?,?,?)').run(...values);
    const output = path.join(root, 'recovery.sql');
    const sql = partText(writeRecoverySql(file, output));
    expect(Math.max(...sql.split(';\n').map(statement => Buffer.byteLength(statement + ';\n')))).toBeLessThanOrEqual(90_000);
    apply(recovered, sql);
    const expected = Object.fromEntries(['a','b','c','d'].map((name,i) => [name,values[i]]));
    expect(recovered.query('SELECT * FROM wide').get()).toEqual(expected);
    mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}', compatibilityDate: '2026-08-01', d1Databases: ['DB'] }));
    const d1 = await mf.getD1Database('DB');
    await d1.batch(sql.split(';\n').filter(Boolean).map(statement => d1.prepare(statement)));
    expect(await d1.prepare('SELECT * FROM wide').first()).toEqual(expected);
  } finally { await mf?.dispose(); recovered.close(); source.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('converges to the source when a committed part is sent again and when a part that stopped halfway is sent again', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-parts-'));
  const file = path.join(root, 'source.sqlite');
  const source = new Database(file);
  const once = new Database(':memory:'), repeated = new Database(':memory:'), replayed = new Database(':memory:');
  const tables = ['parents', 'children', 'nodes', 'sqlite_sequence'];
  const contents = (db: Database) => Object.fromEntries(tables.map((table) => [table, db.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  try {
    source.exec(`CREATE TABLE parents(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
      CREATE TABLE children(id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE, body TEXT);
      CREATE TABLE nodes(id INTEGER PRIMARY KEY, prior INTEGER REFERENCES nodes(id));
      CREATE VIRTUAL TABLE children_fts USING fts5(body,content='children',content_rowid='id');
      CREATE TRIGGER children_added AFTER INSERT ON children BEGIN INSERT INTO children_fts(rowid,body) VALUES(new.id,new.body); END;`);
    for (let id = 1; id <= 20; id++) {
      source.query('INSERT INTO parents VALUES(?,?)').run(id, `parent ${id}`);
      source.query('INSERT INTO children(parent_id,body) VALUES(?,?)').run(id, `finding ${id} ` + (id === 7 ? 'x'.repeat(40_000) : 'y'.repeat(300)));
      source.query('INSERT INTO nodes VALUES(?,?)').run(id, id === 1 ? null : id + 1 > 20 ? 1 : id + 1);
    }
    const written = writeRecoverySql(file, path.join(root, 'sql'), undefined, 2_000);
    expect(written.parts.length).toBeGreaterThan(4);
    const statements = written.parts.map((part) => fs.readFileSync(part.file, 'utf8'));
    for (const db of [once, repeated, replayed]) db.exec('PRAGMA foreign_keys=ON');
    for (const sql of statements) once.transaction(() => apply(once, sql))();
    // The part staging the long value stops halfway; the part before it is sent twice, as after a lost reply.
    const staging = statements.findIndex((sql) => sql.includes('UPDATE __myco_recovery_value'));
    expect(staging).toBeGreaterThan(0);
    const halfway = statements[staging]!.split(';\n').slice(0, Math.floor(statements[staging]!.split(';\n').length / 2)).join(';\n') + ';\n';
    const sends = [...statements.slice(0, staging), statements[staging - 1]!, halfway, ...statements.slice(staging)];
    // Each send commits as one transaction, as a D1 import does; the halfway send commits only its first statements.
    for (const sql of sends) repeated.transaction(() => apply(repeated, sql))();
    expect(contents(repeated)).toEqual(contents(once));
    expect(contents(once)).toEqual(contents(source));
    expect(repeated.query("SELECT count(*) AS n FROM children_fts WHERE children_fts MATCH 'finding'").get()).toEqual({ n: 20 });
    expect(repeated.query("SELECT name FROM sqlite_master WHERE name GLOB '__myco_recovery_*'").all()).toEqual([]);
    expect(repeated.query('PRAGMA foreign_key_check').all()).toEqual([]);
    // Every data part committed, then the last part holding parent rows is sent again and the run stops: its delete
    // actions removed child rows later parts wrote, so only the parts up to it may still be recorded.
    const parent = statements.findLastIndex((sql) => /INTO "?parents"?\(/.test(sql));
    expect(parent).toBeLessThan(statements.length - 2);
    for (const sql of [...statements.slice(0, -1), statements[parent]!]) replayed.transaction(() => apply(replayed, sql))();
    expect(replayed.query('SELECT part FROM __myco_recovery_part ORDER BY part').all())
      .toEqual(Array.from({ length: parent + 1 }, (_, index) => ({ part: index + 1 })));
    for (const sql of statements.slice(parent + 1)) replayed.transaction(() => apply(replayed, sql))();
    expect(contents(replayed)).toEqual(contents(source));
  } finally { once.close(); repeated.close(); replayed.close(); source.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

it('refuses unusable options and a schema object without a name before it writes a part', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-refused-'));
  const file = path.join(root, 'source.sqlite'), output = path.join(root, 'sql');
  try {
    const source = new Database(file);
    source.exec('CREATE TABLE ""(v); INSERT INTO "" VALUES(1)');
    source.close();
    expect(() => writeRecoverySql(file, output)).toThrow(/"path": \[\s*0,\s*"name"\s*\]/);
    expect(fs.readdirSync(root)).toEqual(['source.sqlite']);
    // Neither the destination nor the missing snapshot is looked at first.
    fs.mkdirSync(output);
    expect(() => writeRecoverySql(path.join(root, 'absent.sqlite'), output, undefined, 0)).toThrow('invalid recovery part size');
    expect(() => writeRecoverySql(path.join(root, 'absent.sqlite'), output, 'not a digest')).toThrow('invalid recovery source fingerprint');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
