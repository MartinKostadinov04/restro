// Every door of the web app, found in its code: the server actions, the route handlers and the
// pages. The record asks at each of them, and `doors.test.ts` fails on one it does not ask at.
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export interface Door {
  /** An action's name, `GET /api/…`, or a page's address. */
  readonly name: string
  /** Its file, from `apps/web`. */
  readonly file: string
}

const WEB = fileURLToPath(new URL('../../../', import.meta.url))

function sources(folder: 'src' | 'app'): { file: string; text: string }[] {
  return readdirSync(`${WEB}${folder}`, { recursive: true, encoding: 'utf8' })
    .map((path) => `${folder}/${path.replaceAll('\\', '/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .sort()
    .map((file) => ({ file, text: readFileSync(`${WEB}${file}`, 'utf8') }))
}

const USE_SERVER = /^\s*(?:\/\/.*\n\s*|\/\*[\s\S]*?\*\/\s*)*['"]use server['"]/
/** `'use server'` inside a function makes an action that no list of a file's exports shows. */
const INNER_USE_SERVER = /^\s+['"]use server['"]/m

/** Every function a `'use server'` file offers the browser. */
export function serverActions(): Door[] {
  return [...sources('src'), ...sources('app')].flatMap(({ file, text }) => {
    if (!USE_SERVER.test(text)) return []
    const names = [
      ...text.matchAll(/^export (?:async function|const) (\w+)/gm),
      ...text.matchAll(/^export default async function (\w+)/gm),
    ].map((match) => match[1] ?? '')
    const listed = [...text.matchAll(/^export \{([^}]*)\}/gm)].flatMap((match) =>
      (match[1] ?? '')
        .split(',')
        .map(
          (name) =>
            name
              .trim()
              .split(/\s+as\s+/)
              .at(-1) ?? '',
        )
        .filter((name) => name !== ''),
    )
    return [...names, ...listed].map((name) => ({ name, file }))
  })
}

/** Files with an action inside a component or a function, which the record could not find. */
export function hiddenActions(): string[] {
  return [...sources('src'), ...sources('app')]
    .filter(({ text }) => !USE_SERVER.test(text) && INNER_USE_SERVER.test(text))
    .map(({ file }) => file)
}

/** The address a file in `app` answers at: route groups such as `(admin)` are not in it. */
function addressOf(file: string): string {
  const parts = file.split('/').slice(1, -1)
  return `/${parts.filter((part) => !/^\(.*\)$/.test(part)).join('/')}`
}

const METHODS = 'GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS'

/** Every method of every route handler. */
export function routes(): Door[] {
  return sources('app').flatMap(({ file, text }) => {
    if (!/\/route\.tsx?$/.test(file)) return []
    const methods = [
      ...text.matchAll(
        new RegExp(`^export (?:async function|function|const) (${METHODS})\\b`, 'gm'),
      ),
      ...text.matchAll(new RegExp(`\\b\\w+ as (${METHODS})\\b`, 'g')),
    ].map((match) => match[1])
    return methods.map((method) => ({ name: `${method} ${addressOf(file)}`, file }))
  })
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
