import { describe, expect, it } from 'vitest'

import { droppedFiles } from './dropped'

const file = (name: string, type = '') => new File(['x'], name, { type })
const fileEntry = (one: File) => ({
  name: one.name,
  isDirectory: false,
  file: (done: (file: File) => void) => done(one),
})
/** A folder that gives what it holds two at a time, as a browser gives a hundred at a time. */
const folder = (name: string, entries: readonly unknown[]) => ({
  name,
  isDirectory: true,
  createReader: () => {
    let at = 0
    return {
      readEntries: (done: (part: unknown) => void) => {
        done(entries.slice(at, at + 2))
        at += 2
      },
    }
  },
})
const drop = (entries: readonly { name: string }[], files: readonly File[]) =>
  droppedFiles({
    files,
    items: entries.map((entry) => ({ kind: 'file', webkitGetAsEntry: () => entry })),
  } as unknown as DataTransfer)
const names = (files: readonly File[]) => files.map((one) => one.name)

describe('droppedFiles', () => {
  it('opens a folder and those in it, and takes only pictures and lists from them', async () => {
    const inside = [
      fileEntry(file('mojito.jpg', 'image/jpeg')),
      fileEntry(file('Thumbs.db')),
      fileEntry(file('._mojito.jpg', 'image/jpeg')),
      folder('desserts', [fileEntry(file('cake.PNG'))]),
      fileEntry(file('menu.xlsx')),
    ]
    const alone = file('notes.txt', 'text/plain')
    const found = await drop(
      [folder('pictures', inside), fileEntry(alone)],
      [file('pictures'), alone],
    )
    expect(names(found)).toEqual(['notes.txt', 'cake.PNG', 'menu.xlsx', 'mojito.jpg'])
  })

  it('looks no further once an upload is full', async () => {
    const many = Array.from({ length: 700 }, (_, at) => fileEntry(file(`${at}.jpg`)))
    expect(await drop([folder('pictures', many)], [file('pictures')])).toHaveLength(501)
  })

  it('takes files as they are where there is no folder', async () => {
    const files = [file('a.csv'), file('b.txt')]
    expect(names(await drop([], files))).toEqual(['a.csv', 'b.txt'])
    expect(names(await droppedFiles({ files } as unknown as DataTransfer))).toEqual([
      'a.csv',
      'b.txt',
    ])
  })
})
