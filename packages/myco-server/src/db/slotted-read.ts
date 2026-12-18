import type { RelationalStore } from '../core/adapters.js';
import { read, readSet, type BindValue, type Statement } from './index.js';

/** A read whose SQL names its inputs as `{slot}` markers; each slot becomes a numbered bind in order of first use. */
export interface SlottedRead<Row = Record<string, unknown>> {
  readonly statement: Statement<BindValue[], Row, 'read'>;
  readonly slots: readonly string[];
}

/** Defines the read; its SQL is fixed here, and the markers decide only which numbered binds it holds. */
export function slottedRead<Row = Record<string, unknown>>(name: string, template: string): SlottedRead<Row> {
  const slots: string[] = [];
  const sql = template.replace(/\{([A-Za-z0-9]+)\}/g, (_, slot: string) => {
    if (!slots.includes(slot)) slots.push(slot);
    return `?${slots.indexOf(slot) + 1}`;
  });
  return { statement: read<BindValue[], Row>({ name, sql }), slots };
}

/** Bind a single read or a batch member. An absent option has an explicit null value. */
export function bindSlotted<Row>(variant: SlottedRead<Row>, values: Readonly<Record<string, BindValue>>) {
  const bound = variant.slots.map(slot => {
    const value = values[slot];
    if (!Object.hasOwn(values, slot) || value === undefined) throw new Error(`${variant.statement.name}: no value for slot ${slot}`);
    return value;
  });
  return variant.statement.bind(...bound);
}

/** Runs the read with each slot bound to its value; a slot the values do not name is an error. */
export async function readSlotted<Row>(db: RelationalStore, variant: SlottedRead<Row>, values: Readonly<Record<string, BindValue>>): Promise<Row[]> {
  const [rows] = await readSet(db, bindSlotted(variant, values));
  return rows;
}
