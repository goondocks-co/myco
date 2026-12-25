import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';

export interface BoundarySite {
  kind: 'prepare' | 'batch' | 'exec' | 'sql' | 'changes' | 'compile' | 'sqlite' | 'query';
  line: number;
}

/** The SQL layer owns schema and migration emission as well as application statements. */
export const INFRASTRUCTURE = new Map<string, string>([
  ['platform/bun/sqlite.ts', 'Native RelationalStore adapter'],
  ['platform/bun/vectors.ts', 'Native vector storage adapter'],
  ['platform/bun/database.ts', 'Native SQLite connection configuration'],
  ['platform/bun/snapshot.ts', 'Native reads of a database file no Deployment serves'],
  ['platform/bun/sqlite-library.ts', 'Chooses the SQLite library a connection loads'],
  ['platform/bun/server-main.ts', 'Native volume startup and schema migration'],
  ['platform/bun/store-maintenance.ts', 'Native integrity and planner maintenance adapter'],
  ['platform/cloudflare/store-maintenance.ts', 'D1 integrity and planner maintenance adapter'],
  ['platform/cloudflare/recovery-producer-object.ts', 'Recovery Durable Object coordination storage: ctx.storage.sql'],
]);

/** Only these may reach the store directly beside the adapters; everything else is a kernel definition run through commit. */
export const DB_STORE_ALLOWED = new Map<string, string>([
  ['db/kernel/statement.ts', 'Kernel: compiles every Bound'],
  ['db/kernel/commit.ts', 'Kernel: runs and reports every named batch and its guards'],
  ['db/kernel/guarded-store.ts', 'Kernel: a store decorator whose guarded batches carry their guard statements'],
  ['core/content-budget.ts', 'Store decorator: meters and refuses every prepare and batch a content operation runs'],
  ['db/migrate.ts', 'Migrations: reads the version before any step applies'],
  ['db/meta/budget-activation.ts', 'Operator path: runs generated activation steps in order'],
]);

/** A source tree the gate reads, with the configuration its types resolve through. */
export interface BoundaryProject {
  readonly root: string;
  readonly config: string;
}

const PACKAGES = fileURLToPath(new URL('../../../packages', import.meta.url));
export const SERVER: BoundaryProject = { root: join(PACKAGES, 'myco-server/src'), config: join(PACKAGES, 'myco-server/tsconfig.json') };
/** The operator's side of a Deployment: it reaches the server through declared entries and states no SQL of its own. */
export const OPERATOR: BoundaryProject = { root: join(PACKAGES, 'myco/src/server'), config: join(PACKAGES, 'myco/tsconfig.json') };

/** Provider configuration whose words read as a clause. Only this constant's literal is excused; the rest of its file is gated. */
export const CONFIGURATION_LITERAL = { file: 'wrangler-template.ts', name: 'WRANGLER_TEMPLATE' } as const;

/** Generated files that hold a document's text, whose sentences can read as a clause. Reaching the store from one still counts. */
const PROSE = new Set(['mcp/connected-skill.generated.ts']);

/** Comments and whitespace a statement may open with. */
const LEADING = String.raw`(?:\s+|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)*`;
/** The opening of a statement: its keyword in the shape SQL gives it, so a word or sentence that begins with one is prose. */
const STATEMENT_START = new RegExp(`^${LEADING}(?:` + [
  String.raw`SELECT\b\s+\S`, String.raw`INSERT\s+(?:OR\s+\w+\s+)?INTO\b`, String.raw`REPLACE\s+INTO\b`, String.raw`DELETE\s+FROM\b`,
  String.raw`UPDATE\s+(?:OR\s+\w+\s+)?(?:\S+\s+(?:AS\s+\w+\s+)?)?SET\b`,
  String.raw`WITH\s+(?:RECURSIVE\s+)?(?:\w+\s*(?:\([^)]*\)\s*)?)?AS\b`,
  String.raw`PRAGMA\s+\w+`, String.raw`CREATE\s+(?:UNIQUE\s+|VIRTUAL\s+|TEMP(?:ORARY)?\s+)*(?:TABLE|INDEX|VIEW|TRIGGER)\b`,
  String.raw`VACUUM\b\s*(?:(?:\w+\s|"[^"]*"|'[^']*'|\[[^\]]*\]|${'`[^`]*`'})\s*)?INTO\b`,
  String.raw`DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b`, String.raw`ALTER\s+TABLE\b`, String.raw`EXPLAIN\s+(?:QUERY\s+PLAN\s+)?(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b`,
].join('|') + ')', 'i');
/** A composed fragment: a bind placeholder beside an uppercase clause keyword used as a word. */
const BIND_PLACEHOLDER = /\?\d*/;
const CLAUSE_WORD = /(?<![A-Za-z0-9_])(?:AND|OR|WHERE|SET|VALUES|JOIN|FROM|ON|IN)(?![A-Za-z0-9_])/;
const FROZEN_SCHEMA = /^db\/schema-v\d+\.ts$/;
const STORE_KINDS: ReadonlySet<BoundarySite['kind']> = new Set(['prepare', 'batch', 'exec', 'query', 'sqlite']);
const BOUND_COMPILERS = new Set(['prepareBound', 'prepareClaimCompanion']);

const namesType = (checker: ts.TypeChecker, type: ts.Type, name: string): boolean => {
  const awaited = checker.getAwaitedType(type) ?? type;
  if (awaited.isUnion()) return awaited.types.some(member => namesType(checker, member, name));
  if (checker.isTupleType(awaited)) return checker.getTypeArguments(awaited as ts.TypeReference).some(member => namesType(checker, member, name));
  return awaited.getSymbol()?.name === name || awaited.aliasSymbol?.name === name;
};

/** A Bound taken apart into its text and values, which any driver can then run. */
const opensBound = (checker: ts.TypeChecker, type: ts.Type): boolean => {
  const opened = checker.getAwaitedType(type) ?? type;
  return opened.isUnion() ? opened.types.some(member => opensBound(checker, member))
    : opened.getProperty('sql') !== undefined && opened.getProperty('values') !== undefined;
};

/** A call that turns a Bound into a PreparedStatement or its text and values, under a known name or any other by its signature. */
function compilesBound(call: ts.CallExpression, checker?: ts.TypeChecker): boolean {
  const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
  if (!ts.isIdentifier(callee)) return false;
  if (BOUND_COMPILERS.has(callee.text)) return true;
  const signature = checker?.getResolvedSignature(call);
  return signature !== undefined
    && (namesType(checker!, signature.getReturnType(), 'PreparedStatement') || opensBound(checker!, signature.getReturnType()))
    && signature.parameters.some(parameter => namesType(checker!, checker!.getTypeOfSymbol(parameter), 'Bound'));
}

function storeReceiver(node: ts.Expression, checker?: ts.TypeChecker): boolean {
  if (checker !== undefined) {
    const type = checker.getTypeAtLocation(node);
    if (!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) {
      return (type.getProperty('prepare') !== undefined && type.getProperty('batch') !== undefined)
        || (type.getProperty('exec') !== undefined && (type.getProperty('query') !== undefined || type.getProperty('databaseSize') !== undefined));
    }
  }
  return /(?:^|\.)(?:db|store|source|sqlite|sql|MYCO_DB)$/.test(node.getText());
}

/** A `prepare` on a store, or on anything narrower that still answers a statement; a callback of that name is neither. */
const preparesStatement = (call: ts.CallExpression, receiver: ts.Expression, checker?: ts.TypeChecker): boolean =>
  storeReceiver(receiver, checker)
  || (checker !== undefined && namesType(checker, checker.getTypeAtLocation(call), 'PreparedStatement'));

const SQLITE_DRIVERS: ReadonlySet<string> = new Set(['bun:sqlite', 'node:sqlite']);
const namesDriver = (node: ts.Node | undefined): boolean => node !== undefined && ts.isStringLiteralLike(node) && SQLITE_DRIVERS.has(node.text);

/** Anything that brings a SQLite driver itself, not only its types: an import, a re-export, or a call naming it, as `import()` and `require` do. */
function loadsSqlite(node: ts.Node): boolean {
  if (ts.isImportDeclaration(node)) return namesDriver(node.moduleSpecifier) && !node.importClause?.isTypeOnly;
  if (ts.isExportDeclaration(node)) return namesDriver(node.moduleSpecifier) && !node.isTypeOnly;
  if (ts.isImportEqualsDeclaration(node)) return !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && namesDriver(node.moduleReference.expression);
  return ts.isCallExpression(node) && namesDriver(node.arguments[0]);
}

const HANDLE_METHODS: Readonly<Record<string, BoundarySite['kind']>> = { prepare: 'prepare', batch: 'batch', exec: 'exec', run: 'exec', query: 'query' };

/** A method the SQLite driver declares on its connection, however far the handle's own type was narrowed. */
const declaredByConnection = (callee: ts.Expression, checker?: ts.TypeChecker): boolean =>
  checker?.getSymbolAtLocation(ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : callee)
    ?.declarations?.some(({ parent: owner }) => ts.isClassDeclaration(owner) && /^Database(?:Sync)?$/.test(owner.name?.text ?? '')
      && ts.isModuleBlock(owner.parent) && namesDriver(owner.parent.parent.name)) ?? false;

/** What a call does to a store. `run` also names a statement's own method, so it counts only where the driver declares it on the connection. */
function storeCall(call: ts.CallExpression, method: string, receiver: ts.Expression, checker?: ts.TypeChecker): BoundarySite['kind'] | undefined {
  const kind = Object.hasOwn(HANDLE_METHODS, method) ? HANDLE_METHODS[method] : undefined;
  if (kind === undefined || declaredByConnection(call.expression, checker)) return kind;
  if (method === 'run') return undefined;
  return (method === 'prepare' ? preparesStatement(call, receiver, checker) : storeReceiver(receiver, checker)) ? kind : undefined;
}

const isConcatenation = (node: ts.Node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** The fixed text of a string expression, with a space where an expression supplies the rest; undefined where it fixes none. */
function fixedText(node: ts.Node): string | undefined {
  if (ts.isParenthesizedExpression(node)) return fixedText(node.expression);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => ` ${span.literal.text}`).join('');
  if (!isConcatenation(node)) return undefined;
  const left = fixedText(node.left), right = fixedText(node.right);
  return left === undefined && right === undefined ? undefined : (left ?? ' ') + (right ?? ' ');
}

const readsAsSql = (text: string): boolean => STATEMENT_START.test(text) || (BIND_PLACEHOLDER.test(text) && CLAUSE_WORD.test(text))
  || (/\bFROM\s+[A-Za-z_][A-Za-z_0-9]*\b/i.test(text) && /\bWHERE\b/i.test(text));

/** AST nodes exclude comments and distinguish SQL-producing strings from regex literals. `excused` is one literal that is not SQL. */
export function boundarySites(source: ts.SourceFile, checker?: ts.TypeChecker, excused?: ts.Node): BoundarySite[] {
  const sites: BoundarySite[] = [];
  const add = (node: ts.Node, kind: BoundarySite['kind']) => sites.push({ kind, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  /** `counted` is set below a concatenation already reported as one site, until an operand that is not its text. */
  const visit = (node: ts.Node, counted = false): void => {
    if (node === excused) return;
    if (loadsSqlite(node)) add(node, 'sqlite');
    if (ts.isCallExpression(node)) {
      if (compilesBound(node, checker)) add(node, 'compile');
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && callee.argumentExpression && ts.isStringLiteral(callee.argumentExpression) ? callee.argumentExpression.text : undefined;
      if (method !== undefined && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) {
        const kind = storeCall(node, method, callee.expression, checker);
        if (kind !== undefined) add(node, kind);
      }
    }
    const text = ts.isParenthesizedExpression(node) ? undefined : fixedText(node);
    const sql = !counted && text !== undefined && readsAsSql(text);
    if (sql) add(node, 'sql');
    const within = (counted || sql) && (isConcatenation(node) || ts.isParenthesizedExpression(node));
    ts.forEachChild(node, child => visit(child, within));
  };
  visit(source);
  return sites;
}

interface SourceProgram {
  readonly files: ReadonlyMap<string, ts.SourceFile>;
  readonly checker: ts.TypeChecker;
}

const programs = new Map<BoundaryProject, SourceProgram>();

function sourceProgram(project: BoundaryProject): SourceProgram {
  const { root, config: configPath } = project;
  const known = programs.get(project);
  if (known !== undefined) return known;
  const files = (dir: string): string[] => readdirSync(dir).sort().flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
  const paths = files(root);
  const config = ts.readConfigFile(configPath, path => readFileSync(path, 'utf8'));
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
  const program = ts.createProgram(paths, options);
  const built = {
    files: new Map(paths.map(path => [relative(root, path).split(sep).join('/'), program.getSourceFile(path)!] as const)),
    checker: program.getTypeChecker(),
  };
  programs.set(project, built);
  return built;
}

/** What the gate counts for one file: inside db/, SQL text is expected and only direct store access counts. */
export function gatedSites(key: string, sites: readonly BoundarySite[]): BoundarySite[] {
  if (INFRASTRUCTURE.has(key) || DB_STORE_ALLOWED.has(key) || FROZEN_SCHEMA.test(key)) return [];
  if (PROSE.has(key)) return sites.filter(site => site.kind !== 'sql');
  return key.startsWith('db/') ? sites.filter(site => STORE_KINDS.has(site.kind)) : [...sites];
}

/** The configuration constant's own literal, where `file` is the one that declares it and it holds no expression. */
export function configurationLiteral(key: string, file: ts.SourceFile): ts.Node | undefined {
  if (key !== CONFIGURATION_LITERAL.file) return undefined;
  const declared = file.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations])
    .find(({ name }) => ts.isIdentifier(name) && name.text === CONFIGURATION_LITERAL.name)?.initializer;
  return declared !== undefined && ts.isNoSubstitutionTemplateLiteral(declared) ? declared : undefined;
}

export function boundaryInventory(project: BoundaryProject): Map<string, BoundarySite[]> {
  const { files, checker } = sourceProgram(project);
  return new Map([...files].map(([key, file]) => {
    return [key, project === OPERATOR ? boundarySites(file, checker, configurationLiteral(key, file)) : gatedSites(key, boundarySites(file, checker))];
  }));
}

/** An allowed file that no longer reaches the store has outlived its reason. */
export function staleStoreAllowances(): string[] {
  const { files, checker } = sourceProgram(SERVER);
  return [...DB_STORE_ALLOWED.keys()].filter(key => {
    const file = files.get(key);
    return file === undefined || !boundarySites(file, checker).some(site => STORE_KINDS.has(site.kind));
  });
}

const isMeta = (node: ts.Expression): boolean => ts.isPropertyAccessExpression(node) && node.name.text === 'meta';
const boundName = (element: ts.BindingElement): string | undefined => {
  const name = element.propertyName ?? element.name;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : undefined;
};

/** A read through an alias of the metadata object resolves to the `changes` member declared under a `meta` property. */
function declaredUnderMeta(name: ts.Node, checker?: ts.TypeChecker): boolean {
  return checker?.getSymbolAtLocation(name)?.declarations?.some(declaration => {
    const owner = declaration.parent.parent;
    return owner !== undefined && ts.isPropertySignature(owner) && owner.name.getText() === 'meta';
  }) ?? false;
}

/** Every read of a statement's change count; writing a result's `meta` is not a read. */
export function changeCountSites(source: ts.SourceFile, checker?: ts.TypeChecker): BoundarySite[] {
  const sites: BoundarySite[] = [];
  const add = (node: ts.Node) => sites.push({ kind: 'changes', line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'changes' && (isMeta(node.expression) || declaredUnderMeta(node.name, checker))) add(node);
    if (ts.isElementAccessExpression(node) && isMeta(node.expression) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'changes') add(node);
    if (ts.isBindingElement(node) && boundName(node) === 'changes' && ts.isObjectBindingPattern(node.parent)) {
      const holder = node.parent.parent;
      const declared = checker?.getTypeAtLocation(node.parent).getProperty('changes')?.declarations?.some(declaration => {
        const owner = declaration.parent.parent;
        return owner !== undefined && ts.isPropertySignature(owner) && owner.name.getText() === 'meta';
      }) ?? false;
      if (declared || (ts.isBindingElement(holder) && boundName(holder) === 'meta')
        || (ts.isVariableDeclaration(holder) && holder.initializer !== undefined && isMeta(holder.initializer))) add(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/** Everything but the store adapters, which are where a change count is produced. */
export function changeCountInventory(project: BoundaryProject): Map<string, BoundarySite[]> {
  const { files, checker } = sourceProgram(project);
  return new Map([...files].filter(([key]) => !INFRASTRUCTURE.has(key)).map(([key, file]) => [key, changeCountSites(file, checker)]));
}

interface SiteWording { readonly sites: string; readonly remedy: string }

const describeSites = (sites: readonly BoundarySite[]): string => sites.map(site => `line ${site.line} (${site.kind})`).join(', ');

/** Every file holding a site, in path order, each naming its sites and the remedy. */
function siteViolations(actual: ReadonlyMap<string, readonly BoundarySite[]>, wording: (file: string) => SiteWording): string[] {
  return [...actual.keys()].sort().flatMap(file => {
    const sites = actual.get(file) ?? [];
    if (sites.length === 0) return [];
    const { sites: noun, remedy } = wording(file);
    return [`${file}: ${noun} at ${describeSites(sites)}; ${remedy}`];
  });
}

const OUTSIDE_DB: SiteWording = { sites: 'boundary sites', remedy: 'move SQL and store execution into db/' };
const INSIDE_DB: SiteWording = { sites: 'direct store calls', remedy: 'use a kernel definition and commit' };
const CHANGE_COUNTS: SiteWording = { sites: '.meta.changes reads', remedy: 'decide the outcome from a RETURNING row or an in-batch assertion' };

export const boundaryViolations = (actual: ReadonlyMap<string, readonly BoundarySite[]>): string[] =>
  siteViolations(actual, file => file.startsWith('db/') ? INSIDE_DB : OUTSIDE_DB);

export const changeCountViolations = (actual: ReadonlyMap<string, readonly BoundarySite[]>): string[] =>
  siteViolations(actual, () => CHANGE_COUNTS);
