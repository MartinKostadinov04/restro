// Which functions of core write to the database, and whether they ask for a proof: taken from the
// code, not run, so `access/without-proof.test.ts` finds a new one by itself. For tests only.
//
// Something writes when it, or anything it names, opens a writable transaction, hands a table to
// `insert`, `update` or `delete`, or holds SQL that does. A name counts as a call wherever it
// stands, so this may take something for a writer that isn't. Where it can't follow (a file imported
// or exported whole under one name, a file it can't find, a name taken out of an object), it stops
// with an error instead of missing a writer.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'

/** What opens a writable transaction: everything the write side of the db package exports as a value. */
const OPENS_WRITE = 'withTenantWrite'
/** Drizzle's writing calls, each with the call that follows it when it isn't a Map's or a hash's. */
const WRITE_CALLS = new Map([
  ['insert', 'values'],
  ['update', 'set'],
  ['delete', 'where'],
])
const WRITE_SQL =
  /\b(insert\s+into|update\s+(only\s+)?["$\w.{}]+\s+set|delete\s+from|merge\s+into|truncate)\b/i
/** The types of a proof only `access` can make. */
const PROOFS = new Set(['Authority', 'Can'])

export interface Writer {
  readonly name: string
  readonly file: string
  readonly proof: boolean
}

interface Place {
  readonly file: string
  readonly name: string
}

interface Module {
  /** The names it imports from the db package: its tables are among them. */
  readonly tables: ReadonlySet<string>
  /** What a file declares at its top level, by name. */
  readonly declared: ReadonlyMap<string, ts.Node>
  /** What it imports from another file of core: the local name, the file and its name there. */
  readonly imported: ReadonlyMap<string, Place>
  readonly exported: ReadonlyMap<string, Place>
  /** The files it passes on whole (`export *`). */
  readonly passedOn: readonly string[]
}

/** Reads a file's text; undefined where there is none. Tests hand in their own. */
export type ReadText = (file: string) => string | undefined

const fromDisk: ReadText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

const isExported = (node: ts.Statement) =>
  ts.canHaveModifiers(node) &&
  ts.getModifiers(node)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) === true

/** The names a node uses, its own children included. */
function namesIn(node: ts.Node): Set<string> {
  const names = new Set<string>()
  const visit = (at: ts.Node): void => {
    if (ts.isIdentifier(at)) names.add(at.text)
    ts.forEachChild(at, visit)
  }
  visit(node)
  return names
}

/** Whether a declaration writes by itself, apart from what it calls. */
function writesItself(node: ts.Node, tables: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node) && node.text === OPENS_WRITE) return true
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const follows = WRITE_CALLS.get(node.expression.name.text)
    const [table] = node.arguments
    const next = node.parent
    if (follows !== undefined && table !== undefined) {
      if (ts.isIdentifier(table) && tables.has(table.text)) return true
      if (ts.isPropertyAccessExpression(next) && next.name.text === follows) return true
    }
  }
  if (
    (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) &&
    WRITE_SQL.test(node.getText())
  ) {
    return true
  }
  return ts.forEachChild(node, (child) => writesItself(child, tables) || undefined) === true
}

/** The function a declaration makes. */
function functionOf(node: ts.Node | undefined): ts.SignatureDeclaration | undefined {
  if (node === undefined) return undefined
  if (ts.isFunctionDeclaration(node)) return node
  if (!ts.isVariableDeclaration(node) || node.initializer === undefined) return undefined
  const made = node.initializer
  if (ts.isArrowFunction(made) || ts.isFunctionExpression(made)) return made
  return undefined
}

/** A proof the caller must hand over: not optional, not one of several, with no default. */
function asksProof(node: ts.SignatureDeclaration): boolean {
  const isProof = (type: ts.TypeNode | undefined): boolean => {
    if (type === undefined) return false
    if (ts.isTypeReferenceNode(type)) return PROOFS.has(type.typeName.getText())
    if (ts.isIntersectionTypeNode(type)) return type.types.some(isProof)
    if (!ts.isTypeLiteralNode(type)) return false
    return type.members.some(
      (member) =>
        ts.isPropertySignature(member) &&
        member.questionToken === undefined &&
        isProof(member.type),
    )
  }
  return node.parameters.some(
    ({ type, questionToken, initializer }) =>
      questionToken === undefined && initializer === undefined && isProof(type),
  )
}

/** Everything that leaves core through `entry` and writes. */
export function writersOf(entry: string, read: ReadText = fromDisk): readonly Writer[] {
  const modules = new Map<string, Module>()

  const fileOf = (from: string, specifier: string): string | undefined => {
    if (!specifier.startsWith('.')) return undefined
    const base = join(dirname(from), specifier).replaceAll('\\', '/')
    const found = [`${base}.ts`, `${base}/index.ts`].find((file) => read(file) !== undefined)
    if (found === undefined) throw new Error(`${from} names ${specifier}, which is not found`)
    return found
  }

  const moduleOf = (file: string): Module => {
    const known = modules.get(file)
    if (known !== undefined) return known
    const tables = new Set<string>()
    const declared = new Map<string, ts.Node>()
    const imported = new Map<string, Place>()
    const exported = new Map<string, Place>()
    const passedOn: string[] = []
    const source = ts.createSourceFile(file, read(file) ?? '', ts.ScriptTarget.Latest, true)
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const target = fileOf(file, statement.moduleSpecifier.text)
        const named = statement.importClause?.namedBindings
        if (named === undefined) continue
        if (target === undefined) {
          if (!statement.moduleSpecifier.text.startsWith('@restro/db')) continue
          if (ts.isNamespaceImport(named)) throw new Error(`${file} imports the db package whole`)
          for (const { name, propertyName } of named.elements) {
            if (propertyName?.getText() === OPENS_WRITE)
              throw new Error(`${file} gives ${OPENS_WRITE} another name`)
            tables.add(name.text)
          }
          continue
        }
        if (ts.isNamespaceImport(named))
          throw new Error(`${file} imports a whole file: name what it uses`)
        for (const { name, propertyName } of named.elements) {
          imported.set(name.text, { file: target, name: (propertyName ?? name).text })
        }
      } else if (ts.isExportDeclaration(statement)) {
        const target =
          statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
            ? fileOf(file, statement.moduleSpecifier.text)
            : file
        if (target === undefined) continue
        if (statement.exportClause === undefined) passedOn.push(target)
        else if (ts.isNamedExports(statement.exportClause)) {
          for (const { name, propertyName } of statement.exportClause.elements) {
            exported.set(name.text, { file: target, name: (propertyName ?? name).text })
          }
        } else throw new Error(`${file} exports a whole file under one name: name what leaves it`)
      } else {
        const made = ts.isVariableStatement(statement)
          ? [...statement.declarationList.declarations]
          : ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
            ? [statement]
            : []
        for (const one of made) {
          if (one.name === undefined) continue
          if (!ts.isIdentifier(one.name)) {
            if (isExported(statement)) throw new Error(`${file} exports names out of an object`)
            continue
          }
          // An overloaded function is written several times: the one with the body comes last.
          declared.set(one.name.text, one)
          if (isExported(statement)) exported.set(one.name.text, { file, name: one.name.text })
        }
      }
    }
    const found = { tables, declared, imported, exported, passedOn }
    modules.set(file, found)
    return found
  }

  /** Where a name of a file is declared, through imports and the files that pass it on. */
  const placeOf = (file: string, name: string, outside: boolean): Place | undefined => {
    const at = moduleOf(file)
    if (!outside && at.declared.has(name)) return { file, name }
    const next = outside ? at.exported.get(name) : at.imported.get(name)
    if (next !== undefined) {
      if (next.file === file && next.name === name && at.declared.has(name)) return next
      return placeOf(next.file, next.name, next.file !== file)
    }
    if (!outside) return undefined
    for (const passed of at.passedOn) {
      const found = placeOf(passed, name, true)
      if (found !== undefined) return found
    }
    return undefined
  }

  /** Every name that leaves a file. */
  const leaving = (file: string): string[] => {
    const { exported, passedOn } = moduleOf(file)
    return [...new Set([...exported.keys(), ...passedOn.flatMap(leaving)])]
  }

  const canWrite = (start: Place): boolean => {
    const seen = new Set<string>()
    const open = [start]
    for (let at = open.pop(); at !== undefined; at = open.pop()) {
      const key = `${at.file} ${at.name}`
      if (seen.has(key)) continue
      seen.add(key)
      const node = moduleOf(at.file).declared.get(at.name)
      if (node === undefined) continue
      if (writesItself(node, moduleOf(at.file).tables)) return true
      for (const name of namesIn(node)) {
        const next = placeOf(at.file, name, false)
        if (next !== undefined) open.push(next)
      }
    }
    return false
  }

  return leaving(entry)
    .flatMap((name) => {
      const place = placeOf(entry, name, true)
      if (place === undefined) return []
      if (!canWrite(place)) return []
      const made = functionOf(moduleOf(place.file).declared.get(place.name))
      return [{ name, file: place.file, proof: made !== undefined && asksProof(made) }]
    })
    .sort((a, b) => (a.file + a.name < b.file + b.name ? -1 : 1))
}
