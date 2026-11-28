// Which jobs a change needs (.github/workflows/ci.yml, job `changes`).
//
// `code` runs the full gate (lint, types, unit, integration, e2e); `docs` runs the quick docs gate.
// A file sets one or both:
//   - Markdown anywhere, and everything under .claude/, is prose: docs only.
//   - A file under docs/ that is NOT Markdown sets both. It may be test data, not prose: the unit
//     tests read docs/guides/shell-handoff/barsy-demo-snapshot.json (apps/web/src/guest/
//     load-compat.test.ts, packages/core/src/snapshot/look.test.ts), and only the code gate's
//     `unit` job runs them. Treating docs/ as docs-only let a change to that fixture skip both
//     tests and still turn `checks` green (#593).
//   - docs/guides/qr-links.md is the one Markdown file the app serves (apps/web/src/server/guides.ts,
//     read by e2e/touch-targets.spec.ts): it sets both, like a non-Markdown file under docs/.
//   - Anything else is code.
// No files at all (an empty diff) means both: when in doubt, run everything.
//
// CLI, no dependencies: file paths one per line on stdin, `code=<bool> docs=<bool>` on stdout.
//   git diff --name-only --no-renames A...B | node scripts/ci-classify.mjs

import { pathToFileURL } from 'node:url'

const QR_LINKS_GUIDE = 'docs/guides/qr-links.md'

/**
 * @param {string} file a repo-relative path with forward slashes
 * @returns {{ code: boolean, docs: boolean }}
 */
export function classifyFile(file) {
  if (file === QR_LINKS_GUIDE) return { code: true, docs: true }
  if (file.startsWith('.claude/') || file.endsWith('.md')) return { code: false, docs: true }
  // Not Markdown, so possibly data a test reads: the code gate runs too.
  if (file.startsWith('docs/')) return { code: true, docs: true }
  return { code: true, docs: false }
}

/**
 * @param {readonly string[]} files
 * @returns {{ code: boolean, docs: boolean }}
 */
export function classifyFiles(files) {
  const listed = files.filter((file) => file !== '')
  if (listed.length === 0) return { code: true, docs: true }
  let code = false
  let docs = false
  for (const file of listed) {
    const kind = classifyFile(file)
    code ||= kind.code
    docs ||= kind.docs
  }
  return { code, docs }
}

async function main() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const { code, docs } = classifyFiles(Buffer.concat(chunks).toString('utf8').split('\n'))
  console.log(`code=${code} docs=${docs}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
