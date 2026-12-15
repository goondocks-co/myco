// @ts-nocheck
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep, posix as path } from 'node:path';
import ts from 'typescript-v6';
import { PRODUCT_ROOT } from './test-addition-rules.ts';
import { SERVER_GATES_TEST } from './pr-test-selection.ts';

const TEST_FILE = /(?:[._](?:test|spec)|\.(?:screens|browser))\.[cm]?[jt]sx?$/;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|css|sh|ps1|py|c|h|rs|sql|ts\.snippet)$/;
const READ_FILE = /^(?:readFile(?:Sync)?|createReadStream|readTextFile(?:Sync)?|file)$/;
const SCAN_FILES = /^(?:readdir(?:Sync)?|glob(?:Sync)?|filesUnder|entryFiles|closureOf|sourceProgram|cliVerbModules|boundaryInventory|staleStoreAllowances|changeCountInventory)$/;
const UNKNOWN = '<dynamic>';

function nameOf(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) return expression.argumentExpression.text;
}

function sourcePath(file: string, scan: boolean): boolean {
  const withinSource = PRODUCT_ROOT.test(file + '/') || /^scripts(?:\/|$)/.test(file);
  if (!withinSource || /(?:^|\/)(?:fixtures?|migrations?|dist|node_modules|build)\//.test(file) || /\.generated\./.test(file)) return false;
  const ext = path.extname(file);
  const alternatives = /\{([^{}]+)\}$/.exec(file)?.[1]?.split(',') ?? [];
  return SOURCE_FILE.test(file) || alternatives.some((part: any) => SOURCE_FILE.test('.' + part))
    || (scan && (!ext || ext === '.*')) || file.endsWith('/' + UNKNOWN);
}

export function sourceReads(file: string, text: string): Array<{ call: string; target: string; line: number }> {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const repoBindings = new Set<string>();
  const aliases = new Map<string, string>();
  const bindings = new Map<string, ts.Expression | undefined>();
  const calls: ts.CallExpression[] = [];
  const localWalkers = new Set<string>();
  function collect(node: ts.Node): void {
    if (ts.isImportSpecifier(node)) {
      if (node.propertyName) aliases.set(node.name.text, node.propertyName.text);
      if ((node.propertyName ?? node.name).text === 'REPO_ROOT'
        && node.parent.parent.parent.moduleSpecifier.getText(tree).includes('/import-closure.')) repoBindings.add(node.name.text);
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && node.propertyName && ts.isIdentifier(node.propertyName)) {
      aliases.set(node.name.text, node.propertyName.text);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      bindings.set(node.name.text, bindings.has(node.name.text) ? undefined : node.initializer);
    }
    if (ts.isCallExpression(node)) {
      calls.push(node);
      if (/^readdir(?:Sync)?$/.test(nameOf(node.expression) ?? '')) {
        for (let parent: ts.Node | undefined = node.parent; parent; parent = parent.parent) {
          if (!ts.isFunctionLike(parent)) continue;
          const declaration = ts.isFunctionDeclaration(parent) ? parent : parent.parent;
          const parameter = parent.parameters[0]?.name;
          const directory = node.arguments[0];
          if (parameter && ts.isIdentifier(parameter) && directory && ts.isIdentifier(directory) && parameter.text === directory.text
            && (ts.isFunctionDeclaration(declaration) || ts.isVariableDeclaration(declaration)) && declaration.name
            && ts.isIdentifier(declaration.name)) localWalkers.add(declaration.name.text);
          break;
        }
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(tree);

  // An artificial root keeps path calculations independent of the host and the test's cwd.
  const base = '/checkout';
  const here = path.join(base, path.dirname(file));
  function value(node: ts.Expression | undefined, seen: any = new Set<ts.Expression>()): string {
    if (!node || seen.has(node)) return UNKNOWN;
    const next = new Set([...seen, node]);
    const part = (element: ts.Expression | undefined) => value(element, next);
    if (ts.isStringLiteralLike(node)) return node.text.replaceAll('\\', '/');
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span: any) => part(span.expression) + span.literal.text).join('');
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return part(node.left) + part(node.right);
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
        const left = part(node.left);
        return left === UNKNOWN ? part(node.right) : left;
      }
    }
    if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) return part(node.expression);
    if (ts.isIdentifier(node)) {
      if (repoBindings.has(node.text)) return base;
      if (node.text === '__dirname') return here;
      if (node.text === '__filename') return path.join(base, file);
      return part(bindings.get(node.text));
    }
    if (ts.isPropertyAccessExpression(node) && ts.isMetaProperty(node.expression)) {
      if (node.name.text === 'url' || node.name.text === 'filename') return path.join(base, file);
      if (node.name.text === 'dir' || node.name.text === 'dirname') return here;
    }
    if (ts.isNewExpression(node) && nameOf(node.expression) === 'URL') {
      const [location, parent] = node.arguments ?? [];
      const parentPath = part(parent);
      if (parentPath.startsWith('/')) {
        const reference = part(location);
        const directory = parentPath.endsWith('/') ? parentPath : path.dirname(parentPath);
        const resolved = path.resolve(directory, reference);
        return reference.endsWith('/') || reference === '.' || reference === '..' ? resolved + '/' : resolved;
      }
    }
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression);
      if (node.expression.getText(tree) === 'process.cwd') return base;
      if (name === 'fileURLToPath') return part(node.arguments[0]);
      if (name === 'dirname') return path.dirname(part(node.arguments[0]));
      if (name === 'join') return path.join(...node.arguments.map(part));
      if (name === 'resolve') return path.resolve(base, ...node.arguments.map(part));
    }
    return UNKNOWN;
  }

  const findings: any[] = [];
  for (const node of calls) {
    const name = nameOf(node.expression);
    const call = name && (aliases.get(name) ?? name);
    if (!call) continue;
    const glob = call === 'scan' || call === 'scanSync';
    const scan = glob || SCAN_FILES.test(call) || localWalkers.has(call);
    if (!scan && !READ_FILE.test(call)) continue;
    if (call === 'file' && node.expression.getText(tree) !== 'Bun.file') continue;
    const [first, second] = node.arguments;
    const options = glob ? first : second;
    const cwd = options && ts.isObjectLiteralExpression(options)
      ? options.properties.find((prop: any): prop is ts.PropertyAssignment => ts.isPropertyAssignment(prop) && prop.name.getText(tree) === 'cwd')?.initializer
      : undefined;
    const owner = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : undefined;
    const globExpr = owner && ts.isIdentifier(owner) ? bindings.get(owner.text) : owner;
    const pattern = globExpr && ts.isNewExpression(globExpr) && nameOf(globExpr.expression) === 'Glob'
      ? globExpr.arguments?.[0] : undefined;
    const input = glob ? (pattern ?? cwd ?? first) : first;
    if (!input) continue;
    const scanBase = cwd ?? (glob && pattern && first && !ts.isObjectLiteralExpression(first) ? first : undefined);
    const paths = ts.isArrayLiteralExpression(input) ? input.elements.map((item: any) => value(item)) : [value(input)];
    for (const candidate of paths) {
      const directory = value(scanBase);
      const resolved = path.resolve(base, directory === UNKNOWN ? '' : directory, candidate);
      const target = path.relative(base, resolved);
      if (sourcePath(target, scan)) findings.push({ call, target, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1 });
    }
  }
  return findings;
}

const allowances = new Map([
  ['tests/symbionts/mcp-template-shape.test.ts readdirSync packages/myco/src/symbionts/templates', 'The walk selects mcp.json configuration templates.'],
  ['tests/symbionts/plugin-capture-recovery.test.ts readFileSync packages/myco/src/symbionts/templates/_shared/plugin-helpers.ts.snippet', 'The test transpiles and executes the snippet.'],
  ['tests/symbionts/plugin-capture-recovery.test.ts readFileSync packages/myco/src/symbionts/templates/cline/plugin.ts', 'A child process executes the template with a credential placeholder filled.'],
  ['tests/symbionts/plugin-home-agreement.test.ts readFileSync packages/myco/src/symbionts/templates/_shared/plugin-helpers.ts.snippet', 'A child process executes the snippet.'],
  ['tests/symbionts/plugin-transcript.test.ts readFileSync packages/myco/src/symbionts/templates/_shared/plugin-helpers.ts.snippet', 'A child process executes the session writer from the snippet.'],
]);

export function misplacedSourceReads(root: string): string[] {
  const pending = new Set(allowances.keys());
  const problems: any[] = [];
  const directories = new Map<string, boolean>();
  function hasSource(target: string): boolean {
    const dir = target.replace(/\/(?:<dynamic>|[^/]*[*?{}][^/]*)(?:\/.*)?$/, '');
    if (dir === target && SOURCE_FILE.test(target)) return true;
    if (directories.has(dir)) return directories.get(dir)!;
    const absolute = join(root, dir);
    // Keep unknown paths visible. An existing config file or config-only directory can be ruled out.
    const stat = statSync(absolute, { throwIfNoEntry: false });
    const hasCode = stat === undefined || (stat.isDirectory() && readdirSync(absolute, { recursive: true, withFileTypes: true }).some((entry: any) =>
      entry.isFile() && sourcePath(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'), false)));
    directories.set(dir, hasCode);
    return hasCode;
  }

  for (const entry of readdirSync(join(root, 'tests'), { recursive: true, withFileTypes: true })) {
    const absolute = join(entry.parentPath, entry.name);
    const file = relative(root, absolute).split(sep).join('/');
    if (!entry.isFile() || !TEST_FILE.test(file) || file.startsWith('tests/meta/') || file === SERVER_GATES_TEST) continue;
    for (const { call, target, line } of sourceReads(file, readFileSync(absolute, 'utf8'))) {
      if (!hasSource(target)) continue;
      const key = `${file} ${call} ${target}`;
      if (pending.delete(key)) continue;
      problems.push(`${file}:${line} ${call} reads ${target} — move the source-reading test to tests/meta.`);
    }
  }
  return [...problems, ...[...pending].map((key: any) => `Stale source-read allowance: ${key}`)].sort();
}
