/**
 * True where one of a capture's attempts may have taken the money, so its latest refusal alone does
 * not say the guest was not charged (#1290, D213). `steps` is every row of that capture, the refusal
 * among them. Each attempt is one `attempting` row, then at most one row with how it ended, so with
 * more attempts than refusals some attempt never got a no: the worker died in it, or it was
 * `unknown` (whatever a read said then: `not_landed` can still land late), or it was answered and the
 * payment not moved on. `already_captured` is no such refusal: it says the money was taken. A table's
 * payment, by one card or by several, may have one row more for a card, `unknown` with `gone`: a read
 * after a refusal showed its hold gone. No `unknown` row counts here: core reads that one beside this
 * (`captureAnswers` in `service/capture-state.ts`).
 */
export function captureUnanswered(
  steps: readonly { readonly outcome: string; readonly answer: string | null }[],
): boolean {
  const attempts = steps.filter((row) => row.outcome === 'attempting').length
  const refusals = steps.filter(
    (row) => row.outcome === 'refused' && row.answer !== 'already_captured',
  ).length
  return attempts > refusals
}
