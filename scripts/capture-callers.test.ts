import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

// The capture guard (D214 number 3, #1290). A payment can carry the fact "Restro will never charge
// this" (`payment.stop_capture`), and that is only true while every place that takes a guest's money
// asks first. This test pins those places: non-test source anywhere in the repository that calls a
// provider's `capture`, by any road, anywhere but the files below, fails it. A new place reads the
// record (or is one the record never stops) and is added here by the ticket that needs it, with its
// reason; a pattern is never removed (D67).

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const SKIPPED_DIRS = new Set(['node_modules', '.next', 'dist', 'build', 'coverage', '.turbo'])

/** Everything that captures, or takes hold of the function that does. */
const CAPTURE_CALL = new RegExp(
  [
    // `provider.capture(…)`, `provider?.capture?.(…)`, `provider.capture.bind(…)`, or the function
    // itself handed on (`const take = provider.capture`). `['capture']` as a type is not a call.
    /\??\.\s*capture\s*(?:\(|\?\.|\.\s*(?:bind|call|apply)\b|[;,)\]}\n]|$)/.source,
    // Called through a string key: `provider['capture'](…)`.
    /\[\s*['"`]capture['"`]\s*\]\s*(?:\?\.\s*)?\(/.source,
    // Taken through one: `const take = provider['capture']`. After a type's name, which starts with
    // a capital, it is a type.
    /(?:\b[a-z_$][\w$]*|[)\]])\s*(?:\?\.\s*)?\[\s*['"`]capture['"`]\s*\]/.source,
    // Taken out of the provider: `const { capture } = provider`.
    /\{[^{}]*\bcapture\b[^{}]*\}\s*=\s*[\w$.]/.source,
    // The provider's HTTP API: `…/payment_intents/<id>/capture`.
    /\/capture\b(?=['"`?])/.source,
  ].join('|'),
  'g',
)

/** Every file that may, and how many times it does. */
const CAPTURE_CALLERS: Readonly<Record<string, number>> = {
  // A payment at the table: the whole payment's capture, and each card's of a group payment.
  'apps/worker/src/jobs/payments.ts': 2,
  // A song's hold, once it was played.
  'apps/worker/src/jobs/song-holds.ts': 1,
  // A booking's prepayment, once the club confirmed. Never stopped by the record; it waits while
  // paying is stopped.
  'apps/worker/src/jobs/prepayments.ts': 1,
  // The breaker's wrapper: it passes the call on.
  'apps/worker/src/jobs/payment-breaker.ts': 1,
  // The providers' own calls. Stripe's file counts two: the one real call, and that call's name as
  // Restro's team reads it in the alert about a call refused three times (#1290). The test "the
  // second in Stripe's file is the call's name" pins which is which.
  'packages/payments/stripe/src/provider.ts': 2,
  'packages/payments/sim-pay/src/provider.ts': 1,
  // Tests only: a browser spec's harness.
  'apps/worker/src/e2e/refunds-harness.ts': 1,
}

/** Code, and not a test file. */
const isSource = (name: string) =>
  /\.(?:[cm]?[jt]s|tsx|jsx)$/.test(name) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name)

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : sourceFiles(path)
    return isSource(entry.name) ? [path] : []
  })
}

const posix = (file: string) => relative(repoRoot, file).replaceAll(sep, '/')

/** Code only: a comment may name a capture. */
const withoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const captureCalls = (text: string) => withoutComments(text).match(CAPTURE_CALL)?.length ?? 0

/** Tests only: the worker's own, and the contract suite every provider passes. */
const TEST_FOLDERS = ['apps/worker/tests/', 'packages/core/src/connectors/payment/testing/']

/** The files that capture, each with its number of calls. */
function callersIn(files: readonly { readonly path: string; readonly text: string }[]) {
  return Object.fromEntries(
    files
      .filter(({ path }) => !TEST_FOLDERS.some((folder) => path.startsWith(folder)))
      .map(({ path, text }) => [path, captureCalls(text)] as const)
      .filter(([, calls]) => calls > 0),
  )
}

/**
 * Every folder of the repository, and the files at its root. Not a folder with a dot at the root
 * (`.git`, the local database, `.claude` with other branches' whole copies of the repository).
 */
const repoFiles = () =>
  readdirSync(repoRoot, { withFileTypes: true })
    .flatMap((top) => {
      if (!top.isDirectory()) return isSource(top.name) ? [join(repoRoot, top.name)] : []
      if (top.name.startsWith('.') || SKIPPED_DIRS.has(top.name)) return []
      return sourceFiles(join(repoRoot, top.name))
    })
    .map((file) => ({ path: posix(file), text: readFileSync(file, 'utf8') }))

describe('the capture guard', () => {
  it('only the known places call a provider’s capture, each as often as it does today', () => {
    const files = repoFiles()
    expect(files.length).toBeGreaterThan(100)
    expect(callersIn(files)).toEqual(CAPTURE_CALLERS)
  })

  it.each([
    'await provider.capture({ accountRef, paymentRef, amountMinor, idempotencyKey })',
    'await provider?.capture?.({ paymentRef })',
    'await provider\n  .capture({ paymentRef })',
    'const take = kit.provider.capture',
    'const take = provider.capture.bind(provider)',
    "await provider['capture']({ paymentRef })",
    "await provider?.['capture']?.({ paymentRef })",
    "const take = provider['capture']",
    "const take = kit.providers[0]['capture'].bind(kit)",
    "const take = providerOf(kit)?.['capture']",
    'const { capture } = provider',
    'const { release, capture: take } = provider',
    'await stripe.paymentIntents.capture(ref, { amount_to_capture: 1 })',
    "await fetch('https://api.example/v1/payment_intents/' + ref + '/capture')",
  ])('a new file fails it: %s', (line) => {
    const added = { path: 'apps/worker/src/jobs/new-place.ts', text: `${line}\n` }
    expect(callersIn([added])).toEqual({ [added.path]: 1 })
    expect(callersIn([...repoFiles(), added])).not.toEqual(CAPTURE_CALLERS)
  })

  it('looks at every folder of the repository, the scripts and the root files too', () => {
    const paths = new Set(repoFiles().map((file) => file.path))
    for (const top of ['apps/', 'packages/', 'scripts/', 'docs/'])
      expect([...paths].filter((path) => path.startsWith(top)).length).toBeGreaterThan(0)
    expect(paths).toContain('vitest.config.ts')
  })

  it('a second call in a known file fails it', () => {
    const path = 'apps/worker/src/jobs/song-holds.ts'
    const files = repoFiles().map((file) =>
      file.path === path ? { path, text: `${file.text}\nawait provider.capture({})\n` } : file,
    )
    expect(callersIn(files)).not.toEqual(CAPTURE_CALLERS)
  })

  it('the second in Stripe’s file is the call’s name, never a second call', () => {
    const file = join(repoRoot, 'packages/payments/stripe/src/provider.ts')
    const text = withoutComments(readFileSync(file, 'utf8'))
    const label = "'POST /v1/payment_intents/:id/capture'"
    expect(text.split('stripe.paymentIntents.capture(').length - 1).toBe(1)
    expect(text.split(label).length - 1).toBe(1)
    // Without the name, the guard finds the one real call and nothing else.
    expect(captureCalls(text.replace(label, "''"))).toBe(1)
  })

  it('is not set off by a type, a step’s name or a comment', () => {
    const text = [
      "let outcome: Awaited<ReturnType<PaymentProvider['capture']>>",
      "const step = kit.recordStep('capture', key)",
      '// provider.capture( is called once the check passed',
      '/** see `provider.capture(…)` */',
      'later(DELAYS.capture - DELAYS.hold, next)',
    ].join('\n')
    expect(captureCalls(text)).toBe(0)
  })
})
