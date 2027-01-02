// What each door of the web app says of itself, read from its code: the permission it needs, or why
// anybody may call it. Read, not run, so `made.test.ts` finds a door that says nothing without
// loading the app. For tests only.
import { posix } from 'node:path'
import { ACTION_SIGN_IN, type ActionName, isPermissionKey, type PermissionKey } from '@restro/core'
import ts from 'typescript'

import { type Door, textOf } from '../access-record/doors'

export type Says =
  | {
      readonly permission: PermissionKey
      readonly act?: ActionName
      readonly alternative?: PermissionKey | readonly PermissionKey[]
      /** Asked at any one venue, not at one the input names. */
      readonly anywhere?: true
    }
  | { readonly public: string }

const WRAPPER = 'src/server/action'
const MAKERS = ['action', 'route']

/** The file an import names, from `apps/web`; a package's name stays as it is. */
function target(file: string, from: string): string {
  if (from.startsWith('@/')) return `src/${from.slice(2)}`
  return from.startsWith('.') ? posix.join(posix.dirname(file), from) : from
}

/** The names `action` and `route` go by in a file, when they are the wrapper's own. */
function makersIn(source: ts.SourceFile, file: string): Set<string> {
  const names = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue
    }
    const from = target(file, statement.moduleSpecifier.text)
    const named = statement.importClause?.namedBindings
    if (
      ![WRAPPER, `${WRAPPER}/index`, `${WRAPPER}/open`].includes(from) ||
      !named ||
      !ts.isNamedImports(named)
    ) {
      continue
    }
    for (const { name, propertyName } of named.elements) {
      if (MAKERS.includes((propertyName ?? name).text)) names.add(name.text)
    }
  }
  return names
}

/** The permissions of an `alternative`: one, or a list of them, each written out there. */
function alternativeIn(value: ts.Expression): PermissionKey | PermissionKey[] | null {
  const key = (one: ts.Expression) =>
    ts.isStringLiteralLike(one) && isPermissionKey(one.text) ? one.text : null
  if (!ts.isArrayLiteralExpression(value)) return key(value)
  const keys = value.elements.map(key)
  return keys.length > 0 && !keys.includes(null) ? (keys as PermissionKey[]) : null
}

/**
 * What the wrapper's first argument says. Only words written there count: anything else is null,
 * and so is an argument that something not written there could change.
 */
function saysIn(spec: ts.Expression | undefined): Says | null {
  if (spec === undefined || !ts.isObjectLiteralExpression(spec)) return null
  const said = new Map<string, string | null>()
  let alternative: PermissionKey | PermissionKey[] | null = null
  let anywhere = false
  for (const part of spec.properties) {
    if (part.name === undefined || ts.isComputedPropertyName(part.name)) return null
    if (ts.isPropertyAssignment(part) && ts.isIdentifier(part.name)) {
      if (part.name.text === 'alternative') alternative = alternativeIn(part.initializer)
      if (part.name.text === 'anywhere') {
        anywhere = part.initializer.kind === ts.SyntaxKind.TrueKeyword
      }
    }
    const written = ts.isPropertyAssignment(part) && ts.isStringLiteralLike(part.initializer)
    said.set(
      ts.isPrivateIdentifier(part.name) ? '' : part.name.text,
      written ? part.initializer.text : null,
    )
  }
  if (said.has('permission') === said.has('public')) return null
  if (said.has('anywhere') && !anywhere) return null
  const where = anywhere ? ({ anywhere } as const) : {}
  const permission = said.get('permission')
  if (permission && isPermissionKey(permission)) {
    // The wrapper asks an act by its name and never the second permission: no door has both.
    if (said.has('act') && said.has('alternative')) return null
    if (said.has('alternative')) {
      return alternative === null ? null : { permission, alternative, ...where }
    }
    if (!said.has('act')) return { permission, ...where }
    // A named action is one of core's, and of this very permission.
    const act = said.get('act')
    return act &&
      Object.hasOwn(ACTION_SIGN_IN, act) &&
      ACTION_SIGN_IN[act as ActionName].key === permission
      ? { permission, act: act as ActionName }
      : null
  }
  const reason = said.get('public')
  return reason?.trim() ? { public: reason } : null
}

/** What every export of a file made by the wrapper says, by name. */
export function saysInFile(file: string, text: string): ReadonlyMap<string, Says> {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const makers = makersIn(source, file)
  const found = new Map<string, Says>()
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    if (!statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) continue
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || initializer === undefined) continue
      if (!ts.isCallExpression(initializer) || !ts.isIdentifier(initializer.expression)) continue
      if (!makers.has(initializer.expression.text)) continue
      const says = saysIn(initializer.arguments[0])
      if (says !== null) found.set(name.text, says)
    }
  }
  return found
}

/** The name a door's file exports it by: a route's is its method. */
export const exportOf = ({ name }: Door): string => name.split(' ')[0] ?? name

/** What a door says of itself, or undefined where it wasn't made by the wrapper. */
export const saysOf = (door: Door): Says | undefined =>
  saysInFile(door.file, textOf(door)).get(exportOf(door))
