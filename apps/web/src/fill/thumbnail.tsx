'use client'

// A picture file shown small (D208, #1224): never the original at full size, of which 500 would
// stop a phone. A copy a few hundred pixels wide is drawn once, one file at a time, and its
// address is given back when it is no longer shown.
import { useEffect, useState } from 'react'

import { cn } from '@/lib/utils'

let drawing: Promise<unknown> = Promise.resolve()

async function smallCopy(file: File, width: number): Promise<Blob | null> {
  const bitmap = await createImageBitmap(file, { resizeWidth: width, resizeQuality: 'medium' })
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0)
  bitmap.close()
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/webp'))
}

/** The address of the small copy of `file`; undefined until it is made, or when it cannot be. */
function useSmallCopy(file: File, width: number): string | undefined {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    let gone = false
    let made: string | undefined
    drawing = drawing.then(async () => {
      if (gone) return
      try {
        const blob = await smallCopy(file, width)
        if (blob === null || gone) return
        made = URL.createObjectURL(blob)
        setUrl(made)
      } catch {
        // A file the browser cannot draw keeps its empty box.
      }
    })
    return () => {
      gone = true
      setUrl(undefined)
      if (made !== undefined) URL.revokeObjectURL(made)
    }
  }, [file, width])
  return url
}

/** Decoration beside a name that says which picture it is, so `alt` is empty. */
export function Thumbnail({
  file,
  width = 160,
  className,
}: {
  file: File
  /** The pixels the copy is wide. */
  width?: number
  className?: string
}) {
  const url = useSmallCopy(file, width)
  return url === undefined ? (
    <span aria-hidden className={cn('block bg-muted', className)} />
  ) : (
    // biome-ignore lint/performance/noImgElement: plain <img> by decision U7; a local copy of a file
    <img src={url} alt="" className={cn('block object-cover', className)} />
  )
}
