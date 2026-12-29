import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { readInvitation } from '@myco-server-worker/auth/invitation-offer.js';
import type { Ask } from '@myco/setup/prompt.js';

/** The value that accepts what an open invitation shows a new person; undefined for any other key. */
export async function acceptOf(db: RelationalStore, key: string, now = Date.now()): Promise<string | undefined> {
  const read = await readInvitation({ db, now }, { key });
  return read.open && read.for === 'person' ? read.accept : undefined;
}

/** A person who accepts what joining shares and answers no other question. */
export const acceptsJoining: Ask = async question => question.startsWith('Join this server') ? 'y' : null;
