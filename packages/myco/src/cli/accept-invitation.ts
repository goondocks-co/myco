/**
 * What joining a server shares, shown to the person at the terminal before anything is sent, and their answer.
 *
 * Only a person accepts. Where no person is known to read the terminal, the text is printed for whoever ran the command
 * to show them, with the value that accepts exactly that text; the value of an earlier text accepts nothing.
 */
import { invitedProjectsWords, SHARING_TERMS_TITLE, type InvitationOffer } from '@goondocks/myco-shared/sharing';
import type { JoinCode } from '../member/join-code.js';
import { readInvitation, RUN_AGAIN } from '../member/join-code.js';
import type { Ask } from '../setup/prompt.js';

export const ACCEPT_FLAG = '--accept';
const UNUSED = 'Nothing was joined, and the invitation is still unused.';
const QUESTION = 'Join this server and share this? [y/N] ';

type PersonOffer = Extract<InvitationOffer, { for: 'person' }>;

/** Everything an invitation asks a person to accept, as the terminal shows it. */
function offerLines(serverUrl: string, offer: PersonOffer): string[] {
  return [
    `This invitation joins ${serverUrl}. ${invitedProjectsWords(offer)}`,
    ...offer.text.flatMap(part => ['', part.title, ...part.points.map(point => `  - ${point}`)]),
    ...(offer.terms === null ? [] : ['', SHARING_TERMS_TITLE, ...offer.terms.split('\n').map(line => `  ${line}`.trimEnd())]),
    '',
  ];
}

interface AcceptDeps {
  fetch?: typeof fetch;
  /** Asks the person at the terminal, or null where none is known to read it. */
  ask: Ask | null;
  /** The value given with the flag. */
  accept?: string;
  out: (line: string) => void;
  /** How the person runs this again with the same link. */
  again?: string;
}

/** What joining sends as accepted, nothing for a link that asks nothing, or why the invitation is left unused. */
export async function acceptInvitation(code: JoinCode, deps: AcceptDeps): Promise<{ accepted?: string } | { refused: string }> {
  const rerun = deps.again ?? RUN_AGAIN;
  const read = await readInvitation(code, { fetch: deps.fetch, again: rerun });
  if (!read.ok) return { refused: `${read.reason} (${read.code})` };
  const { offer } = read;
  if (offer.for === 'machine') return {};
  if (deps.accept === offer.accept) return { accepted: offer.accept };
  for (const line of offerLines(code.serverUrl, offer)) deps.out(line);
  const again = `${rerun} with ${ACCEPT_FLAG} ${offer.accept}`;
  if (deps.accept !== undefined) return { refused: `what joining shares is not what ${ACCEPT_FLAG} ${deps.accept} accepted. ${UNUSED} Once the person joining has read the text above and accepts it, ${again}` };
  const answer = deps.ask === null ? null : await deps.ask(QUESTION);
  if (answer === null) return { refused: `nobody here could be asked. ${UNUSED} Show the text above to the person joining. Once they accept it, ${again}` };
  return /^\s*(y|yes)\s*$/i.test(answer) ? { accepted: offer.accept } : { refused: `you did not accept. ${UNUSED} To join after all, ${rerun}` };
}
