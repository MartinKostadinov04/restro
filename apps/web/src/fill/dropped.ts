// The files of a drop (D208, #1224). A dropped folder is opened, with the folders in it: of what it
// holds only pictures and lists are taken, for a folder also has files nobody chose (`Thumbs.db`,
// `.DS_Store`). Files dropped by themselves are all taken, so that each is answered for.
import { isPicture } from './pictures'
import { FILL_LIMITS } from './rows'

const IS_LIST = /\.(xlsx|xlsm|csv|json)$/i

const wanted = (file: File) =>
  !file.name.startsWith('.') && (isPicture(file) || IS_LIST.test(file.name))

const fileOf = (entry: FileSystemFileEntry) =>
  new Promise<File>((resolve, reject) => entry.file(resolve, reject))

/** What a folder holds. The browser gives it in parts, and an empty part ends it. */
async function entriesOf(folder: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = folder.createReader()
  const entries: FileSystemEntry[] = []
  for (;;) {
    const part = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    )
    if (part.length === 0) return entries
    entries.push(...part)
  }
}

/** Adds the folder's files to `found`; past the most pictures of an upload it looks no further. */
async function open(folder: FileSystemDirectoryEntry, found: File[]): Promise<void> {
  const entries = await entriesOf(folder)
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (found.length > FILL_LIMITS.pictures) return
    if (entry.isDirectory) await open(entry as FileSystemDirectoryEntry, found)
    else {
      const file = await fileOf(entry as FileSystemFileEntry)
      if (wanted(file)) found.push(file)
    }
  }
}

/** Reads `data` before it first waits: a drop's data is gone once its event is over. */
export async function droppedFiles(data: Pick<DataTransfer, 'files' | 'items'>): Promise<File[]> {
  const files = [...data.files]
  const folders = [...(data.items ?? [])].flatMap((item) => {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry() : null
    return entry?.isDirectory ? [entry as FileSystemDirectoryEntry] : []
  })
  if (folders.length === 0) return files
  // A folder is also among the files, as one that cannot be read.
  const names = new Set(folders.map((folder) => folder.name))
  const found = files.filter((file) => !names.has(file.name))
  for (const folder of folders) {
    try {
      await open(folder, found)
    } catch {
      // What was read of a folder that stops answering is still taken.
    }
  }
  return found
}
