// What a page shows somebody, without a browser: the page's own function is called, every async
// server component in what it returns is called too, and two things are kept. Which components were
// drawn, and which rights they were handed (`canManage`, `screens`…). What a component then draws in
// the browser from those rights is not in the record.
interface Element {
  readonly type: unknown
  readonly props: Record<string, unknown>
}

/** A prop that says what somebody may do or see. */
const RIGHT =
  /^(can|may|is|has|shows?|offers?|staff|songs)[A-Z]|^(can|rights|screens|sections|offer|modules|canManage|organizationSettings|testCatalogue|reservations|venueRole|may|held|shown)$/

const isElement = (value: unknown): value is Element =>
  typeof value === 'object' && value !== null && '$$typeof' in value && 'props' in value

function nameOf(type: unknown): string | null {
  if (typeof type === 'function') return type.name || null
  if (typeof type !== 'object' || type === null) return null
  const { displayName, render, type: inner } = type as Record<string, unknown>
  if (typeof displayName === 'string') return displayName
  return nameOf(render ?? inner)
}

/** Everything `drawn` shows, as `{ 'Component': true, 'Component.canManage': false }`. */
export async function shownIn(drawn: unknown): Promise<Record<string, unknown>> {
  const shown: Record<string, unknown> = {}
  const note = (key: string, value: unknown) => {
    // Drawn more than once with different rights: what any of them allows.
    if (value === false && shown[key] === true) return
    shown[key] = value
  }
  const rightsIn = (value: unknown, path: string, depth: number) => {
    if (depth > 4 || typeof value !== 'object' || value === null || isElement(value)) return
    if (Array.isArray(value)) {
      for (const entry of value) rightsIn(entry, path, depth + 1)
      return
    }
    for (const [key, raw] of Object.entries(value)) {
      // A set of what is held reads like a list of it.
      const entry = raw instanceof Set ? [...raw] : raw
      if (!RIGHT.test(key)) rightsIn(entry, `${path}.${key}`, depth + 1)
      else if (typeof entry === 'boolean') note(`${path}.${key}`, entry)
      else if (Array.isArray(entry) && entry.every((one) => typeof one === 'string')) {
        for (const one of entry) note(`${path}.${key}.${one}`, true)
      } else if (typeof entry === 'object' && entry !== null && !isElement(entry)) {
        for (const [right, held] of Object.entries(entry)) {
          if (typeof held === 'boolean') note(`${path}.${key}.${right}`, held)
        }
        rightsIn(entry, `${path}.${key}`, depth + 1)
      }
    }
  }
  const walk = async (node: unknown): Promise<void> => {
    if (Array.isArray(node)) {
      for (const one of node) await walk(one)
      return
    }
    if (!isElement(node)) return
    const name = nameOf(node.type)
    if (name !== null) {
      note(name, true)
      rightsIn(node.props, name, 0)
    }
    if (typeof node.type === 'function' && node.type.constructor.name === 'AsyncFunction') {
      await walk(await (node.type as (props: unknown) => Promise<unknown>)(node.props))
    }
    for (const prop of Object.values(node.props)) await walk(prop)
  }
  await walk(drawn)
  return shown
}
