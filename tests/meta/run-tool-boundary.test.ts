import ts from 'typescript-v6';
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..', '..', 'packages', 'myco-server', 'src');

describe('the surface decision stays in one place', () => {
  it('reads the principal once, in surfaceFor, and nowhere else in the chokepoint', () => {
    const source = readFileSync(join(SRC, 'mcp', 'server.ts'), 'utf8');
    expect(source.match(/\bctx\.principal\b/g) ?? []).toHaveLength(1);
    const parsed = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true);
    const decisions = parsed.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === 'surfaceFor');
    expect(decisions).toHaveLength(1);
    const decision = decisions[0]!;
    expect(decision.end).toBeGreaterThan(decision.getStart(parsed));
    for (const text of [source.slice(0, decision.getStart(parsed)), source.slice(decision.end)]) {
      expect(/\.kind\s*===/.test(text)).toBe(false);
    }
  });

  it('names no task in a run tool handler, so a bound lives in the read window alone', () => {
    const dir = join(SRC, 'mcp', 'tools');
    const files = readdirSync(dir).filter((f) => f.startsWith('run') && f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const source = readFileSync(join(dir, f), 'utf8');
      expect({ file: f, names: /EXTRACTION_TASK|SEEDING_TASK|TITLING_TASK|'(extract-curate|title-summary|embedding-reconcile|vault-seed|canopy-map)'/.test(source) })
        .toEqual({ file: f, names: false });
    }
  });
});
