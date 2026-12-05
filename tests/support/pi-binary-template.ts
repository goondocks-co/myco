import { expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

/** Read the template and extract a named top-level function for evaluation or inspection. */
const TEMPLATE = path.resolve('packages/myco/src/symbionts/templates/pi/plugin.ts');

export const TEMPLATE_SOURCE = fs.readFileSync(TEMPLATE, 'utf8');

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
