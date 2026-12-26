import { expect } from 'bun:test';
import { type ParityScenario } from '../harness.ts';
import { createProject, mcp, owner, putSetting, resetSetting } from '../clients/requests.ts';
import { asMember, captureSession, linkedMember } from '../clients/runs.ts';

export const storage: ParityScenario = {
  name: 'storage: an administrator reads the same figures on the page and through the tool, a limit nobody stated is unknown, and a member or an access key is refused',
  // It states a plan for the whole server and reads what one day's job recorded.
  dedicated: { timeoutMs: 180_000 },
  async run(target) {
    const hosted = target.name === 'cloudflare';
    const page = async () => { const read = await owner(target, '/api/storage'); expect(read.status).toBe(200); return read.body; };
    const first = await page();
    expect(first.space).toEqual({ state: 'unknown', reason: 'not_recorded_yet' });
    if (hosted) {
      expect(first.limit).toEqual({ state: 'unknown', reason: 'plan_not_stated' });
      expect((await putSetting(target, 'storage.plan', 'free')).status).toBe(200);
    } else {
      expect(first.limit.state).toBe('known');
      for (const refused of [await putSetting(target, 'storage.plan', 'free'), await resetSetting(target, 'storage.plan')]) expect(refused.status).toBe(400);
    }
    const named = { ...target, projectId: await createProject(target, 'Storage') };
    await captureSession(named, 'storage-session', 'How full is the database?', { ended: true });
    // Each wake samples a few tables, and the estimate answers once it is whole.
    for (let wake = 0; wake < 100 && (await page()).space.state !== 'known'; wake += 1) await target.clockWake();

    // The room on a disk moves with everything else on it, so a self-hosted limit is compared by its state alone.
    const compared = ({ asOf: _asked, limit, ...rest }: any) => ({ ...rest, limit: hosted ? limit : limit.state });
    const figures = await page();
    expect(compared(await mcp(target, 'myco_cortex', { op: 'storage' }))).toEqual(compared(figures));
    expect(figures.asOf).toBeGreaterThan(0);
    expect(figures.size.value).toBeGreaterThan(0);
    expect(figures.space).toMatchObject({ state: 'known', estimate: true });
    expect(figures.space.projects.find((row: any) => row.projectId === named.projectId)).toMatchObject({ name: 'Storage' });
    // One recorded day gives no rate, so no date either.
    expect(figures.growth.bytesPerDay).toEqual({ state: 'unknown', reason: 'history_too_short' });
    expect(figures.reachesLimit).toEqual({ state: 'unknown', reason: 'history_too_short' });
    if (hosted) expect(figures).toMatchObject({ plan: 'free', limit: { state: 'known', value: 500_000_000 }, dailyRows: { read: { used: { state: 'unknown' } } } });
    else {
      expect(figures).toMatchObject({ plan: null, limitedBy: 'disk', limit: { state: 'known' }, reusable: { state: 'known' } });
      expect(figures).not.toHaveProperty('dailyRows');
    }

    const joined = await linkedMember(target, '2606001');
    const member = asMember(target, joined.token);
    expect(await owner({ ...target, ownerHeaders: () => joined.headers }, '/api/storage')).toMatchObject({ status: 403, body: { error: 'not_admin' } });
    const call = async (headers: Record<string, string>) => {
      const res = await fetch(`${target.url}/mcp`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_cortex', arguments: { op: 'storage' } } }) });
      return await res.json() as { error?: { data?: { code?: string } } };
    };
    expect((await call(member.memberHeaders({ 'x-myco-project': target.projectId }))).error?.data?.code).toBe('unknown_tool');
    const minted = await owner(target, `/api/projects/${target.projectId}/grants`, { method: 'POST', body: JSON.stringify({ label: 'storage reader' }) });
    expect(minted.status).toBe(201);
    expect((await call(target.grantHeaders(minted.body.key))).error?.data?.code).toBe('unknown_tool');
    if (hosted) expect((await resetSetting(target, 'storage.plan')).status).toBe(200);
  },
};
