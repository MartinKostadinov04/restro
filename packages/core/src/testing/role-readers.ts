// Where a file reads what a role holds as it is stored: taken from the syntax, not run, so
// `service/roles-held.test.ts` finds a new reader by itself. For tests only.
//
// It follows the table `roles` of the db package under the name a file imports it by, and every use
// of it must be one that can't bring the permissions along: another column, or a place in a query that
// names what it selects or returns. Anything else is reported, known or not. In SQL written as text it
// looks for the table together with its permissions or a `*`.
import ts from 'typescript'

/** Where a query names a table without choosing what it reads of it. */
const TABLE_CALLS = new Set([
  'from',
  'innerJoin',
  'leftJoin',
  'rightJoin',
  'fullJoin',
  'insert',
  'update',
  'delete',
])
const SQL_ROLES = /\b(from|join|update|into)\s+(only\s+)?("?restro"?\.)?"?roles\b/i
const SQL_PERMISSIONS = /\bpermissions\b|(?<!count\()\*/i

const calledName = (node: ts.Node): string | undefined =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text
    : undefined

/** The calls of one query, `a.select(…).from(…)`, whichever of them it starts from. */
function callsOfQuery(call: ts.CallExpression): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  let at: ts.Node = call
  while (ts.isPropertyAccessExpression(at.parent) && ts.isCallExpression(at.parent.parent)) {
    at = at.parent.parent
  }
  while (ts.isCallExpression(at) && ts.isPropertyAccessExpression(at.expression)) {
    calls.push(at)
    at = at.expression.expression
  }
  return calls
}

/** Whether a query that names the table says itself which columns it wants. */
function namesItsColumns(call: ts.CallExpression): boolean {
  const calls = callsOfQuery(call)
  const reads = calls.filter((at) =>
    /^(select|selectDistinct|returning)$/.test(calledName(at) ?? ''),
  )
  const writes = calls.some((at) => /^(insert|update|delete)$/.test(calledName(at) ?? ''))
  return (writes || reads.length > 0) && reads.every((at) => at.arguments.length > 0)
}

/** Whether a use of the table can't bring its permissions along. */
function isHarmless(use: ts.Node): boolean {
  const { parent } = use
  if (ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent)) return true
  if (ts.isPropertyAccessExpression(parent)) return parent.name.text !== 'permissions'
  return (
    ts.isCallExpression(parent) &&
    TABLE_CALLS.has(calledName(parent) ?? '') &&
    parent.arguments[0] === use &&
    namesItsColumns(parent)
  )
}

/** Whether an identifier only names a member or a key, or is the import itself. */
const isOnlyAName = (node: ts.Identifier): boolean => {
  const { parent } = node
  return (
    ((ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignature(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node) ||
    ts.isImportSpecifier(parent)
  )
}

const declares = (name: ts.BindingName, wanted: string): boolean =>
  ts.isIdentifier(name)
    ? name.text === wanted
    : name.elements.some((at) => ts.isBindingElement(at) && declares(at.name, wanted))

/** Whether a parameter or a variable of a function around it has taken the name over. */
function isSomethingElse(node: ts.Identifier): boolean {
  for (let at: ts.Node = node.parent; !ts.isSourceFile(at); at = at.parent) {
    const names = ts.isFunctionLike(at)
      ? at.parameters.map(({ name }) => name)
      : ts.isBlock(at)
        ? at.statements
            .filter(ts.isVariableStatement)
            .flatMap(({ declarationList }) => declarationList.declarations.map(({ name }) => name))
        : []
    if (names.some((name) => declares(name, node.text))) return true
  }
  return false
}

const isDb = (at: ts.Expression | undefined): boolean =>
  at !== undefined && ts.isStringLiteral(at) && /^@restro\/db\b/.test(at.text)

/** The lines of a file that may read a role's permissions as they are stored. */
export function storedRoleReads(text: string, file = 'file.tsx'): number[] {
  // Most files speak of neither, and reading the syntax of them all takes seconds.
  if (!/\broles\b|@restro\/db/.test(text)) return []
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const tables = new Set<string>()
  const wholes = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !isDb(statement.moduleSpecifier)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined) continue
    if (ts.isNamespaceImport(bindings)) wholes.add(bindings.name.text)
    else {
      for (const { name, propertyName } of bindings.elements) {
        if ((propertyName ?? name).text === 'roles') tables.add(name.text)
      }
    }
  }

  const isTable = (node: ts.Node): boolean =>
    ts.isIdentifier(node)
      ? tables.has(node.text) && !isOnlyAName(node) && !isSomethingElse(node)
      : ts.isPropertyAccessExpression(node) &&
        node.name.text === 'roles' &&
        ts.isIdentifier(node.expression) &&
        wholes.has(node.expression.text)
  /** Drizzle's own way to read a table whole: `tx.query.roles`. */
  const isQueryByName = (node: ts.Node): boolean =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'roles' &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'query'
  const isSql = (node: ts.Node): boolean => {
    if (!ts.isStringLiteralLike(node) && !ts.isTemplateExpression(node)) return false
    const written = node.getText(source)
    return SQL_ROLES.test(written) && SQL_PERMISSIONS.test(written)
  }
  const passesOn = (node: ts.Node): boolean =>
    ts.isExportDeclaration(node) &&
    isDb(node.moduleSpecifier) &&
    (node.exportClause === undefined ||
      ts.isNamespaceExport(node.exportClause) ||
      node.exportClause.elements.some((at) => (at.propertyName ?? at.name).text === 'roles'))

  const lines = new Set<number>()
  const visit = (node: ts.Node): void => {
    if (
      (isTable(node) && !isHarmless(node)) ||
      isQueryByName(node) ||
      isSql(node) ||
      passesOn(node)
    ) {
      lines.add(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...lines].sort((a, b) => a - b)
}
