// Which functions of core write to the database, and whether they ask for a proof: taken from the
// code, not run, so `access/without-proof.test.ts` finds a new one by itself. For tests only.
//
// Something writes when it, or anything it names, opens a writable transaction, hands a table to
// `insert`, `update` or `delete`, or holds SQL that does. A name counts as a call wherever it
// stands, so this may take something for a writer that isn't. Something that only takes a writable
// transaction from its caller is reported too, as one that `takes` it: the test names the few that
// write nothing with it.
//
// Where it can't follow, it stops with an error instead of missing a writer: a file imported or
// exported whole under one name, a default import or export, a file loaded while the code runs, a
// file it can't find, names taken out of an object, and any statement it doesn't know.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import ts from 'typescript'

/** What opens a writable transaction: everything the write side of the db package exports as a value. */
const OPENS_WRITE: readonly string[] = ['withTenantWrite', 'withTenantsWrite']
/** Drizzle's writing calls, each with the call that follows it when it isn't a Map's or a hash's. */
const WRITE_CALLS = new Map([
  ['insert', 'values'],
  ['update', 'set'],
  ['delete', 'where'],
])
/** An `update` may give its table another name, with or without `as`. */
const WRITE_SQL =
  /\b(insert\s+into|update\s+(only\s+)?\S+(\s+(as\s+)?\S+)?\s+set|delete\s+from|merge\s+into|truncate)\b/i
/** The writable transaction those hand to their work. */
const WRITE_TX = 'WriteTx'
/** The types of a proof only `access` can make, and the one file that declares them. */
const PROOFS = new Set(['Authority', 'Can'])
const PROOFS_FILE = 'access/closed.ts'

export interface Writer {
  readonly name: string
  readonly file: string
  /** What was found: that it writes, or only that its caller hands it a writable transaction. */
  readonly by: 'writes' | 'takes'
  readonly proof: boolean
}

interface Place {
  readonly file: string
  readonly name: string
}

interface Module {
  /** What it imports from the db package, by its name here: the tables are among them. */
  readonly db: ReadonlyMap<string, string>
  /** The values a file declares at its top level, by name. */
  readonly declared: ReadonlyMap<string, ts.Node>
  /** The types it declares there, which may share a value's name. */
  readonly types: ReadonlyMap<string, ts.Node>
  /** Every way to call a function written more than once. */
  readonly overloads: ReadonlyMap<string, readonly ts.FunctionDeclaration[]>
  /** What it imports from another file of core: the local name, the file and its name there. */
  readonly imported: ReadonlyMap<string, Place>
  readonly exported: ReadonlyMap<string, Place>
  /** The files it passes on whole (`export *`). */
  readonly passedOn: readonly string[]
}

/** Reads a file's text; undefined where there is none. Tests hand in their own. */
export type ReadText = (file: string) => string | undefined

const fromDisk: ReadText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

const hasModifier = (node: ts.Node, modifier: ts.SyntaxKind) =>
  ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(({ kind }) => kind === modifier) === true

/** Whether a file loads another while it runs (`import()`), at any depth. */
const loadsLater = (node: ts.Node): boolean =>
  (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
  ts.forEachChild(node, (child) => loadsLater(child) || undefined) === true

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
function writesItself(node: ts.Node, tables: ReadonlyMap<string, string>): boolean {
  if (ts.isIdentifier(node) && OPENS_WRITE.includes(node.text)) return true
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

/**
 * A proof the caller must hand over: not optional, not one of several, with no default. `isOne`
 * tells whether a type's name stands for a proof where the function is.
 */
function asksProof(node: ts.SignatureDeclaration, isOne: (name: string) => boolean): boolean {
  const own = new Set(node.typeParameters?.map(({ name }) => name.text))
  const isProof = (type: ts.TypeNode | undefined): boolean => {
    if (type === undefined) return false
    if (ts.isTypeReferenceNode(type)) {
      const name = type.typeName.getText()
      return !own.has(name) && isOne(name)
    }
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

/** Everything that leaves core, whose files are in `src`, through `door` and writes. */
export function writersOf(src: string, door: string, read: ReadText = fromDisk): readonly Writer[] {
  const entry = `${src}${door}`
  const modules = new Map<string, Module>()

  const fileOf = (from: string, specifier: string): string | undefined => {
    if (specifier.startsWith('@restro/core')) {
      throw new Error(`${from} names core by its package: name the file`)
    }
    if (!specifier.startsWith('.')) return undefined
    const base = join(dirname(from), specifier).replaceAll('\\', '/')
    const found = [`${base}.ts`, `${base}/index.ts`].find((file) => read(file) !== undefined)
    if (found === undefined) throw new Error(`${from} names ${specifier}, which is not found`)
    return found
  }

  const moduleOf = (file: string): Module => {
    const known = modules.get(file)
    if (known !== undefined) return known
    const db = new Map<string, string>()
    const declared = new Map<string, ts.Node>()
    const types = new Map<string, ts.Node>()
    const overloads = new Map<string, ts.FunctionDeclaration[]>()
    const imported = new Map<string, Place>()
    const exported = new Map<string, Place>()
    const passedOn: string[] = []
    const source = ts.createSourceFile(file, read(file) ?? '', ts.ScriptTarget.Latest, true)
    if (loadsLater(source)) throw new Error(`${file} loads a file while it runs: import it`)
    for (const statement of source.statements) {
      if (
        ts.isExportAssignment(statement) ||
        hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
      ) {
        throw new Error(`${file} has a default export: export it by name`)
      }
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const target = fileOf(file, statement.moduleSpecifier.text)
        const ours = target !== undefined || statement.moduleSpecifier.text.startsWith('@restro/')
        if (ours && statement.importClause?.name !== undefined) {
          throw new Error(`${file} has a default import: import it by name`)
        }
        const named = statement.importClause?.namedBindings
        if (named === undefined) continue
        if (target === undefined) {
          if (!statement.moduleSpecifier.text.startsWith('@restro/db')) continue
          if (ts.isNamespaceImport(named)) throw new Error(`${file} imports the db package whole`)
          for (const { name, propertyName } of named.elements) {
            const renamed = propertyName?.getText()
            if (renamed !== undefined && OPENS_WRITE.includes(renamed))
              throw new Error(`${file} gives ${renamed} another name`)
            db.set(name.text, (propertyName ?? name).text)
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
        if (target === undefined) {
          const clause = statement.exportClause
          const passes =
            clause === undefined ||
            !ts.isNamedExports(clause) ||
            clause.elements.some(({ name, propertyName }) =>
              [...OPENS_WRITE, WRITE_TX].includes((propertyName ?? name).text),
            )
          if (passes && statement.moduleSpecifier?.getText().includes('@restro/db')) {
            throw new Error(
              `${file} passes on ${[...OPENS_WRITE, WRITE_TX].join(', ')} or the db package whole`,
            )
          }
          continue
        }
        if (statement.exportClause === undefined) passedOn.push(target)
        else if (ts.isNamedExports(statement.exportClause)) {
          for (const { name, propertyName } of statement.exportClause.elements) {
            exported.set(name.text, { file: target, name: (propertyName ?? name).text })
          }
        } else throw new Error(`${file} exports a whole file under one name: name what leaves it`)
      } else {
        const isType =
          ts.isTypeAliasDeclaration(statement) ||
          ts.isInterfaceDeclaration(statement) ||
          ts.isEnumDeclaration(statement)
        const made = ts.isVariableStatement(statement)
          ? [...statement.declarationList.declarations]
          : isType || ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
            ? [statement]
            : undefined
        if (made === undefined) {
          const start = statement.getText().split('\n')[0]
          throw new Error(`${file} has a statement this does not know: ${start}`)
        }
        for (const one of made) {
          if (one.name === undefined) continue
          if (!ts.isIdentifier(one.name)) throw new Error(`${file} takes names out of an object`)
          const name = one.name.text
          if (isType || ts.isClassDeclaration(one)) types.set(name, one)
          // An overloaded function is written several times: the one with the body comes last.
          if (!isType) declared.set(name, one)
          if (ts.isFunctionDeclaration(one)) {
            overloads.set(name, [...(overloads.get(name) ?? []), one])
          }
          if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
            exported.set(name, { file, name })
          }
        }
      }
    }
    const found = { db, declared, types, overloads, imported, exported, passedOn }
    modules.set(file, found)
    return found
  }

  /**
   * Where a name of a file is declared, as a value or as a type, through imports and the files that
   * pass it on.
   */
  const placeOf = (
    file: string,
    name: string,
    outside: boolean,
    as: 'declared' | 'types' = 'declared',
  ): Place | undefined => {
    const at = moduleOf(file)
    if (!outside && at[as].has(name)) return { file, name }
    const next = outside ? at.exported.get(name) : at.imported.get(name)
    if (next !== undefined) {
      if (next.file === file && next.name === name && at[as].has(name)) return next
      return placeOf(next.file, next.name, next.file !== file, as)
    }
    if (!outside) return undefined
    for (const passed of at.passedOn) {
      const found = placeOf(passed, name, true, as)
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
      if (writesItself(node, moduleOf(at.file).db)) return true
      for (const name of namesIn(node)) {
        const next = placeOf(at.file, name, false)
        if (next !== undefined) open.push(next)
      }
    }
    return false
  }

  /**
   * Whether a declaration names a writable transaction, by itself or through a type it names. Only
   * its reads (`Pick<WriteTx, 'select'>`) don't count.
   */
  const namesWriteTx = (start: Place, as: 'declared' | 'types', seen = new Set<string>()) => {
    const key = `${start.file} ${start.name}`
    if (seen.has(key)) return false
    seen.add(key)
    const { db, [as]: here } = moduleOf(start.file)
    const visit = (node: ts.Node): boolean => {
      if (ts.isImportTypeNode(node) && node.qualifier?.getText() === WRITE_TX) return true
      if (ts.isTypeReferenceNode(node)) {
        if (/^Pick<\w+, 'select'>$/.test(node.getText())) return false
        const name = node.typeName.getText()
        if (name === WRITE_TX || db.get(name) === WRITE_TX) return true
        const next = placeOf(start.file, name, false, 'types')
        if (next !== undefined && namesWriteTx(next, 'types', seen)) return true
      }
      return ts.forEachChild(node, (child) => visit(child) || undefined) === true
    }
    const node = here.get(start.name)
    return node !== undefined && visit(node)
  }

  const isProofIn = (file: string) => (name: string) => {
    const place = placeOf(file, name, false, 'types')
    return place?.file === `${src}${PROOFS_FILE}` && PROOFS.has(place.name)
  }

  return leaving(entry)
    .flatMap((name): Writer[] => {
      const place = placeOf(entry, name, true)
      if (place === undefined) return []
      const by = canWrite(place) ? 'writes' : namesWriteTx(place, 'declared') ? 'takes' : undefined
      if (by === undefined) return []
      const { declared, overloads } = moduleOf(place.file)
      const made = functionOf(declared.get(place.name))
      const calls = overloads.get(place.name) ?? (made === undefined ? [] : [made])
      const proof =
        calls.length > 0 && calls.every((call) => asksProof(call, isProofIn(place.file)))
      return [{ name, file: place.file, by, proof }]
    })
    .sort((a, b) => (a.file + a.name < b.file + b.name ? -1 : 1))
}
