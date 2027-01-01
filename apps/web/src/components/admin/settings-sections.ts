// The sections of the organisation's Settings area (D73, D74), declared once. The sub-navigation
// and the breadcrumb are both drawn from this list, and `/settings` opens the first entry. A new
// section (members, billing) is one entry here plus its page under `app/(admin)/settings/`.
import type { PermissionKey } from '@restro/core'
import { ArchiveRestoreIcon, Building2Icon, type LucideIcon, PlugIcon } from 'lucide-react'

/** What a section is, without its content (each section is a page of its own). */
export interface SettingsSectionDef {
  /** The last part of the path: stable, lower-case, URL-safe. */
  readonly value: string
  /** next-intl key of the label. */
  readonly labelKey: string
  readonly icon: LucideIcon
  /**
   * The section is listed only for whoever holds this (D76: Deleted venues). The page asks it
   * itself; this only keeps a link nobody else can use out of their way.
   */
  readonly permission?: PermissionKey
}

export const SETTINGS_SECTIONS = [
  // The first section: `/settings` opens it (D91: the organisation's name and address name).
  { value: 'general', labelKey: 'settings.sections.general', icon: Building2Icon },
  { value: 'integrations', labelKey: 'settings.sections.integrations', icon: PlugIcon },
  {
    value: 'deleted-venues',
    labelKey: 'settings.sections.deletedVenues',
    icon: ArchiveRestoreIcon,
    permission: 'owner.venue_delete',
  },
] as const satisfies readonly SettingsSectionDef[]

/** The address of the Settings area; `/settings` redirects to the first section. */
export const SETTINGS_PATH = '/settings'

/** Whether a path is one of the organisation's Settings pages. */
export function isOrganizationSettingsPath(pathname: string): boolean {
  return pathname === SETTINGS_PATH || pathname.startsWith(`${SETTINGS_PATH}/`)
}

/** The address of one section. */
export function settingsSectionPath(section: SettingsSectionDef): string {
  return `${SETTINGS_PATH}/${section.value}`
}

/** The sections a person sees in the navigation, from the keys they hold. */
export function visibleSettingsSections(
  held: readonly PermissionKey[],
): readonly SettingsSectionDef[] {
  return SETTINGS_SECTIONS.filter(
    (section: SettingsSectionDef) =>
      section.permission === undefined || held.includes(section.permission),
  )
}

/** The section that owns a path (the section itself or anything below it), or undefined. */
export function settingsSectionAtPath(
  pathname: string,
): (typeof SETTINGS_SECTIONS)[number] | undefined {
  return SETTINGS_SECTIONS.find((section) => {
    const path = settingsSectionPath(section)
    return pathname === path || pathname.startsWith(`${path}/`)
  })
}
