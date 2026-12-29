/**
 * What joining a server shares: the one text its server, its pages and the command line show, and what an unspent
 * invitation answers whoever holds it. Commands stand in backticks.
 */
import { terminalSafe } from './terminal-safe.js';

export interface SharingPart { title: string; points: readonly string[] }

export const SHARING_TEXT: readonly SharingPart[] = [
  {
    title: 'What your computer sends',
    points: [
      'For each repository connected to this server: your prompts, your agent’s replies, what its tools did, the full session transcript, images you attach, the start of text files your prompts name, plans, and the folder, branch and commit you worked in. Earlier sessions from that repository can be sent too.',
      'For a repository it finds but has not connected: the folder’s name, the names of up to three folders around it, its Git address and how many sessions are waiting, so it can be connected.',
      'About the computer itself: its name, its operating system, its Myco version and settings, which coding agents are set up on it and when they last ran.',
      'Myco hides the secrets it recognizes in text before sending. It can miss some, and it does not look inside images.',
    ],
  },
  {
    title: 'Who can read it',
    points: [
      'Everyone in the project and this server’s administrators: your conversations with their images, files and plans, their summaries, what your agent’s tools did, and what Myco learned from them.',
      'Everyone on this server: your name.',
      'This server’s administrators: your computers, and that you worked in a repository of a project you are not in. Any other repository your computer found but has not connected is listed to you alone.',
      'Only you, in Myco: your raw transcripts. Whoever runs the server controls where they are stored.',
      'The computers that do Myco’s work for this server, the AI services it uses, and outside agents an administrator gives access to a project.',
    ],
  },
  {
    title: 'If you stop',
    points: [
      'Run `myco member leave` in a repository to stop sending it, or `myco logout <address>` to sign this computer out.',
      'What you sent stays with the project. You can delete sessions that are only yours on this server’s pages while you are in the project; afterwards, ask an administrator. What Myco already learned from them stays.',
    ],
  },
];

/** The longest text or link a server's own terms hold, in characters. */
export const SHARING_TERMS_MAX_CHARS = 2_000;
/** The setting that holds them. */
export const SHARING_TERMS_LEAF = 'sharing.terms';
/** What stands above them wherever they are shown. */
export const SHARING_TERMS_TITLE = 'This server’s own terms';

/** What every member may read of it on the dashboard. */
export interface SharingAnswer { text: readonly SharingPart[]; terms: string | null }

/** Where the holder of an invitation reads it without spending it: `{ key }` in the body. */
export const INVITATION_PATH = '/members/invitation';

/** The form of the value that accepts what an invitation shows. A person may type it, and a terminal prints it. */
export const ACCEPT_VALUE = /^[0-9a-f]{1,64}$/;

/** An open invitation. One for a new person carries what joining asks them to accept, and `accept` stands for exactly that. */
export type InvitationOffer =
  | { open: true; for: 'machine' }
  | ({ open: true; for: 'person'; role: 'admin' | 'member'; projects: readonly string[]; accept: string } & SharingAnswer);
/** Why a key opens nothing, as joining with it would be refused. */
export interface InvitationRefused { open: false; code: string; reason: string }

/** Which projects a new person sees on joining. */
export function invitedProjectsWords(offer: { role: 'admin' | 'member'; projects: readonly string[] }): string {
  if (offer.role === 'admin') return 'You join as an administrator, so you see every project.';
  return offer.projects.length === 0 ? 'You see no project until an administrator adds you to one.'
    : `You join ${offer.projects.length === 1 ? 'this project' : 'these projects'}: ${offer.projects.join(', ')}.`;
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isPart = (value: unknown): value is SharingPart => {
  const { title, points } = (value ?? {}) as Partial<Record<keyof SharingPart, unknown>>;
  return isText(title) && isTextList(points);
};

/** What a server answered of an invitation, with every control character taken out of its text; null for anything else, a value to accept with of another form included. */
export function invitationAnswer(body: unknown): InvitationOffer | InvitationRefused | null {
  const answer = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (answer.open === false) return { open: false, code: terminalSafe(String(answer.code ?? 'refused')), reason: terminalSafe(String(answer.reason ?? 'the server gave no reason')) };
  if (answer.open !== true) return null;
  if (answer.for === 'machine') return { open: true, for: 'machine' };
  const { role, projects, text, terms, accept } = answer;
  if (answer.for !== 'person' || (role !== 'admin' && role !== 'member') || !isTextList(projects) || !isText(accept) || !ACCEPT_VALUE.test(accept)
    || !Array.isArray(text) || !text.every(isPart) || (terms !== null && !isText(terms))) return null;
  return {
    open: true, for: 'person', role, accept, projects: projects.map(name => terminalSafe(name)),
    text: text.map(part => ({ title: terminalSafe(part.title), points: part.points.map(point => terminalSafe(point)) })),
    terms: terms === null ? null : terminalSafe(terms, { lines: true }),
  };
}
