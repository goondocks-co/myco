/**
 * What the dashboard's live refresh and the server agree on, with no dependency: the marks the heartbeat
 * (`GET /api/work/now`) reports and a dashboard read may follow, the header every read the dashboard makes on its own
 * carries so it never counts as someone using the Deployment, and the request a person's presence travels on.
 */

/** What moves the heartbeat reports, and a read can follow. */
export const MARKS = ['runs', 'sessions', 'knowledge', 'recovery', 'fleet', 'attention', 'updates', 'mine'] as const;
export type Mark = (typeof MARKS)[number];

/** The marks of what an administrator alone reads; any other reader's heartbeat leaves them out. */
type ServerMark = 'recovery' | 'attention' | 'updates';
/** The mark of the reader's own machines, left out where it is read for nobody. */
type OwnMark = 'mine';

/** The heartbeat's marks: each moves when what it names changes in the Projects its reader may see. */
export type Marks = Record<Exclude<Mark, ServerMark | OwnMark>, string> & Partial<Record<ServerMark | OwnMark, string>>;

/** The header every read the dashboard makes on its own carries; the server leaves no activity stamp for it. */
export const AUTOMATIC_HEADER = 'x-myco-automatic';

/**
 * The `reasonCode` of the 503 a signed-in request meets while an update holds this server's writes. A 503 without it
 * is any other fault.
 */
export const SERVER_UPDATING = 'server_updating';

/** The request that says a person is using the dashboard. */
export const PRESENCE_PATH = '/api/presence';
