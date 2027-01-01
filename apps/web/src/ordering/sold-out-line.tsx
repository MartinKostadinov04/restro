'use client'

// "Sold out tonight" on one line of a sent order (D147, #437): the tap where the bartender is
// already standing. Its own permission decides, which the Staff role comes with; on a
// shared device it asks for the person’s own PIN, because the mark takes an item off every
// guest’s phone and the night’s line should name whoever holds the empty bottle (RR-83).
//
// One button, which says what it will do: "Sold out tonight" on an item on sale, "Back on sale" on
// one already marked, with the state beside it so nobody has to read the button to know. Taking a
// mark off is the same right as making one, and every tap is in the night's Log (#437 leaves the
// un-mark rule to Martin; this is the cautious reading his ticket names).
//
// The mark is the whole venue's, not this table's: the item goes off the guest menu for everyone
// until the service day ends. Guests see it on their next look at the menu (every 15 s).
//
// A marked line says in so many words that money already taken for it is still put right by
// hand. #437 asks for that: Restro refunding a paid line of a sold-out item is #435, which is
// not built, and a screen that says nothing would imply it was handled.
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import { markSoldOutAction } from '@/server/tonight/actions'
import type { Frame } from '@/server/tonight/night-view'
import { offered, pinFor } from '@/service/tonight-asks'

import { useTonightRun } from './run'

/**
 * Which of the three states a line is in. The POS's word comes first: an item it has off sale
 * stays off sale whatever our mark says, and no tap may promise otherwise (rule 5), so an item
 * both marked and off sale there is `off`, with no "Back on sale".
 */
export function soldOutLineState(
  soldOut: boolean,
  offSale: 'till' | 'other' | null,
): 'off_till' | 'off_other' | 'sold' | 'on' {
  if (offSale !== null) return `off_${offSale}`
  return soldOut ? 'sold' : 'on'
}

/** What the tap needs to know of the screen. */
export type SoldOutFrame = Pick<Frame, 'venueId' | 'device' | 'source'> & {
  readonly can: Pick<Frame['can'], 'soldOut'>
}

export function SoldOutLine({
  frame,
  itemId,
  name,
  soldOut,
  offSale,
  onDone,
}: {
  frame: SoldOutFrame
  /** Our own item id, as the sheet read it. */
  itemId: string
  /** The item as the guest menu names it, for the toast. */
  name: string
  /** It already carries tonight's mark. */
  soldOut: boolean
  /** The menu has it off sale otherwise (the POS's flag): words only, no tap (rule 5). */
  offSale: 'till' | 'other' | null
  /** Called after the mark was saved: the sheet reads again. */
  onDone?: () => void
}) {
  const t = useTranslations('tonight')
  const { run, busy } = useTonightRun()
  const state = soldOutLineState(soldOut, offSale)
  // Words only, whoever looks: there is nothing to tap, and the staff should know why.
  if (state === 'off_till' || state === 'off_other') {
    return (
      <span className="mt-1 block text-muted-foreground" data-testid="sold-out-off">
        {state === 'off_till' ? t('sold_off_till', { source: frame.source }) : t('sold_off_other')}
      </span>
    )
  }
  if (!offered(frame, 'soldOut')) return null

  const tap = () =>
    run({
      id: `sold_out:${itemId}`,
      ...(frame.device
        ? {
            pin: {
              level: pinFor('soldOut'),
              title: t(soldOut ? 'sold_back' : 'sold_mark'),
              body: t(soldOut ? 'sold_back_b' : 'sold_mark_b', { name }),
            },
          }
        : {}),
      act: async (pin) => {
        const result = await markSoldOutAction({
          venueId: frame.venueId,
          itemId,
          soldOut: !soldOut,
          pin,
        })
        if (result.ok) onDone?.()
        return result
      },
      done: t(soldOut ? 'sold_back_t' : 'sold_mark_t', { name }),
    })

  return (
    <span className="mt-1 flex flex-col gap-1">
      <span className="flex flex-wrap items-center gap-2">
        {soldOut ? (
          <span className="text-muted-foreground" data-testid="sold-out-state">
            {t('sold_is')}
          </span>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={tap}
          data-testid={soldOut ? 'sold-out-back' : 'sold-out-mark'}
        >
          {t(soldOut ? 'sold_back' : 'sold_mark')}
        </Button>
      </span>
      {soldOut ? (
        <span className="text-xs text-muted-foreground" data-testid="sold-out-paid">
          {t('sold_paid')}
        </span>
      ) : null}
    </span>
  )
}
