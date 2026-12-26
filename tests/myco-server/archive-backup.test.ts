import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'bun:test';
import { transcriptRetention } from '@myco-server-worker/ingest/retention.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';

import { createRecoveryBundle, verifyRecoveryBundle } from '@myco/server/recovery-bundle.js';
import { memoryBlobStore, recordingLimiter, sqliteEnv } from './helpers/fixtures.js';
import { snapshotD1Fixture } from './helpers/schema-template.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const project = 'proj_archive_backup';
const session = 'sess_archive_backup';
const eventId = 'evt_archive_backup';
const envelope = hash('source envelope');
const original = '{ "promptId" : "archived-prompt", "text" : "the exact original JSON bytes" }';

async function archiveEvent(env: ServerEnv): Promise<void> {
  const { db } = env;
  await db.batch([
    db.prepare('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)').bind(project,project),
    db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      VALUES(?,?,'m','token',1,1)`).bind(project,session),
    db.prepare(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,
      created_at,received_at,payload_bytes,raw_revision) VALUES(?,?,?,'token','prompt','import',?,?,1,1,?,3)`)
      .bind(project,eventId,session,original,envelope,Buffer.byteLength(original)),
  ]);
  for (let pass = 0; pass < 6; pass++) {
    if ((await transcriptRetention(env, Date.now())).changed === 1) return;
  }
  throw new Error('retention did not archive the fixture event');
}

it.each(['native', 'D1', 'legacy', 'invalid metadata', 'another source'] as const)('validates full recovery from %s snapshots', async (store) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'archive-recovery-'));
  const destination = path.join(scratch,'artifact');
  const bucket = memoryBlobStore();
  try {
    const capture = createRecoveryBundle(destination,{
      source:{target:store === 'D1' ? 'cloudflare' : 'local',locator:'archive-fixture'},
      snapshot:async file=>{
        if (store === 'D1') await snapshotD1Fixture(file, db => archiveEvent(serverEnvFromBindings({
          MYCO_DB:db, BUCKET:bucket, SOURCE_LIMIT:recordingLimiter(), TOKEN_LIMIT:recordingLimiter(),
        })));
        else {
          const source = sqliteEnv();
          try {
            await archiveEvent({...source.serverEnv, blobs:bucket});
            if (store === 'legacy' || store === 'invalid metadata') source.sqlite.query('UPDATE events SET payload=? WHERE event_id=?')
              .run(store === 'legacy' ? '{}' : original,eventId);
            if (store === 'another source') source.sqlite.query('UPDATE events SET event_id=? WHERE event_id=?').run('evt_other_source',eventId);
            source.sqlite.query('VACUUM INTO ?').run(file);
          } finally { source.sqlite.close(); }
        }
        return {configuration:{},credentialsRequired:[]};
      },
      blob:async object=>(await bucket.get(object.source))!.body,
    });
    if (store === 'invalid metadata') {
      await expect(capture).rejects.toThrow('invalid archived event metadata');
    } else if (store === 'another source') {
      await expect(capture).rejects.toThrow();
      await expect(verifyRecoveryBundle(destination)).rejects.toThrow();
    } else {
      expect((await capture).status).toBe('complete');
      bucket.objects.clear();
      expect((await verifyRecoveryBundle(destination)).status).toBe('complete');
    }
  } finally { fs.rmSync(scratch,{recursive:true,force:true}); }
});
