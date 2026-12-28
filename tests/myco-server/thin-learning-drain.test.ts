import { expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fingerprintFile } from '@myco/server/recovery-bundle.js';
import { withRecoveryDatabaseCopy } from '@myco/server/recovery-copy.js';
import { PRIVATE_RECOVERY_COPY_REQUIRED, withPrivateRecoveryCopy, type PrivateRecoveryCopy } from '@myco-server-worker/platform/bun/private-recovery-copy.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { prepareRecoveredDeployment } from '@myco-server-worker/platform/bun/recovered-deployment.js';
import { migrateOnly } from '@myco-server-worker/platform/bun/server-main.js';

it('refuses recovery authority forged for a live path, borrowed from a private copy, or used after its callback', async()=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'thin-authority-'));
  const source = path.join(root,'live.sqlite');
  try {
    const db = new Database(source);
    for (const step of SCHEMA_STEPS.filter(step=>step.version<=101)) for (const sql of step.statements) db.exec(sql);
    db.close();
    const fingerprint = await fingerprintFile(source);
    expect(()=>migrateOnly(source,undefined,{databasePath:source} as PrivateRecoveryCopy)).toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
    let expired: PrivateRecoveryCopy | undefined;
    await withRecoveryDatabaseCopy(source,fingerprint,async copy=>{
      expired=copy;
      expect(()=>migrateOnly(source,undefined,copy)).toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
      fs.unlinkSync(copy.databasePath);
      fs.linkSync(source,copy.databasePath);
      expect(()=>migrateOnly(copy.databasePath,undefined,copy)).toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
    });
    const retained = path.join(root,'retained.sqlite');
    await withRecoveryDatabaseCopy(source,fingerprint,async copy=>{
      expired=copy;
      fs.renameSync(copy.databasePath,retained);
    });
    fs.mkdirSync(path.dirname(expired!.databasePath));
    fs.renameSync(retained,expired!.databasePath);
    expect(()=>migrateOnly(expired!.databasePath,undefined,expired!)).toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
    expect(await fingerprintFile(source)).toEqual(fingerprint);
    await expect(withPrivateRecoveryCopy(source,async file=>{
      fs.unlinkSync(file);fs.linkSync(source,file);
    },async()=>{throw new Error('a live alias received recovery authority');})).rejects.toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
    let used=false;
    await expect(withRecoveryDatabaseCopy(source,{...fingerprint,sha256:'0'.repeat(64)},async()=>{used=true;})).rejects.toThrow('source recovery database changed during copy');
    expect(used).toBe(false);
    expect(await fingerprintFile(source)).toEqual(fingerprint);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

it('prepares no database but a verified private copy, writing nothing to the one it refuses', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-authority-'));
  const live = path.join(root, 'live.sqlite');
  const seeded = sqliteEnv().sqlite;
  try {
    seeded.run(`INSERT INTO embedding_switches(slot,id,provider,model,model_key,from_model_key,estimated_tokens,estimated_sources,progressed_at,state,retry_at,started_at,started_by,updated_at)
      VALUES('deployment','sw','openai','m','new','old',1,1,1,'building',5,1,'owner',1)`);
    fs.writeFileSync(live, seeded.serialize());
    const before = await fingerprintFile(live);
    const prepare = (copy: PrivateRecoveryCopy) => prepareRecoveredDeployment(copy, { tenantMode: 'replacement', source: 'local', destination: 'local', credentials: 'discard' });
    await expect(prepare({ databasePath: live } as PrivateRecoveryCopy)).rejects.toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
    await withRecoveryDatabaseCopy(live, before, async copy => {
      fs.unlinkSync(copy.databasePath);
      fs.linkSync(live, copy.databasePath);
      await expect(prepare(copy)).rejects.toThrow(PRIVATE_RECOVERY_COPY_REQUIRED);
    });
    expect(await fingerprintFile(live)).toEqual(before);
  } finally { seeded.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
