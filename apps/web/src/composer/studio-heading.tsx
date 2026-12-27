// The Studio's title line, "Студио / {menu} ▾" (#1367): the screen's name and, beside it, what names
// the open menu (`MenuName`). A venue with no menu has the name alone. The height holds while the
// menu is read, so the page does not jump.
import type { ReactNode } from 'react'

export function StudioHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-11 min-w-0 items-center gap-1.5">
      <h1 className="text-2xl font-semibold tracking-tight" data-testid="venue-screen-title">
        {title}
      </h1>
      {children === undefined ? null : (
        <>
          <span className="text-xl text-muted-foreground" aria-hidden>
            /
          </span>
          {children}
        </>
      )}
    </div>
  )
}
