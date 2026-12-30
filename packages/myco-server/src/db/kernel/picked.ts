/**
 * True for the rows of `table` that `page` picks, by their full key: how a write names a page of its own table.
 * The join back to the table by key is what keeps the write a key search per picked row; without it some SQLite
 * versions read the whole table on every call, also when the page is empty.
 */
export const pickedRows = (table: string, key: readonly string[], page: string): string =>
  `(${key.join(',')}) IN (SELECT ${key.map(column => `held.${column}`).join(',')} FROM (${page}) picked CROSS JOIN ${table} held
    ON ${key.map(column => `held.${column}=picked.${column}`).join(' AND ')})`;
