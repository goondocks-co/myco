/**
 * A conversation file its agent has compressed since: `<name>.zst` in place of `<name>`, as Codex leaves one it has not
 * touched for about a week. A session sent late still arrives with its whole conversation, as the same one.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createZstdCompress, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { drainEntryBacklog } from '@myco/member/backlog.js';
import { MemberSpool } from '@myco/member/spool.js';
import { unreadTranscriptLines } from '@myco/member/transcript.js';
import { registerTestMember, runHook, type HookName } from './helpers/hooks.js';
import { memberRig, tempMycoHome } from './helpers/server.js';

const SERVER = 'https://member-test.invalid';
const savedHome = process.env.MYCO_HOME;
let mycoHome: string;
beforeEach(() => { process.env.MYCO_HOME = mycoHome = tempMycoHome(); });
afterEach(() => { process.env.MYCO_HOME = savedHome; });

const said = (text: string) => JSON.stringify({ type: 'assistant', uuid: crypto.randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';

async function machine() {
  const rig = await memberRig();
  const entry = registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: 'proj_1', expiresAt: rig.expiresAt, serverUrl: SERVER });
  const file = path.join(mycoHome, 'conversation.jsonl');
  return {
    file,
    /** A hook that leaves the sending to a helper, which never comes. */
    hook: (name: HookName) => runHook(name, { cwd: process.cwd(), session_id: 'sess-late', transcript_path: file },
      { fetch: rig.fetch, helperSpawn: () => ({ started: true, pid: process.pid }) }),
    deliver: () => drainEntryBacklog(entry, { mycoHome, fetch: rig.fetch }),
    /** How much of the conversation the Deployment holds: one size for each file it knows. */
    held: () => (rig.env.sqlite.query('SELECT size FROM transcripts').all() as Array<{ size: number }>).map(({ size }) => size),
    segments: () => rig.rows('transcript_segments'),
    waiting: () => new MemberSpool({ projectId: 'proj_1', serverUrl: SERVER }, { mycoHome }).transcriptBacklogIds(),
  };
}

/** What Codex does with a file it has not touched for a while. */
function compress(file: string, packed: Buffer = zstdCompressSync(fs.readFileSync(file))) {
  fs.writeFileSync(`${file}.zst`, packed);
  fs.unlinkSync(file);
}

it('sends the rest of a conversation that was compressed before it left, as the one the Deployment holds the start of', async () => {
  const at = await machine();
  fs.writeFileSync(at.file, said('x'.repeat(9_000)));
  await at.hook('stop');
  await at.deliver();
  expect(at.held()).toEqual([fs.statSync(at.file).size]);
  fs.appendFileSync(at.file, said('the end'));
  await at.hook('session-end');
  const whole = fs.statSync(at.file).size;
  compress(at.file);

  await at.deliver();

  expect(at.held()).toEqual([whole]);
  expect(at.waiting()).toEqual([]);
  // Nothing is left beside it, and nothing is sent twice.
  expect(fs.readdirSync(mycoHome).filter((name) => name.startsWith('conversation'))).toEqual(['conversation.jsonl.zst']);
  const sent = at.segments();
  await at.deliver();
  expect(at.segments()).toBe(sent);
});

it('sends the conversation of a session that went without it, once its compressed file is found', async () => {
  const at = await machine();
  fs.writeFileSync(at.file, said('x'.repeat(9_000)));
  await at.hook('stop');
  await at.hook('session-end');
  const whole = fs.statSync(at.file).size;
  fs.renameSync(at.file, `${at.file}.away`);
  await at.deliver();
  expect(at.held()).toEqual([]);

  // A stream of unknown length: its header does not say how long the file was.
  const stream = createZstdCompress();
  const parts: Buffer[] = [];
  stream.on('data', (part: Buffer) => parts.push(part));
  const done = new Promise((resolve) => stream.on('end', resolve));
  stream.write(fs.readFileSync(`${at.file}.away`));
  stream.end();
  await done;
  fs.renameSync(`${at.file}.away`, at.file);
  compress(at.file, Buffer.concat(parts));
  await at.deliver();

  expect(at.held()).toEqual([whole]);
});

it('goes on with a conversation that was compressed and then written on again as the one it was', async () => {
  const at = await machine();
  fs.writeFileSync(at.file, said('x'.repeat(9_000)));
  await at.hook('stop');
  await at.deliver();
  compress(at.file);
  await at.hook('session-start');
  await at.hook('stop');
  await at.deliver();

  fs.writeFileSync(`${at.file}.new`, Buffer.concat([zstdDecompressSync(fs.readFileSync(`${at.file}.zst`)), Buffer.from(said('resumed'))]));
  fs.renameSync(`${at.file}.new`, at.file);
  fs.unlinkSync(`${at.file}.zst`);
  await at.hook('stop');
  await at.deliver();

  expect(at.held()).toEqual([fs.statSync(at.file).size]);
});

it('reads what a compressed conversation holds past what was read of it', () => {
  const file = path.join(mycoHome, 'conversation.jsonl');
  const first = said('first');
  fs.writeFileSync(file, first + said('second'));
  const size = fs.statSync(file).size;
  compress(file);

  const unread = unreadTranscriptLines(file, { path: file, transcriptId: 't', inode: 0, nextOffset: 0, parsedSize: first.length }, { agent: 'codex', sessionId: 'sess-late' });

  expect([unread?.lines.length, unread?.size]).toEqual([1, size]);
});
