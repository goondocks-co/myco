import { expect, it } from 'bun:test';
import { roleViolations } from '../../scripts/source-roles.ts';

it('places every source module and holds import directions, exceptions and server runtime rings', () => {
  expect(roleViolations()).toEqual([]);
});
