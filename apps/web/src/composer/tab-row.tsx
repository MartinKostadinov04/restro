'use client'

// A place in the row of the Structure and Design tabs for a control that belongs to the open tab:
// the composer's state lives inside its tab's content, so the control is drawn there and shown
// beside the tabs. With no row around it (a test of the composer alone) it stays where it is.
import { createContext, type ReactNode, useContext } from 'react'
import { createPortal } from 'react-dom'

const TabRow = createContext<HTMLElement | null | undefined>(undefined)

export const TabRowProvider = TabRow.Provider

export function InTabRow({ children }: { children: ReactNode }) {
  const row = useContext(TabRow)
  if (row === undefined) return children
  return row === null ? null : createPortal(children, row)
}
