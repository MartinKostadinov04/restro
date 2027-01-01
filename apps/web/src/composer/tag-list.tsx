'use client'

// The left of the Tags view (D217): the venue's tags in order, each as guests see it with the number
// of items that hold it, the archived ones in a closed fold. On a phone the whole list is one
// select, the archived ones a second group of it.
import type { TagId } from '@restro/core'
import { ChevronRightIcon, PlusIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type ReactNode, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { TagChip } from '@/fields/tag-chip'
import { cn } from '@/lib/utils'

import { LIST_ROW, SortableRows } from './sortable-rows'
import { TagGap } from './tag-gap'
import type { TagRow } from './tags-data'

export interface TagListProps {
  readonly tags: readonly TagRow[]
  readonly names: (tag: TagRow) => string
  readonly counts: ReadonlyMap<TagId, number>
  /** The languages guests don't see the tag in, as one text; null when they see it in all (D220). */
  readonly lacking: (tag: TagRow) => string | null
  readonly selected: TagId | null
  readonly canEdit: boolean
  readonly onSelect: (id: TagId) => void
  readonly onMove: (id: TagId, beforeId: TagId | null) => void
  readonly onNew: () => void
  /** The "…" menu of a tag. */
  readonly menuOf: (tag: TagRow) => ReactNode
  /** The form that names a new tag, shown under the "New tag" button. */
  readonly creating: ReactNode
}

export function TagList({
  tags,
  names,
  counts,
  lacking,
  selected,
  canEdit,
  onSelect,
  onMove,
  onNew,
  menuOf,
  creating,
}: TagListProps) {
  const t = useTranslations('composer.tags')
  const view = useTranslations('composer.tagsView')
  const [archivedOpen, setArchivedOpen] = useState(false)
  const active = tags.filter((tag) => !tag.archived)
  const archived = tags.filter((tag) => tag.archived)

  /** What a tag lacks, under its name. */
  const gap = (tag: TagRow) => {
    const languages = lacking(tag)
    return languages === null ? null : (
      <TagGap className="text-xs font-normal">{view('notTranslated', { languages })}</TagGap>
    )
  }

  const pick = (tag: TagRow) => (
    <Button
      type="button"
      variant="ghost"
      className="h-auto min-h-9 min-w-0 flex-1 flex-col items-stretch justify-center gap-1 px-2 phone:min-h-11"
      aria-current={tag.id === selected ? 'true' : undefined}
      onClick={() => onSelect(tag.id)}
      data-testid="tag-pick"
    >
      <span className="flex min-w-0 items-center justify-between gap-2">
        <TagChip color={tag.color} tagId={tag.id} className="min-w-0 shrink">
          {names(tag)}
        </TagChip>
        <span className="shrink-0 text-xs font-normal text-muted-foreground">
          {t('usedBy', { count: counts.get(tag.id) ?? 0 })}
        </span>
      </span>
      {gap(tag)}
    </Button>
  )

  const option = (tag: TagRow) => `${names(tag)} (${counts.get(tag.id) ?? 0})`
  const chosen = tags.find((tag) => tag.id === selected)
  const nameOf = (id: TagId) => {
    const tag = tags.find((one) => one.id === id)
    return tag === undefined ? '' : names(tag)
  }

  return (
    <div className="grid min-w-0 content-start gap-3" data-testid="tags-list-column">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">{t('title')}</h2>
        {canEdit ? (
          <Button type="button" variant="outline" size="sm" onClick={onNew} data-testid="tag-new">
            <PlusIcon aria-hidden />
            {t('new')}
          </Button>
        ) : null}
      </div>
      {creating}
      {tags.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="tags-empty">
          {t('empty.title')}
        </p>
      ) : (
        <>
          <div className="min-w-0 lg:hidden">
            <Select value={selected ?? ''} onValueChange={(value) => onSelect(value as TagId)}>
              <SelectTrigger
                // A long name is cut with "…", never wider than the phone.
                className="w-full min-w-0 *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate *:data-[slot=select-value]:text-left"
                aria-label={view('chooseTag')}
                data-testid="tag-select"
              >
                {/* The name alone: what the tag lacks stands in the chosen tag below. */}
                <SelectValue placeholder={view('chooseTag')}>
                  {chosen ? option(chosen) : undefined}
                </SelectValue>
              </SelectTrigger>
              {/* Never wider than the phone: what a tag lacks breaks into lines. */}
              <SelectContent className="max-w-[calc(100vw-1.25rem)]">
                <SelectGroup>
                  <SelectLabel>{t('title')}</SelectLabel>
                  {active.map((tag) => (
                    <SelectItem key={tag.id} value={tag.id} className="phone:min-h-11">
                      <span className="grid min-w-0 gap-1">
                        <span className="min-w-0 [overflow-wrap:anywhere]">{option(tag)}</span>
                        {gap(tag)}
                      </span>
                    </SelectItem>
                  ))}
                </SelectGroup>
                {archived.length > 0 ? (
                  <SelectGroup>
                    <SelectLabel>{t('archivedTitle')}</SelectLabel>
                    {archived.map((tag) => (
                      <SelectItem key={tag.id} value={tag.id} className="phone:min-h-11">
                        {option(tag)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
              </SelectContent>
            </Select>
          </div>
          <div className="hidden gap-3 lg:grid">
            <SortableRows
              ids={active.map((tag) => tag.id)}
              selected={selected}
              canEdit={canEdit}
              label={t('listLabel')}
              hint={t('dragHint')}
              dragLabel={(id) => t('drag', { name: nameOf(id) })}
              testId="tag-list"
              rowTestId="tag-row"
              idAttribute="data-tag-id"
              onMove={onMove}
            >
              {(id) => {
                const tag = active.find((one) => one.id === id)
                return tag === undefined ? null : (
                  <>
                    {pick(tag)}
                    {canEdit ? menuOf(tag) : null}
                  </>
                )
              }}
            </SortableRows>
            {archived.length > 0 ? (
              <div className="grid gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  className="justify-start px-2"
                  aria-expanded={archivedOpen}
                  onClick={() => setArchivedOpen((open) => !open)}
                  data-testid="tag-archived-fold"
                >
                  <ChevronRightIcon
                    className={cn('transition-transform', archivedOpen && 'rotate-90')}
                    aria-hidden
                  />
                  {t('archivedTitle')} ({archived.length})
                </Button>
                {archivedOpen ? (
                  <ul className="grid gap-2" data-testid="tag-archived-list">
                    {archived.map((tag) => (
                      <li
                        key={tag.id}
                        className={cn(
                          LIST_ROW,
                          'border-dashed',
                          tag.id === selected && 'border-ring',
                        )}
                        data-testid="tag-archived-row"
                        data-tag-id={tag.id}
                      >
                        {pick(tag)}
                        {canEdit ? menuOf(tag) : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      )}
      <p className="text-xs text-muted-foreground">{view('shared')}</p>
      <p className="text-xs text-muted-foreground">{view('dietNote')}</p>
    </div>
  )
}
