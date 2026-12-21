import { describe, expect, it } from 'vitest'
import { AssetStoreConfigError, assetStoreConfig } from './config'

const R2_ENV = {
  ASSET_STORE: 'r2',
  R2_ACCOUNT_ID: '0123456789abcdef',
  R2_ACCESS_KEY_ID: 'AKIAFAKEFAKEFAKE',
  R2_SECRET_ACCESS_KEY: 'not-a-real-secret-key',
  R2_BUCKET: 'restro-assets-staging',
}

describe('assetStoreConfig with a blank R2_ENDPOINT', () => {
  const endpointOf = (extra: Record<string, string>) => {
    const config = assetStoreConfig({ ...R2_ENV, ...extra })
    return config.kind === 'r2' ? config.endpoint : undefined
  }

  it.each([[undefined], [''], ['   ']])('counts %j as unset, so the default applies', (value) => {
    const extra: Record<string, string> = value === undefined ? {} : { R2_ENDPOINT: value }
    expect(endpointOf(extra)).toBe('https://0123456789abcdef.r2.cloudflarestorage.com')
  })

  it('keeps a valid https value', () => {
    expect(endpointOf({ R2_ENDPOINT: 'https://example.invalid' })).toBe('https://example.invalid')
  })

  it.each([['not a url'], ['http://example.invalid']])(
    'still refuses %j, naming the setting and never the value',
    (value) => {
      let message = ''
      try {
        assetStoreConfig({ ...R2_ENV, R2_ENDPOINT: value })
      } catch (error) {
        expect(error).toBeInstanceOf(AssetStoreConfigError)
        message = (error as Error).message
      }
      expect(message).toContain('R2_ENDPOINT')
      expect(message).not.toContain(value)
    },
  )
})
