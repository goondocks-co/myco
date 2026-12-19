import { sha256Hex } from '../hash.js';
import { binaryOrder } from '../read/scope.js';
import type { VisibilitySubject } from '../db/auth/visibility.js';

/** The role a viewer reads with. */
export type ViewerRole = VisibilitySubject['role'];

/** What names the Projects of a reader who reads them all, a new one included. */
export const EVERY_PROJECT = 'every';

/** The Projects a reader is admitted to, as one text: the same set is the same text, whatever order it was read in. */
export const admittedText = (projectIds: readonly string[]): string => JSON.stringify([...projectIds].sort(binaryOrder));

/**
 * A digest of the role and the Projects a viewer reads with. Two answers that carry the same one were read by the same
 * right; anything a dashboard kept from before another must not be shown.
 */
export const viewerScope = (role: ViewerRole, projects: string): Promise<string> => sha256Hex(JSON.stringify([role, projects]));
