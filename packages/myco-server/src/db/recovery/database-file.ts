/**
 * A SQLite file no Deployment serves, such as a captured snapshot: what recovery needs to read one. The store port fits
 * a serving database; here rows stream, so a table larger than memory is read one row at a time.
 */
import type { Bound } from '../index.js';

export interface DatabaseFile {
  all<Row>(statement: Bound<Row, 'read'>): Row[];
  first<Row>(statement: Bound<Row, 'read'>): Row | null;
  /** Streams the rows; leaving the loop early releases the statement. */
  each<Row>(statement: Bound<Row, 'read'>): Iterable<Row>;
  /** Changes temporary tables, which belong to this connection alone. */
  run(statement: Bound<never, 'write'>): void;
  /** Runs `work` as one transaction. */
  together(work: () => void): void;
}
