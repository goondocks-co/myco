import { expect } from 'bun:test';
import { pluginSource } from './plugin-snippet.js';

export const TEMPLATE_SOURCE = pluginSource('pi');

/** A named top-level function of the plugin, for evaluation or inspection. */
export function extractFunction(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  expect(start, `${name} should exist in the Pi template`).toBeGreaterThan(-1);
  let depth = 0;
  for (let index = source.indexOf('{', start); index < source.length; index++) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${name}`);
}
