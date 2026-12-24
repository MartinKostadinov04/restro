'use client'

// When phones can order, as Tonight and a table's sheet say it while the hours let them not (S4).
// Tables staff opened outside opening hours can order all the same, so then the line says how many
// can, never that phones can't (#1338).
import { useTranslations } from 'next-intl'

import type { PhoneOrders } from '@/server/tonight/view'

export function usePhoneOrdersLine() {
  const t = useTranslations('tonight')
  return (orders: NonNullable<PhoneOrders>, canOrder: number) =>
    orders.state === 'later'
      ? canOrder > 0
        ? t('orders_start_some', { k: canOrder, time: orders.at })
        : t('orders_start', { time: orders.at })
      : canOrder > 0
        ? t('orders_none_some', { k: canOrder })
        : t('orders_none')
}
