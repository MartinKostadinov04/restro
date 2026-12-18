'use client'

// The Table manager's tag, link and Remove now runs (D194, D195; #961). Each is a settings change:
// the person's own sign-in of the last 15 minutes, asked again by the owner-settings runner
// (`useSettingsRun`), never a PIN. The refusals that name a table or its POS (open for phones,
// tagged already, gone from the POS) are worded here (D72); the rest are the runner's.
import { useTranslations } from 'next-intl'
import { toast } from 'sonner'

import {
  linkTableAction,
  removeGoneTablesAction,
  setTableTagAction,
} from '@/server/tables/tag-actions'
import type { TableRowView, TableTagView } from '@/server/tables/view'
import { useSettingsRun } from '@/service/use-settings-run'

/** A table's number or name as the POS gives it, and how a sentence calls it ("Table 5"). */
export function useTableName() {
  const t = useTranslations('tables')
  const plain = (row: Pick<TableRowView, 'shownAs'>) => row.shownAs ?? t('row.noNumber')
  return {
    plain,
    label: (row: Pick<TableRowView, 'shownAs'>) => t('manager.tableName', { name: plain(row) }),
  }
}

export function useTableTags({
  venueId,
  email,
  source,
}: {
  venueId: string
  email: string
  /** The POS's name, for `{source}`. */
  source: string
}) {
  const t = useTranslations('tables')
  const tp = useTranslations('ownerSettings')
  const { pending, run, dialog } = useSettingsRun(email)
  const name = useTableName()
  const tagName = (tag: TableTagView) => t(`manager.tag.${tag}`)

  /** The sentences of the refusals this screen words itself, for the table the person acted on. */
  const words = (row: Pick<TableRowView, 'shownAs'> | null) => (error: string) => {
    const table = row === null ? '' : name.label(row)
    switch (error) {
      case 'table_open':
        return t('manager.errors.table_open', { table })
      case 'table_tagged':
        return t('manager.errors.table_tagged', { table })
      case 'table_vanished':
        return t('manager.errors.table_vanished', { source })
      case 'not_guest':
        return t('manager.errors.not_guest', { source })
      case 'payment_table_busy':
        return tp('pt_err_busy', { table: row === null ? '' : name.plain(row) })
      default:
        return undefined
    }
  }

  return {
    pending,
    /** Render once: asks for the password again. */
    dialog,
    tagName,
    /** Tags one table; `said` takes the place of "{table} is tagged {tag}." when it is given. */
    setTag: (row: Pick<TableRowView, 'id' | 'shownAs'>, tag: TableTagView, said?: string) =>
      run(() => setTableTagAction({ venueId, tableId: row.id, tag }), {
        done: said ?? t('manager.taggedOne', { table: name.label(row), tag: tagName(tag) }),
        words: words(row),
      }),
    /**
     * Clears the New badge: the same tag again changes nothing else. Silent: a click on a row's
     * button never asks for the password for this, and a failure leaves the badge for the next click.
     */
    clearNew: (row: Pick<TableRowView, 'id' | 'tag'>) => {
      setTableTagAction({ venueId, tableId: row.id, tag: row.tag }).catch(() => undefined)
    },
    /** Tags many tables, one after the other; the first refusal stops it and is said. */
    tagMany: (
      rows: readonly Pick<TableRowView, 'id'>[],
      tag: TableTagView,
      after?: () => void,
      said?: string,
    ) =>
      run(
        async () => {
          let queued = true
          for (const row of rows) {
            const answer = await setTableTagAction({ venueId, tableId: row.id, tag })
            if (!answer.ok) return answer
            queued = queued && answer.queued
          }
          return { ok: true as const, queued }
        },
        {
          done: said ?? t('manager.taggedMany', { count: rows.length, tag: tagName(tag) }),
          words: words(null),
          onOk: () => after?.(),
        },
      ),
    link: (
      row: Pick<TableRowView, 'id' | 'shownAs'>,
      to: Pick<TableRowView, 'id' | 'shownAs'>,
      after: () => void,
    ) =>
      run(() => linkTableAction({ venueId, tableId: row.id, toTableId: to.id }), {
        done: t('manager.changeDone', {
          name: name.plain(row),
          toName: name.plain(to),
        }),
        words: words(row),
        onOk: after,
      }),
    /** Remove now: the gone tables the screen counted, and no others. */
    removeGone: (tableIds: readonly string[], after: () => void) =>
      run(() => removeGoneTablesAction({ venueId, tableIds }), {
        words: words(null),
        onOk: (answer) => {
          after()
          // Nothing archived (all left out): only the left-out sentence, never "0 tables removed".
          const archived = answer.ok ? (answer.archived ?? 0) : 0
          if (archived > 0) toast.success(t('manager.goneDone', { count: archived }))
          if (answer.ok && (answer.left ?? 0) > 0) {
            toast.message(t('gone.left', { left: answer.left ?? 0 }))
          }
        },
      }),
  }
}
