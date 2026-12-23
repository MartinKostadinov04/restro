// @vitest-environment jsdom
// A picture file shown small (D208, #1224): a copy, never the original, its address given back.
import { render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Thumbnail } from './thumbnail'

afterEach(() => vi.restoreAllMocks())

describe('a thumbnail', () => {
  it('draws a small copy and gives its address back when it goes', async () => {
    const bitmap = { width: 160, height: 120, close: vi.fn() }
    const createImageBitmap = vi.fn(async () => bitmap)
    vi.stubGlobal('createImageBitmap', createImageBitmap)
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const copy = new Blob(['small'], { type: 'image/webp' })
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(copy))
    URL.createObjectURL = vi.fn(() => 'blob:small')
    URL.revokeObjectURL = vi.fn()

    const file = new File(['big'], 'a.png', { type: 'image/png' })
    const view = render(<Thumbnail file={file} />)
    const image = await waitFor(() => {
      const found = view.container.querySelector('img')
      expect(found).not.toBeNull()
      return found as HTMLImageElement
    })
    expect([image.getAttribute('src'), image.getAttribute('alt')]).toEqual(['blob:small', ''])
    expect(createImageBitmap).toHaveBeenCalledWith(file, {
      resizeWidth: 160,
      resizeQuality: 'medium',
    })
    expect(URL.createObjectURL).toHaveBeenCalledWith(copy)
    view.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:small')
    vi.unstubAllGlobals()
  })

  it('keeps an empty box for a file the browser cannot draw, never the original', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:big')
    const view = render(<Thumbnail file={new File(['x'], 'b.png', { type: 'image/png' })} />)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(view.container.querySelector('img')).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
})
