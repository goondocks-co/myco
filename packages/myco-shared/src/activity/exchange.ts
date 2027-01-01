/** The value two sessions name alike when work passed between them, and where a session that was started with work finds it. */

/** Unique by its shape: a UUID or 32 hexadecimal digits, alone or with `/` and a name behind it. A plain number is another tool's too. */
const EXCHANGE = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32})(?:\/[\w.-]{1,128})?$/i;
export const isExchange = (value: unknown): value is string => typeof value === 'string' && EXCHANGE.test(value);

/** The members of `BAGGAGE` the tools that come with Myco start a session's work with. A machine sends no other member. */
export const STARTED_MEMBERS: readonly string[] = ['hypha.task'];
/** The most members one start carries, and the longest of them as `<member>=<value>`. */
export const STARTED_WITH = { maxItems: 8, maxItem: 256 } as const;
