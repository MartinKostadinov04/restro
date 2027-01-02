// @vitest-environment jsdom
// What the settings runner asks before a change goes through (#1280): the phones it would end, and
// the phone's own lock from somebody who signs in with it.
import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { authClient } from '@/lib/auth-client'
import { returnToOrganization } from '@/server/actions'
import { signInByPasskey } from '@/service/own-phone'
import { renderWithIntl } from '@/test-utils'

import { type Answer, type RunOptions, useSettingsRun } from './use-settings-run'

vi.mock('@/lib/auth-client', () => ({
  authClient: { getSession: vi.fn(), signIn: { email: vi.fn() } },
}))
vi.mock('@/service/own-phone', async (original) => ({
  ...(await original<typeof import('@/service/own-phone')>()),
  signInByPasskey: vi.fn(),
}))
vi.mock('@/server/actions', () => ({ returnToOrganization: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const BY_EMAIL = 'owner@example.test'
const BY_PHONE = 'abc@people.restro.invalid'
const OK = { ok: true } as const
/** The word for which phones, as the server would answer it: another one for other phones. */
const which = (phones: number) => `these-${phones}`
const ends = (phones: number) => ({
  ok: false,
  error: 'phones_would_end',
  details: { phones, which: which(phones) },
})
const action = vi.fn<(endsPhones?: string) => Promise<Answer>>()

function Screen({ email, options }: { email: string; options: RunOptions<Answer> }) {
  const { run, dialog } = useSettingsRun(email)
  return (
    <>
      <button type="button" onClick={() => run(action, options)}>
        Change
      </button>
      {dialog}
    </>
  )
}
const change = async (options: RunOptions<Answer> = {}, email = BY_EMAIL) => {
  const user = userEvent.setup()
  renderWithIntl(<Screen email={email} options={options} />)
  await user.click(screen.getByRole('button', { name: 'Change' }))
  return user
}
const undoOf = () =>
  (vi.mocked(toast.success).mock.calls[0]?.[1] as { action?: { onClick: () => void } } | undefined)
    ?.action

beforeEach(() => {
  for (const mock of [
    action,
    toast.success,
    toast.error,
    authClient.getSession,
    signInByPasskey,
    returnToOrganization,
  ]) {
    vi.mocked(mock as typeof action).mockReset()
  }
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: { session: { activeOrganizationId: 'tn_second' } },
    error: null,
  } as never)
  vi.mocked(returnToOrganization).mockResolvedValue({ ok: true })
})

describe('a change that would end phones', () => {
  it('says how many, and is made with the word for those once agreed to, without Undo', async () => {
    action.mockResolvedValueOnce(ends(2)).mockResolvedValueOnce(OK)
    const user = await change({ done: 'Done', undo: action })
    const dialog = await screen.findByRole('dialog', { name: 'Remove 2 phones too?' })
    expect(dialog.textContent).toContain("This can't be undone.")
    expect(action).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenLastCalledWith(undefined)
    await user.click(screen.getByRole('button', { name: 'Change and remove phones' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(action).toHaveBeenLastCalledWith(which(2))
    expect(undoOf()).toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('says whose phones they are when somebody is given more, also by "Undo"', async () => {
    action.mockResolvedValueOnce(ends(1))
    const user = await change({ gives: 'Ana' })
    const dialog = await screen.findByRole('dialog', { name: 'Remove 1 phone too?' })
    expect(dialog.textContent).toContain('someone with fewer permissions than Ana will have')
    await user.click(screen.getByRole('button', { name: 'Keep as it is' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    cleanup()
    // Taking something away says the giver loses; putting it back gives it to the person again.
    action.mockResolvedValueOnce(OK).mockResolvedValueOnce(ends(2))
    await change({ done: 'Done', undo: action, undoGives: 'Ana' })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    act(() => undoOf()?.onClick())
    const again = await screen.findByRole('dialog', { name: 'Remove 2 phones too?' })
    expect(again.textContent).toContain('someone with fewer permissions than Ana will have')
  })

  it('names neither side when a role itself changes', async () => {
    action.mockResolvedValue(ends(1))
    await change({ editsRole: true })
    const dialog = await screen.findByRole('dialog', { name: 'Remove 1 phone too?' })
    expect(dialog.textContent).toContain(
      'someone who will have fewer permissions than the person using it',
    )
    expect(dialog.textContent).toContain("This can't be undone.")
  })

  it('is not made when they keep it as it is', async () => {
    action.mockResolvedValue(ends(1))
    const onCancel = vi.fn()
    const user = await change({ done: 'Done', onCancel })
    await screen.findByRole('dialog', { name: 'Remove 1 phone too?' })
    await user.click(screen.getByRole('button', { name: 'Keep as it is' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(action).toHaveBeenCalledTimes(1)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('asks again when other phones would end by then', async () => {
    action.mockResolvedValueOnce(ends(1)).mockResolvedValueOnce(ends(3)).mockResolvedValueOnce(OK)
    const user = await change({ done: 'Done' })
    await screen.findByRole('dialog', { name: 'Remove 1 phone too?' })
    await user.click(screen.getByRole('button', { name: 'Change and remove phone' }))
    await screen.findByRole('dialog', { name: 'Remove 3 phones too?' })
    await user.click(screen.getByRole('button', { name: 'Change and remove phones' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(action.mock.calls).toEqual([[undefined], [which(1)], [which(3)]])
  })

  it('has Undo as before when it ended none', async () => {
    action.mockResolvedValue(OK)
    await change({ done: 'Done', undo: action })
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(undoOf()).toBeDefined()
  })
})

describe('a sign-in that is too old', () => {
  beforeEach(() => {
    action.mockResolvedValueOnce({ ok: false, error: 'sign_in_again' }).mockResolvedValue(OK)
  })

  it('is made fresh with the phone by somebody who signs in with it, in the same organisation', async () => {
    vi.mocked(signInByPasskey).mockResolvedValue({ ok: true })
    const user = await change({ done: 'Done' }, BY_PHONE)
    const dialog = await screen.findByRole('dialog', { name: "Confirm it's you" })
    expect(dialog.textContent).not.toContain('@')
    expect(screen.queryByLabelText('Password')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Confirm without a password' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(signInByPasskey).toHaveBeenCalledWith('confirm')
    expect(returnToOrganization).toHaveBeenCalledWith('tn_second')
    expect(action).toHaveBeenCalledTimes(2)
  })

  it('stays asked for when the phone did not confirm', async () => {
    vi.mocked(signInByPasskey).mockResolvedValue({ ok: false, error: 'cancelled' })
    const user = await change({ done: 'Done' }, BY_PHONE)
    await screen.findByRole('dialog', { name: "Confirm it's you" })
    await user.click(screen.getByRole('button', { name: 'Confirm without a password' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Signing in failed. Try again.')
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('asks for the password of everybody else', async () => {
    await change({}, BY_EMAIL)
    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(signInByPasskey).not.toHaveBeenCalled()
  })
})
