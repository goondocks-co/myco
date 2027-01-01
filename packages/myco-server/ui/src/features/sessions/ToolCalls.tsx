import type { ReactNode } from 'react';
import { CheckCircle2, CircleHelp, XCircle } from 'lucide-react';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { mycoCallFields } from '@goondocks/myco-shared/activity/recognise';
import { actionWords, toolName, toolUses } from '@goondocks/myco-shared/activity/words';
import { Button, Disclosure, ExternalLink, Skeleton } from '../../design';
import { useDeclaredPlugins } from '../../hooks/use-plugins';
import { processedBodyUrl, useTurnToolCalls } from '../../hooks/use-sessions';
import type { ToolCallRow, ToolRollup, ToolSummary as ToolSummaryRow } from './wire';
import { cn } from '../../lib/cn';
import { withoutTerminalCodes } from '../../lib/terminal-text';
import { formatBytes, formatMillis } from '../../lib/format';
import { count } from './words';

/** The first file a tool call named, for the row's one-line summary. */
function firstFile(row: ToolCallRow): string | null {
  if (row.filesAffected === null) return null;
  try {
    const parsed = JSON.parse(row.filesAffected) as unknown;
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : null;
  } catch {
    return null;
  }
}

const block = 'max-h-[256px] overflow-auto whitespace-pre-wrap break-words rounded-control border border-line bg-page px-s3 py-s2 t-mono text-ink-2';

/** What a call did with declared tools, as "routr: started a worker", or null for a call of any other tool. */
function callWords(plugins: readonly PluginManifest[], row: ToolCallRow): string | null {
  const { actions = [] } = row;
  if (actions.length === 0) return null;
  const said = actions.map((action) => {
    const words = actionWords(plugins, action);
    return `${toolName(plugins, action.slice(0, action.indexOf('/')))}: ${words.charAt(0).toLowerCase()}${words.slice(1)}`;
  });
  return [...new Set(said)].join(', ');
}

/**
 * A call by what it did, with the name its harness gave it beside; by that name alone where nothing tells what it did,
 * and by that name first where it failed and did more than that.
 */
function CallName({ row }: { row: ToolCallRow }) {
  const words = callWords(useDeclaredPlugins(), row), name = toolLabel(row.toolName);
  if (words === null) return <span className="shrink-0 t-mono text-ink">{name}</span>;
  return row.shared === true && row.outcome === 'failed' ? <><span className="shrink-0 t-mono text-ink">{name}</span><span className="min-w-0 text-muted">{words}</span></>
    : <><span className="text-ink">{words}</span><span className="min-w-0 truncate t-mono text-muted">{name}</span></>;
}

/** A call's input, output and error in full, or as much as was kept with a link to the rest. */
function ToolCallDetail({ projectId, sessionId, row }: { projectId: string; sessionId: string; row: ToolCallRow }) {
  const hasDetail = row.inputPreview !== null || row.inputBlobKey !== null || row.outputPreview !== null || row.outputBlobKey !== null || row.errorMessage !== null;
  return (
    <div className="flex flex-col gap-s3 py-s2 pl-s8 pr-s2">
      {!hasDetail && <p className="t-small text-muted">No input or output recorded.</p>}
      {(row.inputPreview !== null || row.inputBlobKey !== null) && (
        <div className="flex flex-col gap-s1">
          <span className="t-meta font-medium text-muted">Input{row.inputBytes !== null ? ` · ${formatBytes(row.inputBytes)}` : ''}</span>
          {row.inputPreview !== null && (
            <pre className={block}>{withoutTerminalCodes(row.inputPreview)}{row.inputTruncated ? '…' : ''}</pre>
          )}
          {(row.inputTruncated || row.inputBlobKey !== null) && <ExternalLink href={processedBodyUrl(projectId, { kind: 'tool-input', id: row.toolCallId, at: row.locator === undefined ? undefined : { ...row.locator, sessionId } })} className="w-fit t-small">Full input</ExternalLink>}
        </div>
      )}
      {(row.outputPreview !== null || row.outputBlobKey !== null) && (
        <div className="flex flex-col gap-s1">
          <span className="t-meta font-medium text-muted">Output</span>
          {row.outputPreview !== null && <pre className={block}>{withoutTerminalCodes(row.outputPreview)}</pre>}
          {row.outputBlobKey !== null && <ExternalLink href={processedBodyUrl(projectId, { kind: 'tool-output', id: row.toolCallId })} className="w-fit t-small">Full output</ExternalLink>}
        </div>
      )}
      {row.errorMessage !== null && (
        <div className="flex flex-col gap-s1">
          <span className="t-meta font-medium text-bad">Error</span>
          <pre className={`${block} text-bad`}>{withoutTerminalCodes(row.errorMessage)}</pre>
        </div>
      )}
    </div>
  );
}

function ToolCallItem({ projectId, sessionId, row }: { projectId: string; sessionId: string; row: ToolCallRow }) {
  const file = firstFile(row);
  const { outcome } = row;
  return (
    <li data-testid={`tool-call-${row.toolCallId}`}>
      <Disclosure
        wide
        summaryClassName="px-s2 py-s1"
        summary={(
          <span className="flex min-w-0 items-center gap-s2 t-small">
            <CallName row={row} />{row.nested === true && <span className="t-meta text-muted">Nested call</span>}
            {file !== null && <span className="min-w-0 flex-1 truncate text-muted">{file}</span>}
            <span className="ml-auto shrink-0 tabular-nums text-muted">{formatMillis(row.durationMs)}</span>
            {outcome === 'no_result' ? <CircleHelp className="size-s4 shrink-0 text-muted" role="img" aria-label="no result recorded" /> : outcome === 'succeeded'
              ? <CheckCircle2 className="size-s4 shrink-0 text-ok" role="img" aria-label="succeeded" />
              : <XCircle className="size-s4 shrink-0 text-bad" role="img" aria-label="failed" />}
          </span>
        )}
      >
        <ToolCallDetail projectId={projectId} sessionId={sessionId} row={row} />
      </Disclosure>
    </li>
  );
}

/** One failed call with its error in view, and the rest of the call a click away. */
function FailedCall({ projectId, sessionId, row }: { projectId: string; sessionId: string; row: ToolCallRow }) {
  const file = firstFile(row);
  const said = row.errorMessage ?? (row.outputPreview === null ? 'The tool reported a failure.' : null);
  return (
    <li data-testid={`failed-call-${row.toolCallId}`} className="flex flex-col gap-s1 rounded-control bg-bad-bg px-s3 py-s2">
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-s2 t-small font-medium"><CallName row={row} /></span>{row.nested === true && <span className="t-meta text-muted">Nested call</span>}
      {file !== null && <code className="t-mono break-all text-ink-2">{file}</code>}
      {said !== null && <pre className="max-h-[256px] overflow-auto whitespace-pre-wrap break-words t-mono text-bad">{withoutTerminalCodes(said)}</pre>}
      <Disclosure summary="Input and output">
        <ToolCallDetail projectId={projectId} sessionId={sessionId} row={row} />
      </Disclosure>
    </li>
  );
}

/** A tool's name in the counts: an MCP tool's as `server: tool`. */
function toolLabel(name: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return mcp === null ? name : `${mcp[1]}: ${mcp[2]}`;
}

/** The calls by tool that the words above do not tell of. */
function otherCalls(rollup: ToolRollup): string {
  const told = new Map(Object.entries(rollup.told ?? {}));
  const left = rollup.tools.map((tool) => {
    const count = tool.count - (told.get(tool.name) ?? 0);
    told.delete(tool.name);
    return { name: tool.name, count };
  }).filter((tool) => mycoCallFields(tool.name, null).mycoTool === undefined);
  const unlisted = [...told.values()].reduce((sum, count) => sum + count, 0);
  return left.map((tool) => ({ ...tool, count: tool.name === 'other' ? tool.count - unlisted : tool.count })).filter((tool) => tool.count > 0)
    .map((tool) => `${toolLabel(tool.name)} ${tool.count.toLocaleString()}`).join(' · ');
}

const useChip = 'rounded-control border border-line-strong px-s2 py-px t-small text-ink';
const useRow = 'flex flex-col gap-x-s3 gap-y-s1 sm:flex-row';
const useName = 'shrink-0 py-px t-small font-semibold text-ink sm:w-[72px]';
const failedChip = 'border-bad/50 bg-bad-bg text-bad';

export interface ToolUseProps {
  projectId: string;
  sessionId: string;
  promptId: string;
  /** All the turn's calls. */
  total: number;
  /** All its failed calls. */
  failed: number;
  rollup: ToolRollup | null;
  summary: ToolSummaryRow | undefined;
  /** How many calls the lists here cover. */
  shown: { total: number; shown: number } | undefined;
  /** What Myco added to the prompt, between what was done and the failures. */
  added?: ReactNode;
}

/** A turn's tool calls in brief: what was done with each declared tool, the other calls by tool, each failure with its error, the files, and every call folded away. */
export function ToolUse({ projectId, sessionId, promptId, total, failed, rollup, summary, shown, added }: ToolUseProps) {
  const failures = summary?.failures ?? [];
  const files = summary?.files ?? [];
  const edited = rollup?.filesEdited ?? files.length;
  const named = summary?.filesNamed ?? 0;
  const fileWords = edited > 0 ? `${count(edited, 'file')} edited${named > edited ? ` · ${named.toLocaleString()} named` : ''}` : named > 0 ? `${count(named, 'file')} named` : null;
  const plugins = useDeclaredPlugins();
  const uses = toolUses(plugins, rollup === null ? summary?.actions ?? []
    : [...rollup.myco.map((call) => ({ ...call, name: `myco/${call.name}` })), ...rollup.actions ?? []]);
  const partial = summary?.complete === false || summary?.evidenceReady === false;
  const nested = summary?.evidenceReady === false ? 0 : summary?.nested ?? 0;
  const scripts = summary?.scripts ?? 0;
  const calls = total > 0 || nested > 0 || scripts > 0 || partial;
  const others = rollup === null ? '' : otherCalls(rollup);
  return (
    <section aria-label="Tool use" className="flex flex-col gap-s2" data-testid="tool-use">
      <h2 className="t-h3 text-ink">{calls ? 'Tool use' : 'Myco'}</h2>
      <div className="flex flex-col gap-s3 rounded-card border border-line bg-surface-1 px-s4 py-s3">
        {total > 0 && (
          <p className="t-small text-ink-2" data-testid="tool-counts">
            {count(total, 'call')}
            {failed > 0 && <> · <span className="font-medium text-bad">{failed.toLocaleString()} failed</span></>}
          </p>
        )}
        {summary?.evidenceReady === false && <p className="t-small text-muted">Nested calls were not recorded for this stored turn.</p>}
        {summary?.evidenceReady !== false && nested > 0 && <p className="t-small text-muted">{count(nested, 'nested call')} run inside orchestration calls</p>}
        {shown !== undefined && shown.shown < shown.total && <p className="t-small text-muted" data-testid="tool-partial">Failures and files below: showing the first {shown.shown.toLocaleString()} of {shown.total.toLocaleString()} calls.</p>}
        {uses.map((use) => (
          <div key={use.tool} className={useRow} data-tool-use={use.tool}>
            <h3 className={useName}>{use.name}</h3>
            <ul className="flex flex-wrap gap-s2" aria-label={`What was done with ${use.name}`}>
              {use.actions.map(({ words, count: times, failed: failures }) => (
                <li key={words} className={cn(useChip, failures > 0 && failedChip)}>
                  {words}{times > 1 ? ` ×${times.toLocaleString()}` : ''}{failures > 0 ? `, ${failures.toLocaleString()} failed` : ''}
                </li>
              ))}
            </ul>
          </div>
        ))}
        {others !== '' && (
          <div className={useRow} data-testid="other-calls">
            <h3 className={useName}>{uses.length > 0 ? 'Others' : 'Calls'}</h3>
            <p className="min-w-0 break-words py-px t-small text-muted">{others}</p>
          </div>
        )}
        {added}
        {failures.length > 0 && (
          <ul className="flex flex-col gap-s2" aria-label="Failed tool calls">
            {failures.map((row) => <FailedCall key={row.toolCallId} projectId={projectId} sessionId={sessionId} row={row} />)}
            {failed > failures.length && <li className="t-small text-muted">Showing the first {failures.length.toLocaleString()} of {failed.toLocaleString()} failures. All tool calls has the rest.</li>}
          </ul>
        )}
        {files.length > 0 ? (
          <Disclosure summary={<span>{fileWords}</span>}>
            <ul className="flex flex-col gap-s1 t-mono text-muted" aria-label="Files edited">
              {files.map((file) => <li key={file} className="break-all">{file}</li>)}
            </ul>
          </Disclosure>
        ) : fileWords !== null && <p className="t-small text-ink-2">{fileWords}</p>}
        <ToolCalls projectId={projectId} sessionId={sessionId} promptId={promptId} total={total} scripts={scripts} nested={nested} partial={partial || nested > 0} />
      </div>
    </section>
  );
}

/** The tool calls a prompt led to, folded away; nothing is read until they open. `partial` keeps them reachable when `total` may miss some. */
export function ToolCalls({ projectId, sessionId, promptId, total, scripts, nested = 0, partial = false }: { projectId: string; sessionId: string; promptId: string; total: number; scripts: number; nested?: number; partial?: boolean }) {
  if (total === 0 && scripts === 0 && !partial) return null;
  const label = scripts > 0 ? 'Tool call details' : nested > 0 ? `${count(total, 'tool call')} · ${count(nested, 'nested call')}` : total === 0 ? 'Tool calls' : total === 1 ? '1 tool call' : `All ${count(total, 'tool call')}`;
  return (
    <Disclosure summary={<span data-testid="tool-calls-toggle">{label}</span>}>
      <ToolCallList projectId={projectId} sessionId={sessionId} promptId={promptId} total={total + scripts} />
    </Disclosure>
  );
}

function ToolCallList({ projectId, sessionId, promptId, total }: { projectId: string; sessionId: string; promptId: string; total: number }) {
  const calls = useTurnToolCalls(projectId, sessionId, promptId, true);
  return (
    <div className="flex flex-col gap-s2 rounded-control border border-line bg-surface-1 p-s1">
      {calls.isPending && (
        <div role="status" aria-label="Loading tool calls" className="flex flex-col gap-s2 p-s2">
          {Array.from({ length: Math.min(Math.max(total, 1), 3) }).map((_, i) => <Skeleton key={i} className="h-s4 w-full" />)}
        </div>
      )}
      {calls.error && <p className="p-s2 t-small text-bad">The tool calls could not be read.</p>}
      {calls.rows.length > 0 && (
        <ul aria-label="Tool calls" className="flex flex-col">
          {calls.rows.map((row) => <ToolCallItem key={row.toolCallId} projectId={projectId} sessionId={sessionId} row={row} />)}
        </ul>
      )}
      {calls.hasMore && <Button size="sm" variant="ghost" className="w-fit" pending={calls.isFetchingMore} onClick={calls.more}>Show more</Button>}
    </div>
  );
}
