// RR-86: the service worker and the manifest are the staff's. A guest's page registers no worker and
// links no manifest, so it behaves exactly as if they weren't there (rule 4, D121). The running pages
// are checked by e2e/push-control.spec.ts; this reads the sources, so a new route can't slip one in.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const WEB = fileURLToPath(new URL('../../', import.meta.url))
const REPO = join(WEB, '../..')
const MENTIONS = /serviceWorker|\/sw\.js|manifest\.webmanifest|rel=["']manifest|\bmanifest: ['"]/

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === '.next') return []
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|js|mjs)$/.test(name) && !name.includes('.test.') ? [path] : []
  })
}

const webFile = (path: string) => relative(WEB, path).replaceAll('\\', '/')

/** The files of the web app a file imports, type-only and lazy imports too; packages are not ours. */
function importsOf(file: string): string[] {
  return ts.preProcessFile(readFileSync(file, 'utf8')).importedFiles.flatMap(({ fileName }) => {
    const path = fileName.startsWith('@/')
      ? join(WEB, 'src', fileName.slice(2))
      : fileName.startsWith('.')
        ? join(dirname(file), fileName)
        : null
    if (path === null) return []
    const found = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx']
      .map((end) => `${path}${end}`)
      .find((one) => existsSync(one) && statSync(one).isFile())
    // One that isn't found would be a way the walk does not see.
    if (found === undefined) throw new Error(`${webFile(file)} imports ${fileName}: no such file`)
    return /\.(tsx?|m?js)$/.test(found) ? [found] : []
  })
}

const DEVICE_CODE = ['src/service/push-device.ts', 'src/ordering/push-control.tsx']

/** How these files reach the device code, however far down: each way as its chain of files. */
function waysToDeviceCode(from: readonly string[]): string[] {
  const chains = new Map(from.map((file) => [file, [webFile(file)]]))
  // A Map's walk reaches what is added on the way, so each file found is opened once too.
  for (const [file, chain] of chains) {
    for (const next of importsOf(file)) {
      if (!chains.has(next)) chains.set(next, [...chain, webFile(next)])
    }
  }
  return [...chains.values()]
    .filter((chain) => DEVICE_CODE.includes(chain.at(-1) ?? ''))
    .map((chain) => chain.join(' > '))
}

describe('the staff worker and manifest stay off guest pages', () => {
  it('only Tonight registers the worker, and only the admin layout links the manifest', () => {
    const found = [...sourceFiles(join(WEB, 'app')), ...sourceFiles(join(WEB, 'src'))]
      .filter((file) => MENTIONS.test(readFileSync(file, 'utf8')))
      .map(webFile)
      .sort()
    expect(found).toEqual(['app/(admin)/layout.tsx', 'src/service/push-device.ts'])
  })

  it('the shell and the templates mention neither', () => {
    const found = [
      ...sourceFiles(join(REPO, 'packages/shell')),
      ...sourceFiles(join(REPO, 'packages/faces')),
    ].filter((file) => MENTIONS.test(readFileSync(file, 'utf8')))
    expect(found).toEqual([])
  })

  it('no route file convention links a manifest from every page', () => {
    const conventions = readdirSync(join(WEB, 'app')).filter((name) => /^manifest\./.test(name))
    expect(conventions).toEqual([])
  })

  it('the guest routes sit outside the admin layout and import nothing of Tonight', () => {
    expect(existsSync(join(WEB, 'app/(admin)/m'))).toBe(false)
    expect(existsSync(join(WEB, 'app/(admin)/t'))).toBe(false)
    const guest = [
      ...sourceFiles(join(WEB, 'app/m')),
      ...sourceFiles(join(WEB, 'app/t')),
      ...sourceFiles(join(WEB, 'app/book')),
      ...sourceFiles(join(WEB, 'src/guest')),
    ]
    expect(guest.length).toBeGreaterThan(0)
    const importing = guest
      .filter((file) =>
        /from '@\/(?:tonight|ordering|service)|push-control|push-device/.test(
          readFileSync(file, 'utf8'),
        ),
      )
      .map(webFile)
    expect(importing).toEqual([])
    expect(waysToDeviceCode(guest)).toEqual([])
  })

  it('a way to the device code is found through the files between', () => {
    for (const file of DEVICE_CODE) expect(existsSync(join(WEB, file)), file).toBe(true)
    expect(waysToDeviceCode([join(WEB, 'app/login/page.tsx')])).toEqual([
      expect.stringMatching(/^app\/login\/page\.tsx > .+ > src\/service\/push-device\.ts$/),
    ])
  })

  it('only the control and the staff’s signing in and out use the device code, and only Tonight draws the control', () => {
    const users = (word: RegExp) =>
      sourceFiles(join(WEB, 'src'))
        .concat(sourceFiles(join(WEB, 'app')))
        .filter((file) => word.test(readFileSync(file, 'utf8')))
        .map(webFile)
    expect(users(/from '\.\/push-device'|service\/push-device/)).toEqual([
      'src/components/admin/passkeys-dialog.tsx',
      'src/components/admin/user-menu.tsx',
      'src/components/auth/login-form.tsx',
      'src/components/auth/pair-form.tsx',
      'src/components/auth/phone-form.tsx',
      'src/components/auth/sign-out-button.tsx',
      'src/components/auth/sign-out.ts',
      'src/ordering/push-control.tsx',
      'src/service/own-phone.ts',
    ])
    expect(users(/from '\.\/push-control'|ordering\/push-control/)).toEqual([
      'src/ordering/tonight-panel.tsx',
    ])
  })
})
