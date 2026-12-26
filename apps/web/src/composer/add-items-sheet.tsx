'use client'

// "Add items" of a tag (D217): the sections of the menus with a tick for a whole section, a tick
// per item and one Save that adds and removes in one change. The search only narrows what is
// drawn: a section's tick takes all its items, the hidden ones too. A save that fails keeps the
// ticks.
import type { NodeId, TagId } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'

import { ResponsiveSheet } from './responsive-sheet'
import type { TagsData } from './tags-data'

export function AddItemsSheet({
  data,
  tagId,
  tagName,
  onSave,
  onClose,
}: {
  data: TagsData
  tagId: TagId
  tagName: string
  /** The one change; true when it was saved. */
  onSave: (add: NodeId[], remove: NodeId[]) => Promise<boolean>
  onClose: () => void
}) {
  const t = useTranslations('composer.tagsView')
  const words = useTranslations('composer.tags')
  const rename = useTranslations('composer.rename')
  const id = useId()
  // What the sheet opened with: the difference from it is what Save writes.
  const [opened] = useState(
    () =>
      new Set(
        (Object.keys(data.items) as NodeId[]).filter((item) =>
          data.items[item]?.tags.includes(tagId),
        ),
      ),
  )
  const [ticked, setTicked] = useState<ReadonlySet<NodeId>>(opened)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const needle = query.trim().toLocaleLowerCase()
  const manyMenus = new Set(data.places.map((place) => place.menu)).size > 1

  function set(ids: readonly NodeId[], on: boolean) {
    setTicked((now) => {
      const next = new Set(now)
      for (const item of ids) {
        if (on) next.add(item)
        else next.delete(item)
      }
      return next
    })
  }

  async function save() {
    const add = [...ticked].filter((item) => !opened.has(item))
    const remove = [...opened].filter((item) => !ticked.has(item))
    if (add.length === 0 && remove.length === 0) {
      onClose()
      return
    }
    setBusy(true)
    try {
      if (await onSave(add, remove)) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ResponsiveSheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
      testId="add-items-sheet"
      sheetClassName="sm:max-w-md"
      title={t('addItems')}
      description={<span className="break-words">{tagName}</span>}
      busy={busy}
    >
      <div className="border-b p-4">
        <Input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label={t('search')}
          placeholder={t('search')}
          className="phone:min-h-11"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="grid gap-4">
          {data.places.map((place) => {
            const shown = place.itemIds.filter((item) =>
              (data.items[item]?.name ?? '').toLocaleLowerCase().includes(needle),
            )
            if (shown.length === 0) return null
            const count = place.itemIds.filter((item) => ticked.has(item)).length
            const heading = manyMenus ? `${place.section} · ${place.menu}` : place.section
            const all = count === place.itemIds.length
            return (
              <fieldset key={place.key} className="m-0 min-w-0 border-0 p-0">
                <legend className="sr-only">{heading}</legend>
                <label
                  htmlFor={`${id}-${place.key}`}
                  className="flex min-h-11 items-center gap-3 border-b text-sm font-semibold"
                >
                  <Checkbox
                    id={`${id}-${place.key}`}
                    checked={all ? true : count > 0 ? 'indeterminate' : false}
                    onCheckedChange={() => set(place.itemIds, !all)}
                  />
                  <span className="min-w-0 flex-1 break-words">{heading}</span>
                  <span className="shrink-0 font-normal text-muted-foreground">
                    {t('count', { n: count, m: place.itemIds.length })}
                  </span>
                </label>
                <ul>
                  {shown.map((item) => (
                    <li key={item}>
                      <label
                        htmlFor={`${id}-${place.key}-${item}`}
                        className="flex min-h-11 items-center gap-3 pl-6 text-sm"
                      >
                        <Checkbox
                          id={`${id}-${place.key}-${item}`}
                          checked={ticked.has(item)}
                          onCheckedChange={(next) => set([item], next === true)}
                        />
                        <span className="min-w-0 break-words">{data.items[item]?.name}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )
          })}
        </div>
      </div>
      <div className="flex justify-end gap-2 border-t p-4">
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          {rename('cancel')}
        </Button>
        <Button
          type="button"
          disabled={busy}
          onClick={() => void save()}
          data-testid="add-items-save"
        >
          {words('save')}
        </Button>
      </div>
    </ResponsiveSheet>
  )
}
