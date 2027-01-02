'use client'

// The user menu in the sidebar footer. Ported from the Platform's SidebarLayout.jsx (279-332),
// which offered "Profile" and "API Tokens" only; Restro's has the interface language, the colour
// theme and sign-out. Every string goes through next-intl.
import {
  ChevronsUpDownIcon,
  KeyRoundIcon,
  LanguagesIcon,
  LogOutIcon,
  SunMoonIcon,
} from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { type ReactNode, useRef, useState, useSyncExternalStore, useTransition } from 'react'
import { toast } from 'sonner'

import { endSession } from '@/components/auth/sign-out'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { setAdminLocale } from '@/i18n/actions'
import { ADMIN_LOCALES } from '@/i18n/locales'
import {
  isThemeChoice,
  readThemeChoice,
  setThemeChoice,
  subscribeToTheme,
  THEME_CHOICES,
} from '@/lib/theme'
import { stopPushOnThisBrowser } from '@/service/push-device'

import { PasskeysDialog } from './passkeys-dialog'

interface UserMenuProps {
  name: string
  /** Null for somebody who signs in with their phone and has none. */
  email: string | null
}

function initialOf(name: string): string {
  return ([...name.trim()][0] ?? '?').toUpperCase()
}

/**
 * The language, the colour theme and sign-out: the user menu's items, shared by the sidebar's
 * footer and a shared device's top bar (D161), which has no sidebar. `own` is what belongs to the
 * person and never to a shared device.
 */
export function UserMenuItems({ own }: { own?: ReactNode }) {
  const t = useTranslations('user')
  const tLanguage = useTranslations('language')
  const locale = useLocale()
  const router = useRouter()
  const [, startTransition] = useTransition()
  const theme = useSyncExternalStore(subscribeToTheme, readThemeChoice, () => 'system' as const)

  async function signOut() {
    // The session first: a sign-out that fails keeps this phone's alerts on (RR-88).
    if (!(await endSession())) {
      toast.error(t('signOutFailed'))
      return
    }
    await stopPushOnThisBrowser()
    router.replace('/login')
    router.refresh()
  }

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-2 text-xs text-muted-foreground">
          <LanguagesIcon className="size-3.5" aria-hidden />
          {tLanguage('label')}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={locale}
          onValueChange={(value) => startTransition(() => setAdminLocale(value))}
        >
          {ADMIN_LOCALES.map((option) => (
            <DropdownMenuRadioItem key={option} value={option} lang={option}>
              {tLanguage(`name.${option}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-2 text-xs text-muted-foreground">
          <SunMoonIcon className="size-3.5" aria-hidden />
          {t('theme')}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={theme}
          onValueChange={(value) => {
            if (isThemeChoice(value)) setThemeChoice(value)
          }}
        >
          {THEME_CHOICES.map((choice) => (
            <DropdownMenuRadioItem key={choice} value={choice}>
              {t(`themes.${choice}`)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      {own}
      <DropdownMenuItem onSelect={signOut} data-testid="sign-out">
        <LogOutIcon aria-hidden />
        {t('signOut')}
      </DropdownMenuItem>
    </>
  )
}

export function UserMenu({ name, email }: UserMenuProps) {
  const t = useTranslations('user')
  const { isMobile } = useSidebar()
  const [passkeys, setPasskeys] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              ref={trigger}
              size="lg"
              tooltip={name}
              data-testid="user-menu"
              className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
            >
              <Avatar className="size-8 rounded-lg">
                <AvatarFallback className="rounded-lg">{initialOf(name)}</AvatarFallback>
              </Avatar>
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-semibold">{name}</span>
                {email === null ? null : (
                  <span className="truncate text-xs text-muted-foreground">{email}</span>
                )}
              </div>
              <ChevronsUpDownIcon className="ml-auto size-4" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-(--radix-dropdown-menu-trigger-width) min-w-56 rounded-lg"
            side={isMobile ? 'bottom' : 'right'}
            align="end"
            sideOffset={4}
          >
            <DropdownMenuLabel className="p-0 font-normal">
              <div className="flex items-center gap-2 px-1 py-1.5 text-left text-sm">
                <Avatar className="size-8 rounded-lg">
                  <AvatarFallback className="rounded-lg">{initialOf(name)}</AvatarFallback>
                </Avatar>
                <div className="grid flex-1 text-left text-sm leading-tight">
                  <span className="truncate font-semibold">{name}</span>
                  {email === null ? null : (
                    <span className="truncate text-xs text-muted-foreground">{email}</span>
                  )}
                </div>
              </div>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <UserMenuItems
              own={
                <DropdownMenuItem onSelect={() => setPasskeys(true)} data-testid="passkeys">
                  <KeyRoundIcon aria-hidden />
                  {t('passkeys')}
                </DropdownMenuItem>
              }
            />
          </DropdownMenuContent>
        </DropdownMenu>
        <PasskeysDialog
          open={passkeys}
          onOpenChange={setPasskeys}
          onClosed={() => trigger.current?.focus()}
        />
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
