// The payment provider over the simulated engine (#103; D127 §Interfaces): the first
// implementation of the seam, so the platform's paying route can be built and tested before a
// real provider is wired. Every request is parsed with the seam's schemas first: a malformed
// request is a bug in the platform and throws, never a guess.

import {
  CaptureRequestSchema,
  CreateHoldRequestSchema,
  PaymentHoldIdSchema,
  PaymentIdSchema,
  type PaymentProvider,
  type PaymentReading,
  type PaymentRefusal,
  type PaymentWriteOutcome,
  PrepareDomainRequestSchema,
  type ProviderCallListener,
  ProviderNoticeSchema,
  type ProviderRef,
  ProviderRefSchema,
  RefundLineRequestSchema,
  ReleaseRequestSchema,
  StartConnectionRequestSchema,
} from '@restro/core'
import type { SimPayEngine } from './engine'
import { checkSimPayEnv } from './env'

/** The provider kind (`payments.provider_kind`, `apps/web/src/connectors/sim-pay/`). */
export const SIM_PAY_KIND = 'sim-pay'

export interface SimPayProviderOptions {
  /** The deployment's environment: production is refused (`SimPayNotAllowedError`). */
  readonly env: string
  readonly engine: SimPayEngine
}

/** The code of an access refusal, whether a write's outcome or a reading carries it. */
function accessRefusal(
  answer: PaymentWriteOutcome<unknown> | PaymentReading<unknown>,
): string | null {
  let refusal: PaymentRefusal | undefined
  if ('complete' in answer) refusal = answer.complete ? undefined : answer.refusal
  else if (answer.kind === 'refused') refusal = answer.refusal
  return refusal?.scope === 'account' ? refusal.code : null
}

/** Tells whoever listens how a paying step was answered: the simulator's call is the step itself. */
function told<A extends PaymentWriteOutcome<unknown> | PaymentReading<unknown>>(
  heard: ProviderCallListener | undefined,
  call: string,
  accountRef: ProviderRef,
  answer: A,
): A {
  const code = accessRefusal(answer)
  const good = 'complete' in answer ? answer.complete : answer.kind === 'done'
  if (code !== null) heard?.({ accountRef, call, outcome: 'refused', code, requestId: null })
  else if (good) heard?.({ accountRef, call, outcome: 'good', code: null, requestId: null })
  return answer
}

/** The simulated provider. Throws `SimPayNotAllowedError` in production. */
export function createSimPayProvider(options: SimPayProviderOptions): PaymentProvider {
  checkSimPayEnv(options.env)
  const { engine } = options
  const { switches } = engine
  return {
    kind: SIM_PAY_KIND,
    capabilities: {
      holdDays: switches.holdDays,
      partialCapture: switches.partialCapture,
      wallets: switches.wallets,
      refundNotices: switches.refundNotices,
      lineRefund: switches.lineRefund,
      minimumMinor: (currency) => switches.minimumMinor[currency],
    },
    startConnection: async (request) =>
      engine.startConnection(StartConnectionRequestSchema.parse(request)),
    readConnection: async (accountRef) =>
      engine.readConnection(ProviderRefSchema.parse(accountRef)),
    readPlatform: async () => engine.readPlatform(),
    readAccess: async (accountRef) => engine.readAccess(ProviderRefSchema.parse(accountRef)),
    readRefundAccess: async () => engine.readRefundAccess(),
    prepareDomain: async (request) =>
      engine.prepareDomain(PrepareDomainRequestSchema.parse(request)),
    createHold: async (request, heard) =>
      told(
        heard,
        'createHold',
        request.accountRef,
        engine.createHold(CreateHoldRequestSchema.parse(request)),
      ),
    findByPaymentId: async (accountRef, paymentId, holdId, heard) =>
      told(
        heard,
        'findByPaymentId',
        accountRef,
        engine.findByPaymentId(
          ProviderRefSchema.parse(accountRef),
          PaymentIdSchema.parse(paymentId),
          holdId === undefined ? undefined : PaymentHoldIdSchema.parse(holdId),
        ),
      ),
    readPayment: async (accountRef, paymentRef, heard) =>
      told(
        heard,
        'readPayment',
        accountRef,
        engine.readPayment(
          ProviderRefSchema.parse(accountRef),
          ProviderRefSchema.parse(paymentRef),
        ),
      ),
    readNoticeSubject: async (accountRef, notice) =>
      engine.readNoticeSubject(
        ProviderRefSchema.parse(accountRef),
        ProviderNoticeSchema.parse(notice),
      ),
    readRefunds: async (accountRef, paymentRef) =>
      engine.readRefunds(ProviderRefSchema.parse(accountRef), ProviderRefSchema.parse(paymentRef)),
    capture: async (request, heard) =>
      told(
        heard,
        'capture',
        request.accountRef,
        engine.capture(CaptureRequestSchema.parse(request)),
      ),
    release: async (request, heard) =>
      told(
        heard,
        'release',
        request.accountRef,
        engine.release(ReleaseRequestSchema.parse(request)),
      ),
    refundLine: async (request) => {
      if (!switches.lineRefund) {
        return {
          kind: 'refused',
          refusal: { code: 'not_supported', scope: 'payment', detail: null },
        }
      }
      return engine.giveBackLine(RefundLineRequestSchema.parse(request))
    },
  }
}
