// @vitest-environment jsdom
// The leave-page warning (T88): the browser's own question when a page with edits that are not
// saved is closed or left, and nothing when there is nothing unsaved.
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { useLeaveWarning } from './use-leave-warning'

function Form({ unsaved }: { unsaved: boolean }) {
  useLeaveWarning(unsaved)
  return null
}

/** Whether leaving the page right now would be stopped by the browser's question. */
function leaveAsks(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

describe('useLeaveWarning', () => {
  it('asks only while there is something unsaved', () => {
    const { rerender } = render(<Form unsaved={false} />)
    expect(leaveAsks()).toBe(false)
    rerender(<Form unsaved />)
    expect(leaveAsks()).toBe(true)
    rerender(<Form unsaved={false} />)
    expect(leaveAsks()).toBe(false)
  })

  it('stops asking when the form is gone', () => {
    const { unmount } = render(<Form unsaved />)
    expect(leaveAsks()).toBe(true)
    unmount()
    expect(leaveAsks()).toBe(false)
  })
})
