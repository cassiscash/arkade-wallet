/**
 * A Cassis Order Protocol flow: the merchant's surfaces, and the wallet's own
 * payment screen for its invoices and offers.
 *
 * Amount, payee and expiry on the payment screen come from the invoice alone,
 * never from the surface or the memo; the memo shows as the merchant's note.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import FlexCol from '../../../components/FlexCol'
import Text from '../../../components/Text'
import Button from '../../../components/Button'
import ErrorMessage from '../../../components/Error'
import LoadingLogo from '../../../components/LoadingLogo'
import SheetModal from '../../../components/SheetModal'
import Table from '../../../components/Table'
import { FlowContext } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { CassisContext } from '../../../providers/cassis'
import { FiatContext } from '../../../providers/fiat'
import { useTranslation } from '../../../providers/language'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import { prettyAmount, prettyLongText } from '../../../lib/format'
import { parseCopUri, type CopUri } from '../../../lib/cassis/cop/uri'
import { CopSession, type SessionState } from '../../../lib/cassis/cop/session'
import { offerExpirySecs, offerMsat } from '../../../lib/cassis/cop/offer'
import { unixNow, type PayableInvoice } from '../../../lib/cassis/payer'
import SurfaceView from './Surface'

const MEDIA_COMPONENTS = new Set(['Image', 'Video', 'AudioPlayer'])

const EMPTY_STATE: SessionState = { status: 'open', surfaces: [], invoiceSeq: 0, invoiceRequestSeq: 0 }
const noSubscription = () => () => {}

type PayState =
  | { kind: 'idle' }
  | { kind: 'ready'; payable: PayableInvoice; memo?: string }
  | { kind: 'paying'; payable: PayableInvoice; memo?: string }
  | { kind: 'paid'; payable: PayableInvoice; memo?: string }
  | { kind: 'error'; error: string; payable?: PayableInvoice; memo?: string }

type OfferState =
  { kind: 'idle' } | { kind: 'open' } | { kind: 'accepting' } | { kind: 'sent' } | { kind: 'error'; error: string }

export default function Order() {
  const { orderInfo, setOrderInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { available, openOrder, preparePayment, pay, issueInvoice } = useContext(CassisContext)
  const { fromFiatAmount } = useContext(FiatContext)
  const { t } = useTranslation()

  const [uri, uriError] = useMemo((): [CopUri | undefined, string] => {
    if (!orderInfo?.uri) return [undefined, '']
    try {
      return [parseCopUri(orderInfo.uri), '']
    } catch (err) {
      return [undefined, extractError(err)]
    }
  }, [orderInfo?.uri])

  const [session, setSession] = useState<CopSession>()
  const [flowId, setFlowId] = useState(orderInfo?.flowId)
  const [connectError, setConnectError] = useState('')
  const [connecting, setConnecting] = useState(false)
  const [mediaAllowed, setMediaAllowed] = useState(false)
  const [actionError, setActionError] = useState('')
  const [pendingUrl, setPendingUrl] = useState<string>()
  const [payState, setPayState] = useState<PayState>({ kind: 'idle' })
  const [offerState, setOfferState] = useState<OfferState>({ kind: 'idle' })

  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getState ?? (() => EMPTY_STATE))

  const connect = useCallback(async () => {
    if (!uri || !available) return
    setConnecting(true)
    setConnectError('')
    try {
      const opened = await openOrder(uri, flowId)
      setFlowId(opened.flow.id)
      setSession(opened.session)
    } catch (err) {
      consoleError(err, 'cassis: opening order')
      setConnectError(extractError(err))
    } finally {
      setConnecting(false)
    }
  }, [uri, available, flowId, openOrder])

  useEffect(() => {
    if (!session) connect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, available])

  useEffect(() => () => session?.close(), [session])

  // A new invoice opens the payment screen; a later one replaces an unpaid one.
  const lastInvoiceSeq = useRef(0)
  useEffect(() => {
    const message = state.invoice
    if (!message || state.invoiceSeq === lastInvoiceSeq.current) return
    lastInvoiceSeq.current = state.invoiceSeq
    if (payState.kind === 'paying') return
    preparePayment(message.invoice)
      .then((payable) => setPayState({ kind: 'ready', payable, memo: message.memo }))
      .catch((err) =>
        setPayState({ kind: 'error', error: t('order.notPayable', { reason: extractError(err) }), memo: message.memo }),
      )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.invoiceSeq])

  const lastOfferSeq = useRef(0)
  useEffect(() => {
    if (!state.invoiceRequest || state.invoiceRequestSeq === lastOfferSeq.current) return
    lastOfferSeq.current = state.invoiceRequestSeq
    setOfferState({ kind: 'open' })
  }, [state.invoiceRequestSeq, state.invoiceRequest])

  const handleBack = () => {
    session?.close()
    setOrderInfo(undefined)
    navigate(Pages.Wallet)
  }

  const handlePay = async () => {
    if (payState.kind !== 'ready') return
    const { payable, memo } = payState
    setPayState({ kind: 'paying', payable, memo })
    try {
      await pay(payable, flowId)
      setPayState({ kind: 'paid', payable, memo })
    } catch (err) {
      consoleError(err, 'cassis: paying invoice')
      setPayState({ kind: 'error', error: extractError(err), payable, memo })
    }
  }

  const offer = state.invoiceRequest
  const offeredMsat = offer ? offerMsat(offer.amount, offer.currency, fromFiatAmount) : undefined

  const handleAcceptOffer = async () => {
    if (!session || !offer || offeredMsat === undefined) return
    setOfferState({ kind: 'accepting' })
    try {
      const invoice = await issueInvoice({
        amountMsat: offeredMsat,
        description: offer.memo,
        expiresAt: unixNow() + offerExpirySecs(offer.expiresIn),
        flowId,
      })
      await session.sendInvoice(JSON.stringify(invoice))
      setOfferState({ kind: 'sent' })
    } catch (err) {
      consoleError(err, 'cassis: answering an offer')
      setOfferState({ kind: 'error', error: extractError(err) })
    }
  }

  const handleDeclineOffer = () => {
    session?.dismissInvoiceRequest()
    setOfferState({ kind: 'idle' })
  }

  const hasMedia = state.surfaces.some((surface) =>
    Object.values(surface.components).some((component) => MEDIA_COMPONENTS.has(component.component)),
  )
  const serverName = uri?.name ?? t('order.unnamedServer')

  const body = () => {
    if (!available) return <ErrorMessage error text={t('order.unavailable')} />
    if (uriError) return <ErrorMessage error text={t('order.invalidUri', { error: uriError })} />
    if (connecting && !session) return <LoadingLogo text={t('order.connecting', { name: serverName })} />
    return (
      <FlexCol gap='1rem'>
        {connectError ? <ErrorMessage error text={t('order.failed', { error: connectError })} /> : null}
        {state.status === 'failed' ? (
          <ErrorMessage error text={t('order.failed', { error: state.error ?? '' })} />
        ) : null}
        {actionError ? <ErrorMessage error text={actionError} /> : null}
        {state.status === 'closed' ? (
          <Text color='neutral-500' small wrap>
            {t('order.closed')}
          </Text>
        ) : null}
        {hasMedia && !mediaAllowed ? (
          <FlexCol gap='0.5rem'>
            <Text color='neutral-500' small wrap>
              {t('order.mediaHidden')}
            </Text>
            <Button variant='outline' label={t('order.loadMedia')} onClick={() => setMediaAllowed(true)} />
          </FlexCol>
        ) : null}
        {session && state.surfaces.length === 0 && state.status === 'open' ? (
          <Text color='neutral-500' small>
            {t('order.nothingYet')}
          </Text>
        ) : null}
        {session
          ? state.surfaces.map((surface) => (
              <div key={surface.id} className='rounded-2xl border border-neutral-200 p-4'>
                <SurfaceView
                  surface={surface}
                  session={session}
                  mediaAllowed={mediaAllowed}
                  onOpenUrl={setPendingUrl}
                  onError={setActionError}
                />
              </div>
            ))
          : null}
        {(connectError || state.status !== 'open') && uri ? (
          <Button
            variant='outline'
            label={t('order.reconnect')}
            disabled={connecting}
            onClick={() => {
              setSession(undefined)
              connect()
            }}
          />
        ) : null}
      </FlexCol>
    )
  }

  const payable = payState.kind === 'idle' ? undefined : payState.payable
  const invoice = payable?.invoice

  return (
    <>
      <Header text={uri?.name ?? t('order.title')} back={handleBack} />
      <Content>
        <Padded>
          {uri?.name ? (
            <div className='mb-3'>
              <Text color='neutral-500' tiny wrap>
                {t('order.unverifiedName')}
              </Text>
            </div>
          ) : null}
          {body()}
        </Padded>
      </Content>

      <SheetModal
        isOpen={payState.kind !== 'idle'}
        onClose={() => payState.kind !== 'paying' && setPayState({ kind: 'idle' })}
      >
        <FlexCol gap='1rem'>
          <Text bold big>
            {payState.kind === 'paid' ? t('order.paid') : t('order.payTitle')}
          </Text>
          {invoice ? (
            <Table
              data={[
                [t('common.amount'), prettyAmount(payable.sats)],
                [t('order.payee'), prettyLongText(invoice.payee)],
                ...(invoice.description ? ([[t('order.description'), invoice.description]] as [string, string][]) : []),
                [t('order.expires'), new Date(invoice.expires_at * 1000).toLocaleString()],
              ]}
            />
          ) : null}
          {payState.kind !== 'idle' && payState.memo ? (
            <Text color='neutral-500' small wrap>
              {t('order.merchantNote')}: {payState.memo}
            </Text>
          ) : null}
          {payState.kind === 'error' ? <ErrorMessage error text={payState.error} /> : null}
          {payState.kind === 'paid' ? (
            <Text small wrap>
              {t('order.paidDetail')}
            </Text>
          ) : null}
          {payState.kind === 'ready' || payState.kind === 'paying' ? (
            <Button
              main
              label={
                payState.kind === 'paying'
                  ? t('order.paying')
                  : t('order.payNow', { amount: prettyAmount(payState.payable.sats) })
              }
              loading={payState.kind === 'paying'}
              disabled={payState.kind === 'paying'}
              onClick={handlePay}
            />
          ) : null}
          {payState.kind !== 'paying' ? (
            <Button variant='ghost' label={t('common.close')} onClick={() => setPayState({ kind: 'idle' })} />
          ) : null}
        </FlexCol>
      </SheetModal>

      <SheetModal isOpen={offerState.kind !== 'idle'} onClose={handleDeclineOffer}>
        <FlexCol gap='1rem'>
          <Text bold big>
            {t('order.offerTitle')}
          </Text>
          {offer ? (
            <Table
              data={[
                [
                  t('order.offerAmount'),
                  offeredMsat !== undefined
                    ? `${prettyAmount(Math.floor(offeredMsat / 1000))} (${offer.amount} ${offer.currency})`
                    : `${offer.amount} ${offer.currency}`,
                ],
                ...(offer.memo ? ([[t('order.merchantNote'), offer.memo]] as [string, string][]) : []),
              ]}
            />
          ) : null}
          {offer && offeredMsat === undefined ? (
            <ErrorMessage error text={t('order.offerUnsupported', { currency: offer.currency })} />
          ) : null}
          {offerState.kind === 'error' ? <ErrorMessage error text={offerState.error} /> : null}
          {offerState.kind === 'sent' ? (
            <Text small wrap>
              {t('order.offerSent')} {t('order.keepOpen')}
            </Text>
          ) : (
            <>
              <Button
                main
                label={offerState.kind === 'accepting' ? t('order.accepting') : t('order.accept')}
                loading={offerState.kind === 'accepting'}
                disabled={offerState.kind === 'accepting' || offeredMsat === undefined}
                onClick={handleAcceptOffer}
              />
              <Button variant='ghost' label={t('order.decline')} onClick={handleDeclineOffer} />
            </>
          )}
          {offerState.kind === 'sent' ? (
            <Button variant='ghost' label={t('common.close')} onClick={() => setOfferState({ kind: 'idle' })} />
          ) : null}
        </FlexCol>
      </SheetModal>

      <SheetModal isOpen={pendingUrl !== undefined} onClose={() => setPendingUrl(undefined)}>
        <FlexCol gap='1rem'>
          <Text bold wrap>
            {pendingUrl ? t('order.openLink', { host: new URL(pendingUrl).host }) : ''}
          </Text>
          <Text color='neutral-500' small wrap>
            {pendingUrl}
          </Text>
          <Button
            main
            label={t('common.continue')}
            onClick={() => {
              if (pendingUrl) window.open(pendingUrl, '_blank', 'noopener,noreferrer')
              setPendingUrl(undefined)
            }}
          />
          <Button variant='ghost' label={t('common.cancel')} onClick={() => setPendingUrl(undefined)} />
        </FlexCol>
      </SheetModal>
    </>
  )
}
