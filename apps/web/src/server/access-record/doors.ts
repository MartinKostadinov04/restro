// Every door of the web app, found in its code: the server actions, the route handlers and the
// pages. The record asks at each of them, and `doors.test.ts` fails on one it does not ask at, or
// that stands in a file not read here.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

export interface Door {
  /** An action's name, `GET /api/…`, or a page's address. */
  readonly name: string
  /** Its file, from `apps/web`. */
  readonly file: string
}

const WEB = fileURLToPath(new URL('../../../', import.meta.url))
const ROOT = fileURLToPath(new URL('../../../../../', import.meta.url))

function sources(folder: 'src' | 'app'): { file: string; text: string }[] {
  return readdirSync(`${WEB}${folder}`, { recursive: true, encoding: 'utf8' })
    .map((path) => `${folder}/${path.replaceAll('\\', '/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .sort()
    .map((file) => ({ file, text: readFileSync(`${WEB}${file}`, 'utf8') }))
}

/** A door's file, as it stands. */
export const textOf = ({ file }: Door): string => readFileSync(`${WEB}${file}`, 'utf8')

const USE_SERVER = /['"]use server['"]/

const parsed = (file: string, text: string) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)

/** Whether a file or a function says `'use server'`: alone, or among its other directives. */
function saysUseServer(statements: readonly ts.Statement[]): boolean {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break
    if (statement.expression.text === 'use server') return true
  }
  return false
}

/** The names a variable gives, taken apart or not. */
function namesIn(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text]
  return name.elements.flatMap((part) => (ts.isBindingElement(part) ? namesIn(part.name) : []))
}

/** Every value a file exports, by name. A type is not one. */
export function exportsOf(file: string, text: string): string[] {
  return parsed(file, text).statements.flatMap((statement) => {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) return []
      const clause = statement.exportClause
      if (clause === undefined || !ts.isNamedExports(clause)) {
        throw new Error(`${file}: name each export, so the record of access can ask at it`)
      }
      return clause.elements.filter((one) => !one.isTypeOnly).map((one) => one.name.text)
    }
    if (ts.isExportAssignment(statement)) return ['default']
    const modifiers = ts.canHaveModifiers(statement) ? (ts.getModifiers(statement) ?? []) : []
    if (!modifiers.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) return []
    if (ts.isFunctionDeclaration(statement)) return [statement.name?.text ?? 'default']
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(({ name }) => namesIn(name))
    }
    return []
  })
}

/** Whether every export of a file is a server action. */
export const isServerActions = (file: string, text: string): boolean =>
  USE_SERVER.test(text) && saysUseServer(parsed(file, text).statements)

/** Every function a `'use server'` file offers the browser. */
export function serverActions(): Door[] {
  return [...sources('src'), ...sources('app')].flatMap(({ file, text }) =>
    isServerActions(file, text) ? exportsOf(file, text).map((name) => ({ name, file })) : [],
  )
}

/** Whether `'use server'` stands inside a function: an action that no export of the file shows. */
export function hidesAction(file: string, text: string): boolean {
  const within = (node: ts.Node): boolean =>
    (ts.isBlock(node) && saysUseServer(node.statements)) ||
    ts.forEachChild(node, (child) => within(child) || undefined) === true
  return USE_SERVER.test(text) && within(parsed(file, text))
}

/** Files with an action inside a component or a function, which the record could not find. */
export function hiddenActions(): string[] {
  return [...sources('src'), ...sources('app')]
    .filter(({ file, text }) => hidesAction(file, text))
    .map(({ file }) => file)
}

const CODE = /\.[cm]?[jt]sx?$/

/**
 * Whether a file has a door that nothing here finds: a route, page or layout of the web app that is
 * not TypeScript, or a server action in such a file or in a package.
 */
export function isOutOfReach(file: string, text: string): boolean {
  const inPackage = file.startsWith('packages/')
  if (!CODE.test(file) || (!inPackage && /\.tsx?$/.test(file))) return false
  if (/^app\/(?:.*\/)?(?:route|page|layout)\.\w+$/.test(file)) return true
  return isServerActions(file, text) || hidesAction(file, text)
}

/** Every file of code in a folder and the folders in it, but not what is installed or built there. */
function codeIn(root: string, folder: string): string[] {
  return readdirSync(`${root}${folder}`, { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`
    if (entry.isDirectory()) {
      return ['node_modules', 'dist'].includes(entry.name) ? [] : codeIn(root, path)
    }
    return CODE.test(entry.name) ? [path] : []
  })
}

/** The files with a door out of reach. A server action belongs in a TypeScript file of the web app. */
export function doorsOutOfReach(): string[] {
  const found = (root: string, folder: string) =>
    codeIn(root, folder).filter((file) =>
      isOutOfReach(file, readFileSync(`${root}${file}`, 'utf8')),
    )
  return [...found(WEB, 'src'), ...found(WEB, 'app'), ...found(ROOT, 'packages')]
}

/** The address a file in `app` answers at: route groups such as `(admin)` are not in it. */
function addressOf(file: string): string {
  const parts = file.split('/').slice(1, -1)
  return `/${parts.filter((part) => !/^\(.*\)$/.test(part)).join('/')}`
}

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

/** Every method of every route handler. */
export function routes(): Door[] {
  return sources('app').flatMap(({ file, text }) =>
    /\/route\.tsx?$/.test(file)
      ? exportsOf(file, text)
          .filter((name) => METHODS.includes(name))
          .map((method) => ({ name: `${method} ${addressOf(file)}`, file }))
      : [],
  )
}

/** Every page, and every layout that decides something for the pages in it. */
export function pages(): Door[] {
  return sources('app').flatMap(({ file, text }) => {
    if (/\/page\.tsx$/.test(file)) return [{ name: addressOf(file), file }]
    if (/\/layout\.tsx$/.test(file) && /requireTenant|getAccess|requireAccess/.test(text)) {
      const name = file.split('/').slice(1, -1).join('/').replace(/[()]/g, '')
      return [{ name: `the frame of ${name}`, file }]
    }
    return []
  })
}
