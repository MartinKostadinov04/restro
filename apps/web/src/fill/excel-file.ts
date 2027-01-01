// The workbook is made beside the page, in a worker: 2,000 items would otherwise hold it up. The
// worker, and the library in it, are loaded only when somebody downloads.
import type { FillList } from './rows'
import type { ExcelWords } from './write-excel'

/** What the worker is asked; it answers with the file, or with nothing when it couldn't make it. */
export interface ExcelAsked {
  readonly list: FillList
  readonly words: ExcelWords
}

export async function excelFile(list: FillList, words: ExcelWords): Promise<Blob> {
  const worker = new Worker(new URL('./write-excel.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<Blob>((resolve, reject) => {
      const failed = () => reject(new Error('no file'))
      worker.onmessage = ({ data }) => (data instanceof Blob ? resolve(data) : failed())
      // A worker that can't be loaded (offline, a new deploy) says so here.
      worker.onerror = failed
      const asked: ExcelAsked = { list, words }
      worker.postMessage(asked)
    })
  } finally {
    worker.terminate()
  }
}
