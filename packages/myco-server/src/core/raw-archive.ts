import type { RelationalStore, ServerEnv } from './adapters.js';
import type { Bound } from '../db/index.js';
import { commitRawEventPage, rawEventsStillDue } from '../db/storage/raw-archive.js';
import { JobFailure } from './job-failure.js';
import { measuredContentEnv, remainingContentBudget } from './content-budget.js';
import { cleanupCandidateRows, type CleanupCandidate } from '../db/storage/cleanup.js';
import { prepareArchiveStep, type ContentRow } from './event-content.js';
import { ARCHIVE_BUNDLE_ENTRIES, bundleArchiveStatements, discardArchiveBundle, prepareArchiveBundle } from './archive-bundle.js';
import { dueRawEvents, dueRawEventsBeside, rawEventArchiveCursor, type DueRawEvent, type RawEventCursor } from '../db/storage/raw-event-archive.js';
import { observeTranscriptRetention } from '../ingest/retention.js';
import { emit } from '../telemetry.js';

const DAY_MS = 86_400_000;
/** Maximum aged events examined in one page. */
export const RAW_ARCHIVE_WINDOW = 32;
/** An event starts a bundle once it is this far past the window, so the session's events of the same day are due beside it. */
export const RAW_ARCHIVE_GATHER_MS = DAY_MS;
const RAW_EVENT_PAGE_BYTES = 1024 * 1024;
const RAW_EVENT_STATEMENT_RESERVE = 88;
const RAW_EVENT_BLOB_RESERVE = 8;

interface ArchivePass { changed: number; more: boolean }
const FINISHED: ArchivePass = { changed: 0, more: false };
const CONTINUE: ArchivePass = { changed: 0, more: true };

export class RawArchiveWallBudgetExhausted extends JobFailure {
  constructor() { super('raw_archive_wall_budget_exhausted'); }
}

/** The cursor stops before the first eligible row whose archive is still owed. */
function consumedThrough<T>(page: readonly T[], outstanding: (row: T) => boolean): T | undefined {
  const next=page.findIndex(outstanding);
  return next===-1 ? page.at(-1) : page[next-1];
}

/** The stored leaves keep their observed versions through the archive transaction. */
async function policyGuard(db:RelationalStore,days:number):Promise<{sql:string;params:unknown[]}> {
  const {fact,guard}=await observeTranscriptRetention(db);
  if(fact.state!=='days'||fact.days!==days) throw new JobFailure('raw_archive_policy_changed');
  return {sql:guard.sql,params:guard.params};
}

/** Whether two rows may share one archive bundle: one session and one immutable uploader evidence class. */
const sameEvidence=(a:DueRawEvent,b:DueRawEvent)=>a.project_id===b.project_id&&a.session_id===b.session_id&&a.token_id===b.token_id
  &&a.raw_owner===b.raw_owner&&a.raw_provenance===b.raw_provenance;

/** One page of hot events past the held cursor, oldest first: a due head and its session neighbours become one bundle, and only rows that remain due and unheld stay ahead of the cursor. */
async function archiveRawEventPage(env:Pick<ServerEnv,'db'|'blobs'>,state:RawEventCursor,now:number,days:number,admitted:()=>boolean):Promise<ArchivePass> {
  const db=env.db;
  const cutoff=now-days*DAY_MS;
  const heads=await dueRawEvents(db,state,cutoff-RAW_ARCHIVE_GATHER_MS,RAW_ARCHIVE_WINDOW);
  const advance=async(last:Pick<DueRawEvent,'received_at'|'source_rowid'>|null,writes:Bound<never,'write'>[],policy=false):Promise<void>=>{
    const held=policy?await policyGuard(db,days):null;
    if(!await commitRawEventPage(db,state,last,writes,held)) throw new JobFailure('raw_event_archive_cursor_changed');
  };
  if(heads.length===0) {
    if(state.cursor_received!==-1||state.cursor_rowid!==-1) await advance(null,[]);
    return FINISHED;
  }
  const firstEligible=heads.findIndex(head=>head.held===0);
  if(firstEligible===-1) {
    await advance(heads.at(-1)!,[]);
    return FINISHED;
  }
  if(!admitted()) return CONTINUE;
  const lastSkipped=firstEligible>0?heads[firstEligible-1]!:null;
  const head=heads[firstEligible]!;
  const entries=Math.min(ARCHIVE_BUNDLE_ENTRIES,
    1+remainingContentBudget(db).statements-RAW_EVENT_STATEMENT_RESERVE);
  const neighbours=await dueRawEventsBeside(db,head,entries,cutoff);
  const ids:CleanupCandidate[]=neighbours.map(row=>({project_id:row.project_id,resource_id:row.event_id,resource_kind:'event'}));
  const candidates=new Map((await cleanupCandidateRows(db,ids,true)).map(row=>[row.resource_id,row]));
  if(!candidates.has(head.event_id)) {
    await advance(head,[]);
    return FINISHED;
  }
  const selected:Array<{kind:'event';row:ContentRow;identity:DueRawEvent}>=[];
  let bytes=0;
  for(const identity of neighbours) {
    if(!sameEvidence(identity,head)) break;
    const row=candidates.get(identity.event_id);
    if(row===undefined) break;
    if(row.session_id!==identity.session_id||row.token_id!==identity.token_id
      ||(row.raw_revision??0)!==identity.raw_revision||row.received_at!==identity.received_at)
      throw new JobFailure('raw_event_archive_source_changed');
    if(selected.length>0&&bytes+row.bytes>RAW_EVENT_PAGE_BYTES) break;
    selected.push({kind:'event',row,identity});
    bytes+=row.bytes;
    if(bytes>=RAW_EVENT_PAGE_BYTES) break;
  }
  const first=selected[0]!;
  const step=first.row.bytes>RAW_EVENT_PAGE_BYTES
    ?await prepareArchiveStep(env,'event',first.row,now)
    :null;
  if(step?.status==='pending') {
    if(lastSkipped!==null) await advance(lastSkipped,[]);
    return CONTINUE;
  }
  const bundle=step===null
    ?await prepareArchiveBundle(env,selected.map(({kind,row})=>({kind,row})),now)
    :step.archive.bundle;
  try {
    const writes=[...rawEventsStillDue(JSON.stringify(selected.map(({identity})=>identity)),cutoff),
      ...bundleArchiveStatements(db,bundle)];
    const archived=new Set(selected.map(({identity})=>identity.source_rowid));
    await advance(consumedThrough(heads,row=>row.held===0&&!archived.has(row.source_rowid))!,writes,true);
    return {changed:selected.length,more:true};
  } finally { await discardArchiveBundle(env,bundle,now); }
}

/** One bounded page of due event bodies; every clear holds an exact registered bundle and receipt. */
export async function archiveRawSources(env:ServerEnv,now:number,days:number):Promise<ArchivePass> {
  const started=Date.now();
  const remaining=remainingContentBudget(env.db);
  if(remaining.wallMs<=0) throw new RawArchiveWallBudgetExhausted();
  const measured=measuredContentEnv(env,remaining);
  const state=await rawEventArchiveCursor(measured.env.db);
  if(state===null) throw new JobFailure('raw_event_archive_state_missing');
  const budget=()=>remainingContentBudget(measured.env.db);
  const deadline=started+remaining.wallMs;
  const report=await archiveRawEventPage(measured.env,state,now,days,()=>{const left=budget();return left.statements>=RAW_EVENT_STATEMENT_RESERVE
    &&left.blobCalls>=RAW_EVENT_BLOB_RESERVE&&left.wallMs>0&&Date.now()<deadline;});
  if(report.changed===0&&report.more&&budget().wallMs<=0) throw new RawArchiveWallBudgetExhausted();
  emit({kind:'raw_archive_pass',rows:report.changed,more:report.more,...measured.usage,elapsed_ms:Date.now()-started});
  return report;
}
