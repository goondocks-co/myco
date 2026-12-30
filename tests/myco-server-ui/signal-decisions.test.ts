/** Whatever a signal lets a person decide, the dashboard can say: a choice without words would never be offered. */
import { expect, it } from 'bun:test';
import { SIGNAL_KINDS, SIGNALS } from '@myco-server-worker/core/signals/registry.js';
import type { SignalDeclaration } from '@myco-server-worker/core/signals/contract.js';
import type { SignalKind } from '@goondocks/myco-shared/signals';
import { ABOUT, APPROVE } from '../../packages/myco-server/ui/src/features/signals/decision-words';

it('names every repair a person can approve, and what every decision was about', () => {
  const declared = SIGNAL_KINDS.map((kind) => [kind, SIGNALS[kind] as SignalDeclaration<SignalKind>] as const);
  const lacking = declared.filter(([kind, { approve, leave, turnsOff }]) =>
    (approve !== undefined && APPROVE[kind] === undefined) || ((approve ?? leave ?? turnsOff) !== undefined && ABOUT[kind] === undefined));
  expect(lacking.map(([kind]) => kind)).toEqual([]);
});
