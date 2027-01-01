// Makes the workbook of `./excel-file` off the page.
import type { ExcelAsked } from './excel-file'
import { writeFillExcel } from './write-excel'

self.onmessage = async ({ data }: MessageEvent<ExcelAsked>) => {
  const blob = await writeFillExcel(data.list, data.words).catch(() => null)
  self.postMessage(blob)
}
