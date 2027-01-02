// A phone made of code, for the tests of people's own phones (#1280): it makes passkeys and signs with
// them as the WebAuthn standard says a real one does, and can be told to lie about any part of it.
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto'

/** What the phone may say other than the truth. */
export interface Lies {
  /** The phone's own lock was used (true of an honest phone). */
  readonly lockUsed?: boolean
  readonly touched?: boolean
  readonly origin?: string
  readonly rpId?: string
  readonly challenge?: string
  readonly type?: string
  readonly crossOrigin?: boolean
  readonly counter?: number
  /** The phone adds a statement about itself, signed with the new key: valid, and not asked for. */
  readonly statement?: boolean
  /** The maker may copy the passkey to other devices, and has. */
  readonly copied?: boolean
  /** The account the phone names; null leaves it out. */
  readonly userHandle?: string | null
  /** The passkey whose name is sent, in place of the one that signs or the new one's own. */
  readonly id?: string
  readonly spoilSignature?: boolean
  readonly algorithm?: number
}

interface Key {
  readonly id: string
  readonly privateKey: KeyObject
  readonly userHandle: string
  counter: number
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest()

/** The start of a CBOR value: its kind and its length or number. */
function head(kind: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(kind << 5) | n])
  if (n < 256) return Buffer.from([(kind << 5) | 24, n])
  return Buffer.from([(kind << 5) | 25, n >> 8, n & 255])
}
type Cbor = number | string | Uint8Array | Map<number | string, Cbor>
function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value)
  if (typeof value === 'string') {
    const text = Buffer.from(value, 'utf8')
    return Buffer.concat([head(3, text.length), text])
  }
  if (value instanceof Map) {
    const parts = [...value].flatMap(([key, inner]) => [cbor(key), cbor(inner)])
    return Buffer.concat([head(5, value.size), ...parts])
  }
  return Buffer.concat([head(2, value.length), value])
}

/** What the server asked, as the browser gets it. */
interface Asked {
  readonly challenge: string
  readonly rp?: { readonly id?: string }
  readonly rpId?: string
  readonly user?: { readonly id: string }
}

export class SoftwarePhone {
  readonly keys: Key[] = []

  constructor(private readonly origin = 'http://localhost:3000') {}

  private clientData(type: string, asked: Asked, lies: Lies): string {
    const said = {
      type: lies.type ?? type,
      challenge: lies.challenge ?? asked.challenge,
      origin: lies.origin ?? this.origin,
      crossOrigin: lies.crossOrigin ?? false,
    }
    return b64(Buffer.from(JSON.stringify(said)))
  }

  private authData(rpId: string, counter: number, lies: Lies, attested?: Buffer): Buffer {
    const flags =
      (lies.touched === false ? 0 : 1) |
      (lies.lockUsed === false ? 0 : 4) |
      (lies.copied === true ? 8 | 16 : 0) |
      (attested === undefined ? 0 : 64)
    const count = Buffer.alloc(4)
    count.writeUInt32BE(counter)
    return Buffer.concat([
      sha256(lies.rpId ?? rpId),
      Buffer.from([flags]),
      count,
      ...(attested === undefined ? [] : [attested]),
    ])
  }

  /** `navigator.credentials.create`. */
  create(asked: Asked, lies: Lies = {}) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const { x = '', y = '' } = publicKey.export({ format: 'jwk' })
    const id = lies.id === undefined ? randomBytes(32) : Buffer.from(lies.id, 'base64url')
    const key: Key = {
      id: b64(id),
      privateKey,
      userHandle: asked.user?.id ?? '',
      counter: lies.counter ?? 0,
    }
    this.keys.push(key)
    const cose = new Map<number, Cbor>([
      [1, 2],
      [3, lies.algorithm ?? -7],
      [-1, 1],
      [-2, Buffer.from(x, 'base64url')],
      [-3, Buffer.from(y, 'base64url')],
    ])
    const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cbor(cose)])
    const authData = this.authData(asked.rp?.id ?? '', key.counter, lies, attested)
    const clientDataJSON = this.clientData('webauthn.create', asked, lies)
    const statement = new Map<string, Cbor>()
    if (lies.statement === true) {
      const signed = Buffer.concat([authData, sha256(Buffer.from(clientDataJSON, 'base64url'))])
      statement.set('alg', -7).set('sig', sign('sha256', signed, privateKey))
    }
    const attestation = new Map<string, Cbor>([
      ['fmt', lies.statement === true ? 'packed' : 'none'],
      ['attStmt', statement],
      ['authData', authData],
    ])
    return {
      id: key.id,
      rawId: key.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON,
        attestationObject: b64(cbor(attestation)),
        transports: ['internal', 'hybrid'],
      },
    }
  }

  /** `navigator.credentials.get`, with the last passkey this phone made or the one given. */
  use(asked: Asked, lies: Lies = {}, key = this.keys.at(-1)) {
    if (key === undefined) throw new Error('this phone has no passkey')
    const counter = lies.counter ?? key.counter
    const clientDataJSON = this.clientData('webauthn.get', asked, lies)
    const authenticatorData = this.authData(asked.rpId ?? '', counter, lies)
    const signed = Buffer.concat([
      authenticatorData,
      sha256(Buffer.from(clientDataJSON, 'base64url')),
    ])
    const signature = sign('sha256', signed, key.privateKey)
    if (lies.spoilSignature === true) signature[signature.length - 1] = (signature.at(-1) ?? 0) ^ 1
    const userHandle = lies.userHandle === undefined ? key.userHandle : lies.userHandle
    const id = lies.id ?? key.id
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON,
        authenticatorData: b64(authenticatorData),
        signature: b64(signature),
        ...(userHandle === null ? {} : { userHandle }),
      },
    }
  }
}
