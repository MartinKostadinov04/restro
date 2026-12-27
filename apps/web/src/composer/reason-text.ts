'use client'

// The one line under a switch that cannot be pressed (or is new from the POS): ./truth.ts says
// which reason, these hooks give it its words.
import type { NodeId } from '@restro/core'
import { useTranslations } from 'next-intl'

import { useIssueText } from './badges'
import { useComposer } from './composer-context'
import { sectionTitle } from './labels'
import type { ItemReason, SectionLine } from './truth'
import type { ComposerItem } from './view-model'

export function useReasonText() {
  const t = useTranslations('composer')
  const issueText = useIssueText()
  const { view } = useComposer()
  const source = view.tillLabel
  return (reason: ItemReason, item: ComposerItem): string => {
    switch (reason.kind) {
      case 'gone':
        return t('reasons.gone', { source })
      case 'tillHidden':
        return t('visibility.lockedByTill', { source })
      case 'offSaleTill':
        return t('badges.offSaleTill', { source })
      case 'offSaleOther':
        return t('badges.offSaleOther')
      case 'lockedOther':
        return t('visibility.lockedOther')
      case 'noPrice':
        // A price made here is missing here: the POS's name would send the person the wrong way.
        return item.origin === 'till'
          ? t('reasons.noPrice', { source })
          : issueText({ code: 'V6', severity: 'block_node' })
      case 'soldOut':
        return t('badges.soldOutTonight')
      case 'newFromTill':
        return t('badges.newFromTill', { source })
      case 'issue':
        return issueText(reason.issue)
    }
  }
}

export function useSectionLineText() {
  const t = useTranslations('composer')
  const issueText = useIssueText()
  const { view } = useComposer()
  const source = view.tillLabel
  const titleOf = (id: NodeId) => sectionTitle(view, id, t('untitledSection'))
  return (line: SectionLine): string => {
    switch (line.kind) {
      case 'gone':
        return t('visibility.sectionGone', { source })
      case 'noLonger':
        return t('reasons.sectionGone', { source })
      case 'hidden':
        return t('visibility.sectionHidden')
      case 'parentHidden':
        return t('visibility.sectionParentHidden', { section: titleOf(line.sectionId) })
      case 'lockedOther':
        return t('visibility.lockedOther')
      case 'issue':
        return issueText(line.issue)
    }
  }
}
