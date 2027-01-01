/**
 * A session's family as the Deployment answers it, on the session page's route and on `myco_sessions` with
 * collection family alike. The server, the dashboard, the command line and the parity scenarios read this one shape.
 */

/** How a session stands to the one its own start names: started by it, or continuing its conversation. */
export type FamilyRelation = 'started_by' | 'continues';

/** The one answer for a related session its viewer is not told by name, whatever the reason. It carries nothing else. */
export interface OutsideSession { outside: true }
/** A related session as the projection answers it: a live session its viewer may read, with the Project it is in, or the marker. */
export type RelatedSession = { outside: false; projectId: string; sessionId: string } | OutsideSession;

/** The marker's name on its own, as a heading or a list entry names it. */
export const OUTSIDE_SESSION_NAME = 'A session you can’t see';
/** What passed, as said of the other session: `Was given “Publish the price field”`. */
export const exchangeWords = ({ given, title }: FamilyExchange): string => `${given ? 'Was given' : 'Gave it'} ${title === null ? 'work' : `“${title}”`}`;

/** The marker inside a sentence. */
export const OUTSIDE_SESSION_WORDS = 'a session you can’t see';

/** A live session of the family, with the facts a page or tool names it by. */
export interface FamilySession {
  sessionId: string;
  projectId: string;
  /** The name of its Project where that is another than the one of the session read; null in the same one. */
  projectName: string | null;
  label: string;
  /** Its own title; null when untitled, whatever its label falls back to. */
  title: string | null;
  agent: string | null;
  startedAt: number | null;
  endedAt: number | null;
  lastActiveAt: number;
}

/** How a session above the anchor stands to the one below it. */
export interface FamilyStep { relation: FamilyRelation; session: FamilySession }

/**
 * Why the chain above the anchor ends where it does: `root`, the top session's start named no lead; `outside`, its
 * lead is not told to this viewer and the marker stands above it; `loop`, its lead is already on the
 * chain, which is shown once; `depth`, the chain reached its bound with a lead still above.
 */
export type FamilyChainEnd = 'root' | 'outside' | 'loop' | 'depth';

/** A child of the listed parent: a session whose own start names it. */
export interface FamilyChild { relation: FamilyRelation; session: FamilySession }

/** A thread inside the anchor, recorded by its harness: listed in its family, never a session and never counted as one. */
export interface FamilyThread { id: string; source: 'transcript' | 'hook'; label: string | null; at: number }

/**
 * One thing that passed between the session read and another: work handed from one to the other. `given` when the
 * session read gave it. `through` is the declared tool that says so, by id; `title` names the work where Myco holds it.
 */
export interface FamilyExchange { kind: 'handed_work'; given: boolean; title: string | null; through: string; at: number }
/** A session the one read worked with, and what passed between them, newest first. */
export interface FamilyCounterpart { session: FamilySession; exchanges: FamilyExchange[] }

export interface SessionFamily {
  /** The session read. */
  session: FamilySession;
  /** Its own relations, projected. */
  startedBy: RelatedSession | null;
  continues: RelatedSession | null;
  /**
   * The session it continues, when that is told and the chain went the other way (it was
   * also started by a session); null otherwise. When the chain followed "continues", that session is the chain's first.
   */
  continued: FamilySession | null;
  /** The live sessions above it, nearest first, each reached by the relation its lower neighbour's start recorded. */
  chain: FamilyStep[];
  /** Why the chain stops; with `outside`, the top session's lead is the marker. */
  chainEnd: FamilyChainEnd;
  /** The relation the top session's start recorded to the lead the chain stops before; null at a root. */
  chainEndRelation: FamilyRelation | null;
  /** The session whose direct children `children` lists: the anchor, one on its chain, or the session it continues. */
  of: string;
  /** One page of `of`'s direct children, by start then id. A session already shown above is not listed again. */
  children: FamilyChild[];
  /** The next page of `of`'s children, bound to this Project, anchor and parent; null on the last page. */
  cursor: string | null;
  /** The sessions it worked with, as far as the viewer may be told their names; with the anchor's own children, on the first page only. */
  workedWith: { rows: FamilyCounterpart[]; more: boolean } | null;
  /** The threads inside the anchor, on the first page only; `more` when the bound stopped the list. */
  threads: { rows: FamilyThread[]; more: boolean } | null;
}
