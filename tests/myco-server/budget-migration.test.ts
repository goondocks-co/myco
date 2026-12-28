import {expect,it} from 'bun:test';
import { budgetFixture,PROFILE } from './helpers/budget-fixture.js';

import { refreshEstimates, estimateForClaim } from '@myco-server-worker/core/budget-estimates.js';

it('retains a monotonic settlement cursor across attempt retention and tied claim times',async()=>{
  const f=await budgetFixture();
  try {
    f.history('first',0.1);
    await refreshEstimates(f.db,f.now);
    const cursor=f.sqlite.query<{value:string},[]>("SELECT value FROM schema_meta WHERE key='budget.estimate_watermark'").get()!.value;
    f.sqlite.exec("DELETE FROM agent_run_attempts WHERE attempt_id='first'");
    f.history('second',0.3);
    const second=f.sqlite.query<Record<string,unknown>,[]>("SELECT * FROM agent_run_attempts WHERE attempt_id='second'").get()!;
    expect(Number(second.settled_seq)).toBeGreaterThan(Number(cursor));
    expect(await refreshEstimates(f.db,f.now+3_600_000)).toMatchObject({more:false});
    expect((await estimateForClaim(f.db,'proj_1','title-summary','codex',PROFILE)).estimate).toBeCloseTo(0.2);
    expect(()=>f.sqlite.exec("UPDATE agent_run_attempts SET settled_seq=999 WHERE attempt_id='second'")).toThrow('settlement order');
    expect(f.sqlite.query("SELECT settled_seq FROM agent_run_attempts WHERE attempt_id='second'").get()).toEqual({settled_seq:second.settled_seq});
  }finally{f.sqlite.close();}
});
