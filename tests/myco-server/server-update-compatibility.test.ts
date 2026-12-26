import { expect, it } from 'bun:test';
import {
  acceptServerUpdateSql, bindOperatorSql, refuseServerUpdateSql, renderOperatorSql,
  SERVER_UPDATE_PROTOCOL, type OperatorSql,
} from '@goondocks/myco-shared/server-update';
import { readServerUpdates } from '@myco-server-worker/db/server-updates/requests.js';
import { withDocumentStores } from './helpers/document-stores.js';

it('settles requests from incompatible writers with instructions for the person who asked', () =>
  withDocumentStores(async (db, target) => {
    const execute = (command: OperatorSql) => target === 'native'
      ? db.prepare(command.sql).bind(...command.values).first()
      : db.prepare(renderOperatorSql(command)).first();
    const binding = { machineId: 'machine', memberId: 'owner', fingerprint: 'bound', servingVersion: 'v2', servingRelease: '2.0.1' };
    const generation = (await execute(bindOperatorSql(binding, 1)))?.generation;
    if (typeof generation !== 'string') throw new Error('Missing operator generation');
    for (const [protocol, release, reason, nextStep] of [
      [SERVER_UPDATE_PROTOCOL + 1, '2.0.2', 'unsupported_protocol', 'Update the operator machine.'],
      [SERVER_UPDATE_PROTOCOL, '2.0.0', 'older_release', 'Choose the serving release or a newer one.'],
    ] as const) {
      await db.prepare(`INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,requested_by,policy_revision,state)
        VALUES(?,?,?,'stable',2,'owner',0,'pending')`).bind(reason, protocol, release).run();
      const held = { ...binding, generation, id: reason, attempt: reason, release, channel: 'stable', configuredChannel: null } as const;
      const accept = acceptServerUpdateSql(held, 3);
      expect(accept && await execute(accept)).toBeNull();
      await execute(refuseServerUpdateSql(held, reason, 4));
      expect((await readServerUpdates(db, 5)).lastRequest).toMatchObject({ id: held.id, state: 'settled', result: 'refused', reason, nextStep });
    }
  }));
