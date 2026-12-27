/** The most sessions one request names for deletion; a longer choice is sent in parts. */
export const OWN_DELETIONS_MAX = 20;

/** What goes with a session, and how many spores learned from it stay. */
export interface SessionContents { subagents: number; plans: number; attachments: number; spores: number }

/** What a session's page says of deleting it: what goes and what stays where the reader may, that an administrator must where only a part is theirs, and null where none is. */
export type SessionDeletionOffer = { by: 'you'; contents: SessionContents } | { by: 'administrator' } | null;

/** Of the sessions a member chose: those that are theirs alone, those somebody else may have a part in, and those that are not theirs or are gone. */
interface Refused { shared: number; absent: number }
/** `own` names the sessions the contents were counted over, so that a person deletes those they were shown and no other. */
export interface OwnDeletionPreview extends Refused { own: readonly string[]; contents: SessionContents }
export interface OwnDeletions extends Refused { deleted: number }
