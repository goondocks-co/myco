/**
 * Gate: what a session is to another is worked out in one place.
 *
 * A session's start records which session started it and which it continues. Only `db/lineage/` turns those into a
 * relation, so a reader cannot name a session by a rule of its own. The others that touch the two facts are named here
 * with what they do with them: none of them tells a reader about another session.
 */
import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { codeOf, filesUnder } from '../../helpers/import-closure.ts';

const SRC = join(import.meta.dir, '../../../packages/myco-server/src');
const FACTS = /(?<![a-z_])(?:launch_)?parent_session_id\b|\b(?:launchP|p)arentSessionId\b/;

const ALLOWED: ReadonlyArray<{ does: string; files: RegExp }> = [
  { does: 'concludes relations', files: /^db\/lineage\// },
  { does: 'takes the start in, and takes it back', files: /^(?:ingest\/|db\/capture\/|db\/sessions\/tombstones\.ts$|db\/documents\/open\.ts$)/ },
  { does: 'makes the columns and their indexes', files: /^db\/schema[^/]*\.ts$/ },
  { does: "compares telemetry's own reports", files: /^(?:db\/telemetry\/|core\/telemetry-matching\.ts$)/ },
];

it('only lineage concludes what a session is to another', () => {
  const touching = filesUnder(SRC).map((file) => ({ file: relative(SRC, file).replaceAll('\\', '/'), code: codeOf(readFileSync(file, 'utf8'), file) })).filter(({ code }) => FACTS.test(code));
  expect(touching.length).toBeGreaterThan(0);
  expect(touching.map(({ file }) => file).filter((file) => !ALLOWED.some(({ files }) => files.test(file)))).toEqual([]);
});
