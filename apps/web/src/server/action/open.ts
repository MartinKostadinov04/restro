// A door no staff permission applies to: a guest's phone, signing in, a provider's notice, a
// published file. It says why anybody may call it, in the same words `action` and `route` take
// (`./index.ts`, which makes its own through this). It imports nothing, so a door that has to stay
// clear of the staff's own code (the provider's notice route) can be made here.

/** Why anybody may call it, signed in or not. */
export interface Public {
  readonly public: string
}

const declarations = new WeakMap<object, unknown>()

/** What a made door said of itself, or undefined where it wasn't made by `action` or `route`. */
export const saidBy = (made: object): unknown => declarations.get(made)

export function declared<Made extends object>(made: Made, declaration: unknown): Made {
  declarations.set(made, declaration)
  return made
}

export function open<Made extends object>(made: Made, { public: reason }: Public): Made {
  if (reason.trim() === '') throw new Error('Write the reason why anybody may call this')
  return declared(made, { public: reason })
}

/** A route anybody may call. */
export function route<Args extends unknown[], Answer>(
  spec: Public,
  work: (...args: Args) => Answer,
): (...args: Args) => Answer {
  return open(work, spec)
}
