'use client'

import * as React from 'react'

// The error line under a shared date or time field (#450). A field is left by the press on Save:
// the blur comes between mouse-down and mouse-up (touchstart and touchend on a phone). An error
// that took room then would push Save down, and the press would land on nothing. So the words
// are drawn in the flow, where they never cover anything and wrap inside the field, but they
// appear only once no pointer is pressed. The blur itself is not delayed, and the field is marked
// invalid at once; only the line waits for the finger or button to come up. The press ends one
// task after the pointer comes up, so the click has been delivered first; a touch keeps
// TOUCH_RELEASE_MS more, so the browser's own mouse events for it are over too.

/** How long after a finger comes up the error may take its room. */
const TOUCH_RELEASE_MS = 100

let pressed = false
let releaseTimer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function setPressed(next: boolean) {
  if (pressed === next) return
  pressed = next
  for (const listener of Array.from(listeners)) listener()
}

function down() {
  clearTimeout(releaseTimer)
  setPressed(true)
}

function up(event: Event) {
  clearTimeout(releaseTimer)
  const touch = event instanceof PointerEvent && event.pointerType === 'touch'
  releaseTimer = setTimeout(() => setPressed(false), touch ? TOUCH_RELEASE_MS : 0)
}

// The press is tracked for the whole life of the page, not only while an error waits: the press
// that matters starts before any error exists. A pointer let go outside the window, or a window
// that lost focus mid-press, ends it too.
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', down, true)
  window.addEventListener('pointerup', up, true)
  window.addEventListener('pointercancel', up, true)
  window.addEventListener('blur', up)
}

export function FieldError({
  id,
  children,
}: {
  id: string
  /** The message, or nothing while the field is fine. */
  children?: React.ReactNode
}) {
  const [visible, setVisible] = React.useState(false)
  const has = Boolean(children)

  // Runs when the message appears or goes, never for a later press: a line already showing stays.
  React.useEffect(() => {
    if (!has) {
      setVisible(false)
      return
    }
    if (!pressed) {
      setVisible(true)
      return
    }
    const wake = () => {
      if (pressed) return
      listeners.delete(wake)
      setVisible(true)
    }
    listeners.add(wake)
    return () => {
      listeners.delete(wake)
    }
  }, [has])

  if (!has || !visible) return null
  return (
    <p id={id} role="alert" className="mt-1 text-sm text-destructive">
      {children}
    </p>
  )
}
