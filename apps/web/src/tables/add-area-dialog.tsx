'use client'

// "Add area" at the end of the Table manager (brief S5, D95): a venue made by hand makes its own
// areas. A button opens a dialog with one field (the Add pattern, docs/guides/operational-screens.md).
import { PlusIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type FormEvent, useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { createAreaAction } from '@/server/tables/actions'

import { useRun } from './use-run'

export function AddAreaDialog({ venueId }: { venueId: string }) {
  const t = useTranslations('tables.addArea')
  const tc = useTranslations('tables')
  const { pending, run, dialog } = useRun()
  const id = useId()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')

  function submit(event: FormEvent) {
    event.preventDefault()
    if (name.trim() === '') return
    run(
      () => createAreaAction({ venueId, name }),
      t('done'),
      (ok) => {
        if (!ok) return
        setName('')
        setOpen(false)
      },
    )
  }

  return (
    <>
      <div>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={() => setOpen(true)}
          data-testid="add-area"
        >
          <PlusIcon aria-hidden />
          {t('button')}
        </Button>
      </div>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setName('')
        }}
      >
        <DialogContent aria-describedby={undefined} data-testid="add-area-dialog">
          <form onSubmit={submit} className="grid grid-cols-1 gap-4" data-testid="add-area-form">
            <DialogHeader>
              <DialogTitle>{t('title')}</DialogTitle>
            </DialogHeader>
            <div className="grid grid-cols-1 gap-1.5">
              <Label htmlFor={id}>{t('label')}</Label>
              <Input
                id={id}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('placeholder')}
                maxLength={60}
                disabled={pending}
                autoComplete="off"
                autoFocus
                data-testid="new-area-name"
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                disabled={pending || name.trim() === ''}
                data-testid="new-area-submit"
              >
                {t('button')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {dialog}
    </>
  )
}
