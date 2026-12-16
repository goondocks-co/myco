import { retainRenderedReceipts } from '@myco-server-worker/db/context/rendered.js';
import { pruneExpiredReservations } from '@myco-server-worker/db/context/reservations.js';
import { discardContextReceipt } from '@myco-server-worker/db/context/discard.js';
/**
 * What a session has been served costs the same however long the session, on D1:
 * the prompt's check of its candidates, and the receipt that records what it served.
 */
import { expect, it } from 'bun:test';
import { servedAmong } from '@myco-server-worker/db/context/served-items.js';
import { commitServedReceipt } from '@myco-server-worker/db/context/served-receipt.js';
import { contextAdmission } from '@myco-server-worker/db/context-records.js';
import { handlePromptContext } from '@myco-server-worker/api/recall.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { askAsMachine } from './helpers/capture.js';
import { issueMemberToken } from './helpers/member-token.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const PROJECT = 'served-cost';
const RECEIVER = 'receiver';

it('a prompt\'s served check and its receipt cost the same at 300 and 3,000 receipts in its session', async () => {
  const candidates = [...Array.from({ length: 40 }, (_, i) => ['spore', `spore-${i * 37}`] as const), ['plan', 'plan-11'] as const, ['plan', 'plan-new'] as const];
  const costs = await d1TwoScale({
    sizes: [300, 3_000],
    setup: async (db) => {
      await db.prepare("INSERT INTO projects(project_id,name,created_at) VALUES(?,'Served',1)").bind(PROJECT).run();
      for (const id of [RECEIVER, 'other', 'discard-receiver', 'rendered-receiver', 'expired-receiver']) {
        await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
          VALUES(?,?,'machine','fixture',1,1)`).bind(PROJECT, id).run();
      }
    },
    // Each unit is one receipt of the session that served five spores and a plan; inserting it records what it served.
    grow: async (db, from, to) => {
      await eachUnit(db, from, to, `INSERT INTO spore_injections(project_id,session_id,id,prompt_id,prompt_hash,spore_ids,plan_ids,created_at,delivered_at,delivered_prompt_id)
        SELECT ?3,?4,printf('00000000-0000-4000-8000-%012d',i),'prompt-'||i,'hash-'||i,
          json_array('spore-'||(i*5),'spore-'||(i*5+1),'spore-'||(i*5+2),'spore-'||(i*5+3),'spore-'||(i*5+4)),json_array('plan-'||i),i,i,'prompt-'||i FROM n`, PROJECT, RECEIVER);
    },
    cases: [
      { name: 'served check', run: async (db) => {
        const served = await servedAmong(db, { project: PROJECT, session: RECEIVER, candidates });
        expect([served.spores.size, served.plans.has('plan-11'), served.plans.has('plan-new')]).toEqual([40, true, false]);
      } },
      { name: 'receipt', run: async (db, { scale }) => {
        const id = crypto.randomUUID();
        expect(await commitServedReceipt(db, { project: PROJECT, session: RECEIVER, id, promptId: `new-${scale}`, scopeReason: null, protocol: 'legacy',
          askedAt: null, promptHash: `new-hash-${scale}`, spores: [`fresh-${scale}`], now: 10,
          plans: [{ planKey: `plan-fresh-${scale}`, title: 'Fresh', sessionId: 'other', contentHash: 'h' }] }, contextAdmission(PROJECT, RECEIVER, 'machine'))).toBe(true);
        const served = await servedAmong(db, { project: PROJECT, session: RECEIVER, now: 10, candidates: [['spore', `fresh-${scale}`], ['plan', `plan-fresh-${scale}`]] });
        expect([[...served.spores], [...served.plans]]).toEqual([[`fresh-${scale}`], [`plan-fresh-${scale}`]]);
      } },
      { name: 'rendered receipt', run: async (db, { scale }) => {
        const id = crypto.randomUUID(), item = `rendered-${scale}`, session = 'rendered-receiver';
        await commitServedReceipt(db, { project: PROJECT, session, id, promptId: item, scopeReason: null, protocol: 'legacy',
          askedAt: null, promptHash: item, spores: [item], now: 10, plans: [] }, contextAdmission(PROJECT, session, 'machine'));
        await retainRenderedReceipts(db, { project: PROJECT, session, receipts: [id], machine: 'machine' });
        expect((await servedAmong(db, { project: PROJECT, session, now: 100_000, candidates: [['spore', item]] })).spores.has(item)).toBe(true);
      } },
      { name: 'discard', run: async (db, { scale }) => {
        const id = crypto.randomUUID();
        const item = `discard-${scale}`;
        await commitServedReceipt(db, { project: PROJECT, session: 'discard-receiver', id, promptId: item, scopeReason: null, protocol: 'legacy',
          askedAt: null, promptHash: item, spores: [item], now: 10, plans: [] }, contextAdmission(PROJECT, 'discard-receiver', 'machine'));
        await discardContextReceipt(db, { project: PROJECT, session: 'discard-receiver', receipt: id, now: 11, machine: 'machine' });
        expect((await servedAmong(db, { project: PROJECT, session: 'discard-receiver', now: 12, candidates: [['spore', item]] })).spores.has(item)).toBe(false);
      } },
      { name: 'expired reservations', run: async (db, { scale }) => {
        const item = `expired-${scale}`, session = 'expired-receiver';
        await commitServedReceipt(db, { project: PROJECT, session, id: crypto.randomUUID(), promptId: item, scopeReason: null, protocol: 'legacy',
          askedAt: null, promptHash: item, spores: [item], now: 10, plans: [] }, contextAdmission(PROJECT, session, 'machine'));
        expect(await pruneExpiredReservations(db, 100_000, 100)).toBeGreaterThan(0);
      } },
    ],
  });
  expectTwoScale(costs);
}, 180_000);

it('a prompt\'s context costs the same with its decision at 300 and 3,000 sessions, spores and receipts of its Project', async () => {
  const machine = { projectId: PROJECT, memberId: 'mem_1', machineId: 'machine', tokenId: '', now: Date.now() };
  // The index answers the same forty spores however many the Project holds; three stand out, others at each size, since a session is served a spore once.
  let standing = 0;
  const vectors = { query: async (_: unknown, { filters }: { filters: { type: string } }) => filters.type !== 'spore' ? []
    : Array.from({ length: 40 }, (_hit, i) => ({ id: `vector-${i}`, score: Math.floor(i / 3) === standing ? 0.9 : 0.4 })) };
  expectTwoScale(await d1TwoScale({
    sizes: [300, 3_000],
    setup: async (db) => {
      for (const insert of [`projects(project_id,name,created_at) VALUES('${PROJECT}','Served',1)`, "members(id,label,created_at) VALUES('mem_1','member',1)",
        "machine_claims(machine_id,member_id,claimed_at) VALUES('machine','mem_1',1)", "agents(id,name,source,enabled,created_at) VALUES('agent','agent','built-in',1,1)",
        `project_capabilities(project_id,capability,enabled,updated_at,updated_by) VALUES('${PROJECT}','cortex',1,1,'mem_1')`]) await db.prepare(`INSERT INTO ${insert}`).run();
      ({ tokenId: machine.tokenId } = await issueMemberToken(db, machine, machine.now));
    },
    grow: async (db, from, to) => {
      for (const insert of [`sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) SELECT ?3,'session-'||i,'machine','fixture',i,i FROM n`,
        `spores(project_id,id,agent_id,content,observation_type,created_at) SELECT ?3,'spore-'||i,'agent','finding '||i,'gotcha',i FROM n`,
        `embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at,neighbor_mean,neighbor_std)
          SELECT ?3,'model','vector-'||i,'spore','spore-'||i,v.revision,1,1,0.4,0.04 FROM n JOIN embedding_versions v ON v.project_id=?3 AND v.type='spore' AND v.record_id='spore-'||i`,
        `spore_injections(project_id,session_id,id,prompt_id,prompt_hash,spore_ids,plan_ids,created_at,delivered_at,delivered_prompt_id)
          SELECT ?3,'session-0',printf('00000000-0000-4000-8000-%012d',i),'prompt-'||i,'hash-'||i,json_array('spore-'||(i+40)),'[]',i,i,'prompt-'||i FROM n`]) await eachUnit(db, from, to, `INSERT INTO ${insert}`, PROJECT);
    },
    // The session every receipt was served to, which by the large size has also been served the small size's three, then one new to the Project.
    cases: ['session-0', 'session-new'].map((session) => ({ name: `prompt context in ${session}`, extra: session === 'session-0' ? 6 : 0, run: async (db, { scale }) => {
      standing = scale + 1;
      const after: Promise<void>[] = [], sessionId = session === 'session-0' ? session : `${session}-${scale}`;
      const env = { db, vectors, wrappingKey: wrappingKeyFromText(async () => undefined, 'keyless fixture'), embeddingProvider: async () => ({ modelKey: 'model', embed: async () => [1, 0] }), afterResponse: (work: () => Promise<void>) => { after.push(work()); } } as never;
      expect(await (await askAsMachine(handlePromptContext, env, machine, { sessionId, promptId: crypto.randomUUID(), text: `collect the evidence for size ${scale}` })).json()).toMatchObject({ persisted: true, parts: [{ kind: 'spores' }] });
      await Promise.all(after);
    } })),
    warm: true,
  }));
}, 180_000);
