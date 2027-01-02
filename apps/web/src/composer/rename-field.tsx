'use client'

// A name edited in place (brief S6): a section's title in its header, an item's name in its row.
// Enter or the tick saves, Escape or the cross cancels; an empty or unchanged name saves nothing.
// It edits the text of one language, the one the composer shows (the caller decides which).
import { CheckIcon, XIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type FormEvent, useEffect, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/** Most characters in a section title or an item name (the actions' limit). */
const MAX_NAME_LENGTH = 120

/**
 * Where the focus goes when a name field closes, saved or cancelled: back to the pencil that opens
 * it, in the same row, not to the page's body (WCAG 2.4.3). `editing` is whether the field is
 * open; put the returned ref on the pencil.
 */
export function useFocusAfterRename(editing: boolean) {
  const pencil = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  useEffect(() => {
    if (wasEditing.current && !editing) pencil.current?.focus()
    wasEditing.current = editing
  }, [editing])
  return pencil
}

export function RenameField({
  initial,
  label,
  onSave,
  onCancel,
  className,
  testId = 'rename-field',
  allowEmpty = false,
  placeholder,
  description,
  describedBy,
  maxLength = MAX_NAME_LENGTH,
  typed,
  cancelLabel,
}: {
  /** The name shown now: the field starts with it. */
  initial: string
  /** What the field is, for screen readers ("Name of Negroni"). */
  label: string
  /** Called with the trimmed new name, only when it is not empty and not the same. */
  onSave: (name: string) => void
  onCancel: () => void
  className?: string
  testId?: string
  /** An empty name is a valid answer (a menu with no name of its own shows the venue's): it saves an empty string. */
  allowEmpty?: boolean
  placeholder?: string
  /** A line of help under the field, tied to it with aria-describedby. */
  description?: string
  /** The id of a line outside the field that says what the name is for. */
  describedBy?: string
  /** Most characters the name may have; the default is the composer's own limit. */
  maxLength?: number
  /** What the field starts with where that is not the name shown: a text not saved yet. */
  typed?: string
  /** What the cross is called, where Cancel is not the word. */
  cancelLabel?: string
}) {
  const descriptionId = useId()
  const t = useTranslations('composer.rename')
  const [value, setValue] = useState(typed ?? initial)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])

  const trimmed = value.trim()

  function submit(event: FormEvent) {
    event.preventDefault()
    if ((trimmed === '' && !allowEmpty) || trimmed === initial.trim()) {
      onCancel()
      return
    }
    onSave(trimmed)
  }

  return (
    <form
      onSubmit={submit}
      className={cn(
        'flex min-w-0 items-center gap-1',
        description !== undefined && 'flex-wrap',
        className,
      )}
      data-testid={testId}
    >
      <Input
        ref={input}
        value={value}
        maxLength={maxLength}
        aria-label={label}
        aria-describedby={
          [description === undefined ? null : descriptionId, describedBy]
            .filter(Boolean)
            .join(' ') || undefined
        }
        placeholder={placeholder}
        aria-invalid={(trimmed === '' && !allowEmpty) || undefined}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onCancel()
          }
        }}
        className="h-8 min-w-0 flex-1"
        data-testid={`${testId}-input`}
      />
      <Button
        type="submit"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0"
        aria-label={t('save')}
        disabled={trimmed === '' && !allowEmpty}
        data-testid={`${testId}-save`}
      >
        <CheckIcon aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 shrink-0"
        aria-label={cancelLabel ?? t('cancel')}
        onClick={onCancel}
      >
        <XIcon aria-hidden />
      </Button>
      {description === undefined ? null : (
        <p id={descriptionId} className="basis-full text-xs text-muted-foreground">
          {description}
        </p>
      )}
    </form>
  )
}
