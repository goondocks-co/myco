/**
 * The closed parser registry: one entry per agent whose transcript the server
 * reads. Tests enumerate this rather than a hand-written list, so a parser
 * added without a fixture, or declaring a fidelity outside the closed set,
 * fails by name.
 *
 * An agent absent here has no server-side parse. Its capture still reaches the
 * Deployment through the member's own events; nothing is silently dropped.
 */
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { recordSourceDeclaration } from '@goondocks/myco-shared/record-identity';
import { claudeCodeParser } from './claude-code.js';
import { clineParser } from './cline.js';
import { codexParser } from './codex.js';
import { cursorParser } from './cursor.js';
import { opencodeParser } from './opencode.js';
import { copilotParser } from './copilot.js';
import { antigravityParser } from './antigravity.js';
import { piParser } from './pi.js';
import type { TranscriptParser } from './index.js';
import { boundDerivedEvents, boundPendingInputs } from './bounds.js';
import { withParserContinuation } from './incremental.js';

const bounded = (parser: TranscriptParser): TranscriptParser => ({
  ...parser,
  async parse(input) {
    const events = await parser.parse(input);
    const declaration = CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === parser.agent)?.recordIdentity;
    for (const event of events) {
      const kind = event.kind === 'response' || event.kind === 'plan' ? event.kind
        : event.kind === 'tool.use' || event.kind === 'tool.failure' ? 'tool-call' : null;
      if (kind !== null) recordSourceDeclaration({ declaration, scheme: input.recordScheme, kind });
    }
    if (input.view) return events;
    boundPendingInputs(input.state);
    return boundDerivedEvents(events);
  },
});

export const PARSERS: Readonly<Record<string, TranscriptParser>> = Object.fromEntries(
  [claudeCodeParser, clineParser, codexParser, cursorParser, { ...cursorParser, agent: 'grok-build' }, opencodeParser, piParser, copilotParser, antigravityParser]
    .map((parser) => [parser.agent, bounded(withParserContinuation(parser))]),
);

/** The parser for an agent, or null when the server reads none for it. */
export function parserFor(agent: string | null): TranscriptParser | null {
  return agent === null ? null : PARSERS[agent] ?? null;
}

/** A reply without the trailing elements its agent's harness appended for its own use. */
export function replyWords(agent: string | null, text: string): string {
  let words = text.trimEnd();
  for (const tag of parserFor(agent)?.replyMetadataTags ?? []) {
    const open = words.lastIndexOf(`<${tag}>`);
    if (open !== -1 && words.endsWith(`</${tag}>`)) words = words.slice(0, open).trimEnd();
  }
  return words;
}
