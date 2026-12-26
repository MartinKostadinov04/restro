'use client'

// The left of the Tags view (D217): the venue's tags in order, each as guests see it with the number
// of items that hold it, the archived ones in a closed fold. On a phone the whole list is one
// select, the archived ones a second group of it.
import { DragDropContext, Draggable, Droppable, type DropResult } from '@hello-pangea/dnd'
import type { TagId } from '@restro/core'
import { ChevronRightIcon, GripVerticalIcon, PlusIcon } from 'lucide-react'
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

import { beforeIdForDrop } from './tag-order'
import type { TagRow } from './tags-data'

export interface TagListProps {
  readonly tags: readonly TagRow[]
  readonly names: (tag: TagRow) => string
  readonly counts: ReadonlyMap<TagId, number>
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

  function onDragEnd({ destination, source, draggableId }: DropResult) {
    if (!destination || destination.index === source.index) return
    const moved = active.find((tag) => tag.id === draggableId)
    if (!moved) return
    onMove(
      moved.id,
      beforeIdForDrop(
        active.map((tag) => tag.id),
        moved.id,
        destination.index,
      ),
    )
  }

  const pick = (tag: TagRow) => (
    <Button
      type="button"
      variant="ghost"
      className="h-auto min-h-9 min-w-0 flex-1 justify-between gap-2 px-2 phone:min-h-11"
      aria-current={tag.id === selected ? 'true' : undefined}
      onClick={() => onSelect(tag.id)}
      data-testid="tag-pick"
    >
      <TagChip color={tag.color} tagId={tag.id} className="min-w-0 shrink">
        {names(tag)}
      </TagChip>
      <span className="shrink-0 text-xs font-normal text-muted-foreground">
        {t('usedBy', { count: counts.get(tag.id) ?? 0 })}
      </span>
    </Button>
  )

  // 8 px apart: on a touch screen the drag handle's hit area reaches 6 px past what is drawn.
  const row = 'flex min-w-0 items-center gap-2 rounded-lg border bg-card p-1'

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
          <div className="min-w-0 md:hidden">
            <Select value={selected ?? ''} onValueChange={(value) => onSelect(value as TagId)}>
              <SelectTrigger
                // A long name is cut with "…", never wider than the phone.
                className="w-full min-w-0 *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:truncate *:data-[slot=select-value]:text-left"
                aria-label={view('chooseTag')}
                data-testid="tag-select"
              >
                <SelectValue placeholder={view('chooseTag')} />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectLabel>{t('title')}</SelectLabel>
                  {active.map((tag) => (
                    <SelectItem key={tag.id} value={tag.id} className="phone:min-h-11">
                      {names(tag)} ({counts.get(tag.id) ?? 0})
                    </SelectItem>
                  ))}
                </SelectGroup>
                {archived.length > 0 ? (
                  <SelectGroup>
                    <SelectLabel>{t('archivedTitle')}</SelectLabel>
                    {archived.map((tag) => (
                      <SelectItem key={tag.id} value={tag.id} className="phone:min-h-11">
                        {names(tag)} ({counts.get(tag.id) ?? 0})
                      </SelectItem>
                    ))}
                  </SelectGroup>
                ) : null}
              </SelectContent>
            </Select>
          </div>
          <div className="hidden gap-3 md:grid">
            <DragDropContext onDragEnd={onDragEnd} dragHandleUsageInstructions={t('dragHint')}>
              <Droppable droppableId="tags" type="TAG">
                {(provided, snapshot) => (
                  <ul
                    ref={provided.innerRef}
                    {...provided.droppableProps}
                    aria-label={t('listLabel')}
                    data-testid="tag-list"
                    className={cn(
                      'grid gap-2 rounded-lg',
                      snapshot.isDraggingOver && 'bg-accent/40',
                    )}
                  >
                    {active.map((tag, index) => (
                      <Draggable
                        key={tag.id}
                        draggableId={tag.id}
                        index={index}
                        isDragDisabled={!canEdit}
                      >
                        {(drag, dragState) => (
                          <li
                            ref={drag.innerRef}
                            {...drag.draggableProps}
                            data-testid="tag-row"
                            data-tag-id={tag.id}
                            className={cn(
                              row,
                              tag.id === selected && 'border-ring',
                              dragState.isDragging && 'shadow-lg ring-2 ring-ring',
                            )}
                          >
                            {canEdit ? (
                              // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the handle props add role="button" and tabIndex
                              <div
                                {...drag.dragHandleProps}
                                aria-label={t('drag', { name: names(tag) })}
                                className="tap-area flex size-8 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
                              >
                                <GripVerticalIcon className="size-4" aria-hidden />
                              </div>
                            ) : null}
                            {pick(tag)}
                            {canEdit ? menuOf(tag) : null}
                          </li>
                        )}
                      </Draggable>
                    ))}
                    {provided.placeholder}
                  </ul>
                )}
              </Droppable>
            </DragDropContext>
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
                        className={cn(row, 'border-dashed', tag.id === selected && 'border-ring')}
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
