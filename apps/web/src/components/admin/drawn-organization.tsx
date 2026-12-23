'use client'

import { createContext, type ReactNode } from 'react'

export const DrawnOrganizationId = createContext<string | null>(null)

/**
 * The organisation the screens inside were drawn in, for the forms that send it
 * (`server/drawn-organization.ts`), which read it with `useDrawnOrganization`. Draw it with the
 * organisation as its `key`, so nothing typed in one organisation is still in a field after the
 * person has moved to another.
 */
export function DrawnOrganization({ id, children }: { id: string; children: ReactNode }) {
  return <DrawnOrganizationId value={id}>{children}</DrawnOrganizationId>
}
