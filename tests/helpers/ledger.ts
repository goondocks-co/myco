/**
 * The closed vocabularies of the feature-preservation ledger (`docs/architecture/myco-2.0.md` §7), as the gates
 * read them.
 */

/** Dispositions the ledger may assign: a 1.4 capability is kept, replaced or dropped; one 2.0 adds is NEW. */
export const DISPOSITIONS: ReadonlySet<string> = new Set(['KEEP', 'REPLACE', 'DROP', 'NEW']);

/** The closed set of owning surfaces (§4). `—` is legal only alongside DROP. */
export const SURFACES: ReadonlySet<string> = new Set(['M', 'MS', 'Core', 'W', 'C', 'UI', 'MCP']);
