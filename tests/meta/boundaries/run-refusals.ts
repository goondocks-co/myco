import { readFileSync } from 'node:fs';
import ts from 'typescript-v6';

/**
 * Every refusal a run tool can answer comes from the helper that says what was refused, what was found and the next
 * call. The gate follows each registered handler through the helpers and port operations whose result it returns.
 */
const root = new URL('../../../packages/myco-server/src/', import.meta.url);
export const registryFile = 'mcp/run-surface.ts';
export type Load = (file: string) => string;
export const read: Load = file => readFileSync(new URL(file, root), 'utf8');
const parse = (file: string, source: string) => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);

const unwrap = (node: ts.Expression): ts.Expression => ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isParenthesizedExpression(node)
  || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node;

/** The refusals a source words for itself: a call of the bare failure helper, or an object whose `ok` is not plainly true. */
export function bypasses(source: string, inspected?: ts.Node): string[] {
  const file = parse('run.ts', source), failures = new Set(['failure']), violations: string[] = [];
  const declarations = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'failure') failures.add(node.name.text);
    ts.forEachChild(node, declarations);
  };
  declarations(file);
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && failures.has(node.expression.getText(file))) violations.push('failure call');
    if (ts.isObjectLiteralExpression(node) && node.properties.some(property => ts.isShorthandPropertyAssignment(property) && property.name.text === 'ok'
      || ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === 'ok'
        && unwrap(property.initializer).kind !== ts.SyntaxKind.TrueKeyword)) violations.push('inline refusal');
    ts.forEachChild(node, visit);
  };
  // Nodes inspected from another parse use the same source offsets.
  visit(inspected ?? file);
  return violations;
}

interface SourceModule {
  parsed: ts.SourceFile;
  imports: Map<string, { file: string; name: string }>;
  functions: Map<string, ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration>;
}

function moduleOf(path: string, load: Load): SourceModule {
  const parsed = parse(path, load(path)), imports: SourceModule['imports'] = new Map(), functions: SourceModule['functions'] = new Map();
  for (const statement of parsed.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith('.')
      && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
      const file = new URL(statement.moduleSpecifier.text, new URL(path, root)).pathname.slice(root.pathname.length).replace(/\.js$/, '.ts');
      for (const { name, propertyName } of statement.importClause.namedBindings.elements) imports.set(name.text, { file, name: (propertyName ?? name).text });
    }
    if (ts.isFunctionDeclaration(statement) && statement.name) functions.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) for (const { name, initializer } of statement.declarationList.declarations) {
      if (initializer && ts.isIdentifier(name) && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) functions.set(name.text, initializer);
      // A port's operations, as `<port>.<operation>`.
      if (initializer && ts.isObjectLiteralExpression(initializer)) for (const port of initializer.properties) {
        if (!port.name) continue;
        const named = port.name.getText(parsed);
        const operations = (node: ts.Node) => {
          const held = ts.isPropertyAssignment(node) ? node.initializer : node;
          if ((ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) && (ts.isArrowFunction(held) || ts.isMethodDeclaration(held)))
            functions.set(`${named}.${node.name.getText(parsed)}`, held);
          ts.forEachChild(node, operations);
        };
        ts.forEachChild(port, operations);
      }
    }
  }
  return { parsed, imports, functions };
}

/** The registered handlers, and by file every function whose result one of them returns. */
export function refusalScope(load: Load) {
  const modules = new Map<string, SourceModule>();
  const held = (path: string) => modules.get(path) ?? modules.set(path, moduleOf(path, load)).get(path)!;
  const registry = held(registryFile), handlers = new Set<string>(), handlerNames = new Set<string>(), queue: { file: string; name: string }[] = [];
  const roots = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'runOperation') {
      const handler = node.arguments[0], found = handler && ts.isIdentifier(handler) ? registry.imports.get(handler.text) : undefined;
      if (!found) throw new Error('Run registry handlers must resolve to imported functions.');
      handlers.add(found.file); handlerNames.add(found.name); queue.push(found);
    }
    ts.forEachChild(node, roots);
  };
  roots(registry.parsed.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations])
    .find(({ name }) => ts.isIdentifier(name) && name.text === 'RUN_TOOL_REGISTRY')!);
  const helpers = new Map<string, Set<string>>();
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { file, name } = next;
    if (helpers.get(file)?.has(name) || file === 'core/run-tool-contract.ts') continue;
    helpers.set(file, (helpers.get(file) ?? new Set<string>()).add(name));
    const module = held(file), fn = module.functions.get(name);
    if (!fn) throw new Error(`Unresolved run refusal helper ${file}:${name}`);
    const values = new Map<string, ts.Expression[]>(), traced = new Set<string>();
    const gather = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) values.set(node.name.text, [...values.get(node.name.text) ?? [], node.initializer]);
      ts.forEachChild(node, gather);
    };
    gather(fn);
    // A handler's second parameter is the port its type names; a refusal one of its operations answers is the handler's own.
    const port = fn.parameters[1], type = port?.type;
    const ported = type && ts.isTypeReferenceNode(type) && type.typeArguments?.[0] && ts.isLiteralTypeNode(type.typeArguments[0])
      ? { file: module.imports.get(type.typeName.getText(module.parsed))!.file, name: type.typeArguments[0].getText(module.parsed).slice(1, -1) } : null;
    const forward = (raw: ts.Expression): void => {
      const node = unwrap(raw);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const called = node.expression.text;
        if (module.imports.has(called)) queue.push(module.imports.get(called)!);
        else if (module.functions.has(called)) queue.push({ file, name: called });
      } else if (ported && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText(module.parsed) === port!.name.getText(module.parsed)) queue.push({ file: ported.file, name: `${ported.name}.${node.expression.name.text}` });
      else if (ts.isIdentifier(node) && !traced.has(node.text)) { traced.add(node.text); values.get(node.text)?.forEach(forward); }
      else if (ts.isAwaitExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) forward(node.expression);
      else if (ts.isConditionalExpression(node)) { forward(node.whenTrue); forward(node.whenFalse); }
      else if (ts.isObjectLiteralExpression(node)) for (const property of node.properties) if (ts.isSpreadAssignment(property)) forward(property.expression);
    };
    if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) forward(fn.body);
    const returns = (node: ts.Node) => {
      if (ts.isReturnStatement(node) && node.expression) forward(node.expression);
      ts.forEachChild(node, returns);
    };
    returns(fn);
  }
  return { handlers, handlerNames, helpers };
}

/** The bypasses in each file of that scope: a handler's file whole, another file only in the functions a handler reaches. */
export function scopedBypasses(load: Load): Map<string, string[]> {
  const { handlers, helpers } = refusalScope(load);
  return new Map([...helpers].map(([file, names]) => {
    const source = load(file);
    // An operation is a member of its map, so its body has no top-level name to look up.
    if (handlers.has(file) || [...names].some(name => name.includes('.'))) return [file, bypasses(source)];
    const reached = parse(file, source).statements.flatMap((statement): ts.Node[] => ts.isFunctionDeclaration(statement) ? [statement]
      : ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
      .filter(node => { const { name } = node as ts.FunctionDeclaration; return name && ts.isIdentifier(name) && names.has(name.text); });
    return [file, reached.flatMap(node => bypasses(source, node))];
  }));
}

/** What a module's function calls, and the functions the module exports. */
export function callsAndExports(file: string, name: string): { body: string; calls: string[]; exported: string[] } {
  const parsed = parse(file, read(file)), functions = parsed.statements.filter(ts.isFunctionDeclaration), calls: string[] = [];
  const found = functions.find(node => node.name?.text === name)!;
  const visit = (node: ts.Node) => { if (ts.isCallExpression(node)) calls.push(node.expression.getText(parsed)); ts.forEachChild(node, visit); };
  visit(found);
  return { body: found.getText(parsed), calls, exported: functions.filter(node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)).map(node => node.name!.text) };
}

/** The names a file imports. */
export const importedNames = (file: string): string[] => [...moduleOf(file, read).imports.values()].map(({ name }) => name);
