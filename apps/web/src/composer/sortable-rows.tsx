'use client'

// The rows of a list a person puts in order by dragging (tags, attributes). The keyboard moves the
// handle too, and the row's "…" menu has Move up and Move down (WCAG 2.5.7).
import { DragDropContext, Draggable, Droppable, type DropResult } from '@hello-pangea/dnd'
import { GripVerticalIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { cn } from '@/lib/utils'

import { beforeIdForDrop } from './tag-order'

// 8 px apart: on a touch screen the drag handle's hit area reaches 6 px past what is drawn.
export const LIST_ROW = 'flex min-w-0 items-center gap-2 rounded-lg border bg-card p-1'

export function SortableRows<Id extends string>({
  ids,
  selected,
  canEdit,
  label,
  hint,
  dragLabel,
  testId,
  rowTestId,
  idAttribute,
  onMove,
  children,
}: {
  ids: readonly Id[]
  selected: Id | null
  canEdit: boolean
  /** What the list is, for screen readers. */
  label: string
  /** How the handle is used from the keyboard. */
  hint: string
  dragLabel: (id: Id) => string
  testId: string
  rowTestId: string
  /** The data attribute that carries a row's id. */
  idAttribute: `data-${string}`
  /** The row goes before another one, or (`null`) to the end. */
  onMove: (id: Id, beforeId: Id | null) => void
  children: (id: Id) => ReactNode
}) {
  function onDragEnd({ destination, source, draggableId }: DropResult) {
    if (!destination || destination.index === source.index) return
    const moved = ids.find((id) => id === draggableId)
    if (moved !== undefined) onMove(moved, beforeIdForDrop(ids, moved, destination.index))
  }

  return (
    <DragDropContext onDragEnd={onDragEnd} dragHandleUsageInstructions={hint}>
      <Droppable droppableId={testId} type={testId}>
        {(provided, snapshot) => (
          <ul
            ref={provided.innerRef}
            {...provided.droppableProps}
            aria-label={label}
            data-testid={testId}
            className={cn('grid gap-2 rounded-lg', snapshot.isDraggingOver && 'bg-accent/40')}
          >
            {ids.map((id, index) => (
              <Draggable key={id} draggableId={id} index={index} isDragDisabled={!canEdit}>
                {(drag, dragState) => (
                  <li
                    ref={drag.innerRef}
                    {...drag.draggableProps}
                    data-testid={rowTestId}
                    {...{ [idAttribute]: id }}
                    className={cn(
                      LIST_ROW,
                      id === selected && 'border-ring',
                      dragState.isDragging && 'shadow-lg ring-2 ring-ring',
                    )}
                  >
                    {canEdit ? (
                      // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the handle props add role="button" and tabIndex
                      <div
                        {...drag.dragHandleProps}
                        aria-label={dragLabel(id)}
                        className="tap-area flex size-8 shrink-0 cursor-grab items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing"
                      >
                        <GripVerticalIcon className="size-4" aria-hidden />
                      </div>
                    ) : null}
                    {children(id)}
                  </li>
                )}
              </Draggable>
            ))}
            {provided.placeholder}
          </ul>
        )}
      </Droppable>
    </DragDropContext>
  )
}
