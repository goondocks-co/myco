/**
 * Meta gate: the dashboard keeps itself current through one mechanism (`ui/src/lib/live.ts`).
 *
 * Only the heartbeat — Myco's work now, a bounded read with tested rows-read ceilings — is read by the clock. Every
 * other read declares its freshness through `live(...)`: it follows the heartbeat's marks, polls one small read of one
 * thing in motion, is a heavy measure read only when asked, or holds still. A query that declares nothing is refused
 * by name, so a new page cannot opt out of live data by omission, and a page that sets its own interval brings back
 * many pages polling windows of history in parallel, which spent the database's per-request budget on the owner's
 * Deployment. Static source scan over the parsed source, no build.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const UI_SRC = path.join(REPO_ROOT, 'packages', 'myco-server', 'ui', 'src');
const MECHANISM = 'lib/live.ts';
const POLLING = /\brefetchInterval(?:InBackground)?\b/;
/** A spread that carries a declared freshness: `live(...)`, the heartbeat, or a variable a hook built from `live(...)`. */
const DECLARES = /\.\.\.\s*(?:live\s*(?:<[^>]*>)?\s*\(|heartbeat\s*(?:<[^>]*>)?\s*\(|fresh\b)/;

const files = ts.sys.readDirectory(UI_SRC, ['.ts', '.tsx']);
const ui = ts.createProgram(files, { noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve });
const checker = ui.getTypeChecker();
const relative = (file: string) => path.relative(UI_SRC, file).split(path.sep).join('/');

function declaration(node: ts.Expression) {
  const symbol = checker.getSymbolAtLocation(node);
  return symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol).valueDeclaration;
}

/** Follow a named options factory to the options it returns, including a hook's local binding. */
function optionsOf(input: ts.Expression | undefined) {
  if (!input) return '';
  const local = ts.isIdentifier(input) && declaration(input);
  const value = local && ts.isVariableDeclaration(local) ? local.initializer : input;
  const factory = value && ts.isCallExpression(value) && declaration(value.expression);
  const result = factory && ts.isFunctionDeclaration(factory) && factory.body?.statements.at(-1);
  const options = result && ts.isReturnStatement(result) && result.expression;
  return options && ts.isCallExpression(options) && ['queryOptions', 'infiniteQueryOptions'].includes(options.expression.getText())
    ? options.getText() : input.getText();
}

function queries(file: string) {
  const source = ui.getSourceFile(file)!;
  const found: Array<{ hook: string; options: string; line: number }> = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['useQuery', 'useInfiniteQuery', 'useQueries'].includes(node.expression.text)) {
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      found.push({ hook: node.expression.text, options: optionsOf(node.arguments[0]), line });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

describe('dashboard live refresh', () => {
  it('sets a refresh interval only inside the live mechanism', () => {
    const offenders = files
      .filter((file) => relative(file) !== MECHANISM)
      .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n')
        .map((line, i) => ({ line, at: `${relative(file)}:${i + 1}` }))
        .filter(({ line }) => POLLING.test(line))
        .map(({ at, line }) => `${at}: ${line.trim()}`));
    expect(offenders).toEqual([]);
  });

  it('has every query declare its freshness, so none is left out of live data by omission', () => {
    const all = files.flatMap((file) => queries(file).map((query) => ({ ...query, at: `${relative(file)}:${query.line}` })));
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((query) => !DECLARES.test(query.options)).map((query) => `${query.at} ${query.hook}`)).toEqual([]);
    const paged = fs.readFileSync(path.join(UI_SRC, 'hooks', 'use-paged.ts'), 'utf8');
    expect(paged).toMatch(/opts: \{ freshness: PagedFreshness;/);
    expect(paged).toContain('...live(opts.freshness)');
  });

  it('keeps the pages that show stored knowledge, session lists and backups following their marks', () => {
    const follows = (file: string, key: string, marks: string) => {
      const query = queries(path.join(UI_SRC, file)).find((q) => q.options.includes(key));
      expect({ file, key, options: query?.options.includes(marks) }).toEqual({ file, key, options: true });
    };
    follows('hooks/use-knowledge.ts', "'spore-stream'", "follows: ['knowledge', 'runs']");
    follows('hooks/use-knowledge.ts', "'plans'", "follows: ['knowledge', 'runs']");
    follows('hooks/use-sessions.ts', "'live'", 'until: liveUntil');
    follows('hooks/use-recovery.ts', "'recovery'", "follows: ['recovery']");
    follows('hooks/use-backups.ts', "'backups'", "follows: ['recovery']");
    expect(fs.readFileSync(path.join(UI_SRC, 'hooks', 'use-sessions.ts'), 'utf8')).toMatch(/freshness: \{ follows: \['sessions', 'runs'\] \},\n\s+rowKey/);
  });

  it('refreshes measures while historical measurement is building', () => {
    const kpis = fs.readFileSync(path.join(UI_SRC, 'hooks', 'use-kpis.ts'), 'utf8');
    expect(kpis).toContain("live<KpiAnswer>({ whileMoving: data => data?.state === 'building' })");
    expect(kpis).not.toMatch(/follows/);
  });

  it('mounts the heartbeat once, in the shell', () => {
    const mounts = files.filter((file) => /<LiveRefresh\b/.test(fs.readFileSync(file, 'utf8'))).map(relative);
    expect(mounts).toEqual(['routes/Shell.tsx']);
  });
});
