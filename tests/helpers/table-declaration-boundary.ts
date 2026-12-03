import ts from 'typescript-v6';
import { boundarySites } from '../myco-server/helpers/db-boundary.js';

export const isDomainTableDeclaration = (file: string): boolean =>
  /(?:^|[/\\])db[/\\][^/\\]+[/\\]table-declarations\.ts$/.test(file);

function literal(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return literal(node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements.every(literal);
  if (ts.isObjectLiteralExpression(node)) return node.properties.every(property =>
    ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name) && literal(property.initializer));
  return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)
    || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword;
}

/** Domain declarations can name tables without acquiring access to their SQL or persistence. */
export function isPlainTableDeclaration(file: string, text: string): boolean {
  if (!isDomainTableDeclaration(file)) return false;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  return source.statements.every(statement => ts.isImportDeclaration(statement)
    ? statement.importClause?.isTypeOnly === true
    : ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0
      && statement.declarationList.declarations.every(declaration =>
        ts.isIdentifier(declaration.name) && declaration.initializer !== undefined && literal(declaration.initializer)))
    && boundarySites(source).length === 0;
}
