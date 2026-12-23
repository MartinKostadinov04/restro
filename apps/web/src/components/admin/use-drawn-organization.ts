'use client'

import { useTranslations } from 'next-intl'
import { useContext } from 'react'
import { toast } from 'sonner'

import type { OtherOrganization } from '@/server/drawn-organization'
import { STAYS } from '@/service/use-settings-run'

import { DrawnOrganizationId } from './drawn-organization'

/** The id to send, and `refused`, which says why nothing was saved when it was another's. */
export function useDrawnOrganization() {
  const t = useTranslations('restroTeam')
  const id = useContext(DrawnOrganizationId)
  if (id === null) throw new Error('drawn outside <DrawnOrganization>')
  function refused(answer: {
    readonly ok: boolean
    readonly error?: string
  }): answer is OtherOrganization {
    if (answer.ok || answer.error !== 'other_organization') return false
    toast.error(t('otherOrganization'), STAYS)
    return true
  }
  return { id, refused }
}
