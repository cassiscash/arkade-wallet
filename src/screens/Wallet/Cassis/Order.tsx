/**
 * A Cassis flow: a merchant's order page streamed over the Cassis Order
 * Protocol, with the wallet's own payment screen for the invoices it sends and
 * the money it offers; or, for a bare Cassis invoice, just the payment screen.
 *
 * The page is the merchant's (see `Hyper`); the payment screen is the
 * wallet's, and reads amount, payee and expiry from the invoice alone. The last
 * screen of a flow is kept, to look at offline or once the server forgot it.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ResolvedTree } from 'hypereffect/client'
import type { JsonObject } from 'hypereffect'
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
import { useTranslation } from '../../../providers/language'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import { prettyAmount, prettyLongText } from '../../../lib/format'
import { resolveOrder } from '../../../lib/cassis/cop/web'
import { isCassisInvoice } from '../../../lib/cassis/input'
import { formatCopUri, uriName, type CopUri } from '../../../lib/cassis/cop/uri'
import { SESSION_NOT_FOUND, type CopSession, type CopState, type InvoiceRequest } from '../../../lib/cassis/cop/session'
import type { PaymentOffer } from '../../../lib/cassis/payer'
import { orders, saveSnapshot, singleUseOrderFor } from '../../../lib/cassis/store'
import Hyper, { hasRemoteMedia } from './Hyper'
import PaySheet from './PaySheet'

const CLOSED_STATE: CopState = { status: 'closed', hasMetadata: false, revision: 0 }
const noSubscription = () => () => {}

/** A bare Cassis invoice, pasted or scanned. */
const invoiceIn = (input: string): unknown => (isCassisInvoice(input) ? JSON.parse(input.trim()) : undefined)

type OfferState =
  | { kind: 'idle' }
  | { kind: 'open'; request: InvoiceRequest }
  | { kind: 'accepting'; request: InvoiceRequest }
  | { kind: 'sent'; request: InvoiceRequest }
  | { kind: 'error'; request: InvoiceRequest; error: string }

export default function CassisOrder() {
  const { orderInfo, setOrderInfo } = useContext(FlowContext)
  const { goBack, navigate } = useContext(NavigationContext)
  const { available, openOrder, readOffer, invoiceForOffer } = useContext(CassisContext)
  const { t } = useTranslation()

  const input = orderInfo?.input ?? ''
  const bareInvoice = useMemo(() => invoiceIn(input), [input])

  const [uri, setUri] = useState<CopUri>()
  const [uriError, setUriError] = useState('')
  const [sessionId, setSessionId] = useState(orderInfo?.session)
  const [session, setSession] = useState<CopSession>()
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState('')
  const [remoteMedia, setRemoteMedia] = useState(false)
  const [offer, setOffer] = useState<PaymentOffer>()
  const [payOpen, setPayOpen] = useState(false)
  const offerPaid = useRef(false)
  const [notPayable, setNotPayable] = useState<string>()
  const [offerState, setOfferState] = useState<OfferState>({ kind: 'idle' })
  const [pendingUrl, setPendingUrl] = useState<string>()

  const state = useSyncExternalStore(session?.subscribe ?? noSubscription, session?.getState ?? (() => CLOSED_STATE))

  // What was scanned or typed, as a connection URI (fetching a web address).
  useEffect(() => {
    if (!input || bareInvoice) return
    let cancelled = false
    setUriError('')
    resolveOrder(input)
      .then((resolved) => !cancelled && setUri(resolved))
      .catch((err) => !cancelled && setUriError(extractError(err)))
    return () => {
      cancelled = true
    }
  }, [input, bareInvoice])

  // A bare invoice goes straight to the payment screen.
  useEffect(() => {
    if (!bareInvoice || !available) return
    setPayOpen(true)
    readOffer(bareInvoice)
      .then(setOffer)
      .catch((err) => setNotPayable(extractError(err)))
  }, [bareInvoice, available, readOffer])

  const connect = useCallback(
    async (target: CopUri, resume: string | undefined) => {
      setConnecting(true)
      setConnectError('')
      try {
        const opened = await openOrder(target, resume)
        setSessionId(opened.record.session)
        setSession(opened.session)
      } catch (err) {
        consoleError(err, 'cassis: opening order')
        setConnectError(extractError(err))
      } finally {
        setConnecting(false)
      }
    },
    [openOrder],
  )

  useEffect(() => {
    if (!uri || !available || session || connecting) return
    // Scanning a single-use URI again goes back to the flow it started.
    const resume = sessionId ?? singleUseOrderFor(formatCopUri(uri))?.session
    connect(uri, resume)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uri, available])

  useEffect(() => () => session?.close(), [session])

  // What the server sends besides the page.
  useEffect(() => {
    if (!session) return
    return session.onEvent((event) => {
      if (event.kind === 'invoice') {
        // A new invoice replaces an unpaid earlier one.
        setNotPayable(undefined)
        setPayOpen(true)
        offerPaid.current = false
        readOffer(event.invoice)
          .then(setOffer)
          .catch((err) => {
            setOffer(undefined)
            setNotPayable(extractError(err))
          })
      } else if (event.kind === 'invoicerequest') {
        setOfferState({ kind: 'open', request: event.request })
      } else if (event.kind === 'open') {
        try {
          const url = new URL(event.url)
          if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:') {
            setPendingUrl(url.href)
          }
        } catch {
          // Not a URL: nothing to open.
        }
      }
    })
  }, [session, readOffer])

  // Keep the last screen, to show offline or once the server forgot the flow.
  const tree: ResolvedTree[] = useMemo(() => (session ? session.tree() : []), [session, state.revision])
  const lastSaved = useRef(0)
  useEffect(() => {
    if (!session || tree.length === 0) return
    const now = Date.now()
    if (now - lastSaved.current < 2_000 && state.status === 'open') return
    lastSaved.current = now
    saveSnapshot(session.session, tree)
  }, [session, tree, state.status])

  const record = sessionId ? orders.get(sessionId) : undefined
  const snapshot = record?.snapshot
  const shownTree = tree.length > 0 ? tree : (snapshot ?? [])
  const live = Boolean(session) && state.status === 'open' && tree.length > 0
  const name = (session?.name ?? record?.name ?? (uri ? uriName(uri) : undefined))?.slice(0, 80)

  const handleBack = () => {
    if (session && tree.length > 0) saveSnapshot(session.session, tree)
    session?.close()
    setOrderInfo(undefined)
    if (orderInfo?.back) goBack()
    else navigate(Pages.Wallet)
  }

  const handleAcceptOffer = async () => {
    if (!session || (offerState.kind !== 'open' && offerState.kind !== 'error')) return
    const { request } = offerState
    setOfferState({ kind: 'accepting', request })
    try {
      const invoice = await invoiceForOffer({
        amountSat: request.amountSat,
        description: request.description,
        peer: name,
        copSession: session.session,
      })
      await session.sendInvoice(invoice as unknown as JsonObject)
      setOfferState({ kind: 'sent', request })
    } catch (err) {
      consoleError(err, 'cassis: answering an invoice request')
      setOfferState({ kind: 'error', request, error: extractError(err) })
    }
  }

  const body = () => {
    if (!available) return <ErrorMessage error text={t('cassis.unavailable')} />
    if (bareInvoice) return null
    if (uriError) return <ErrorMessage error text={t('cassis.invalidAddress', { error: uriError })} />
    if ((connecting || !uri) && shownTree.length === 0) {
      return <LoadingLogo text={t('cassis.connecting', { name: name ?? t('cassis.merchant') })} />
    }
    const notFound = state.closeReason === SESSION_NOT_FOUND
    return (
      <FlexCol gap='1rem'>
        {connectError ? <ErrorMessage error text={t('cassis.failed', { error: connectError })} /> : null}
        {session && state.status === 'closed' ? (
          <Text color='neutral-500' small wrap>
            {notFound
              ? t('cassis.sessionNotFound')
              : state.closeReason
                ? t('cassis.closedReason', { reason: state.closeReason })
                : t('cassis.closed')}
          </Text>
        ) : null}
        {!live && shownTree.length > 0 ? (
          <Text color='neutral-500' tiny wrap>
            {t('cassis.lastScreen')}
          </Text>
        ) : null}
        {hasRemoteMedia(shownTree) && !remoteMedia ? (
          <FlexCol gap='0.5rem'>
            <Text color='neutral-500' small wrap>
              {t('cassis.mediaHidden')}
            </Text>
            <Button variant='outline' label={t('cassis.loadMedia')} onClick={() => setRemoteMedia(true)} />
          </FlexCol>
        ) : null}
        {session && live === false && state.status === 'open' && !snapshot ? (
          <Text color='neutral-500' small>
            {t('cassis.nothingYet')}
          </Text>
        ) : null}
        {shownTree.length > 0 ? (
          <div className='rounded-2xl border border-neutral-300 p-4 dark:border-neutral-700'>
            <Hyper tree={shownTree} host={live ? session : undefined} remoteMedia={remoteMedia} />
          </div>
        ) : null}
        {offer && !payOpen && state.status === 'open' ? (
          <Button variant='outline' label={t('cassis.payInvoice')} onClick={() => setPayOpen(true)} />
        ) : null}
        {uri && !connecting && (connectError || state.status === 'closed') && !notFound ? (
          <Button
            variant='outline'
            label={t('cassis.reconnect')}
            onClick={() => {
              setSession(undefined)
              connect(uri, sessionId)
            }}
          />
        ) : null}
      </FlexCol>
    )
  }

  const request = offerState.kind === 'idle' ? undefined : offerState.request

  return (
    <>
      <Header text={name ?? t('cassis.orderTitle')} back={handleBack} />
      <Content>
        <Padded>
          {name && !session?.getState().hasMetadata ? (
            <div className='mb-3'>
              <Text color='neutral-500' tiny wrap>
                {t('cassis.unverifiedName')}
              </Text>
            </div>
          ) : null}
          {uri ? (
            <div className='mb-3'>
              <Text color='neutral-500' tiny wrap>
                {t('cassis.server', { id: prettyLongText(uri.endpoint, 8) })}
              </Text>
            </div>
          ) : null}
          {body()}
        </Padded>
      </Content>

      <PaySheet
        open={payOpen}
        offer={offer}
        notPayable={notPayable}
        peer={name}
        copSession={session?.session}
        onClose={() => {
          // The invoice stays attached to the flow, to pay later while it is open.
          setPayOpen(false)
          setNotPayable(undefined)
          if (offerPaid.current) setOffer(undefined)
          if (bareInvoice) handleBack()
        }}
        onPaid={() => (offerPaid.current = true)}
      />

      <SheetModal
        isOpen={offerState.kind !== 'idle'}
        onClose={() => offerState.kind !== 'accepting' && setOfferState({ kind: 'idle' })}
        ariaLabel={t('cassis.offerTitle')}
      >
        <FlexCol gap='1rem'>
          <Text bold big>
            {t('cassis.offerTitle')}
          </Text>
          {request ? (
            <Table
              data={[
                [t('cassis.offerFrom'), name ?? t('cassis.merchant')],
                [t('cassis.amount'), prettyAmount(request.amountSat)],
                ...(request.description
                  ? ([[t('cassis.description'), request.description]] as [string, string][])
                  : []),
              ]}
            />
          ) : null}
          {offerState.kind === 'error' ? <ErrorMessage error text={offerState.error} /> : null}
          {offerState.kind === 'sent' ? (
            <Text small wrap>
              {t('cassis.offerSent')}
            </Text>
          ) : (
            <>
              <Button
                main
                label={offerState.kind === 'accepting' ? t('cassis.accepting') : t('cassis.accept')}
                loading={offerState.kind === 'accepting'}
                disabled={offerState.kind === 'accepting' || !live}
                onClick={handleAcceptOffer}
              />
              <Button variant='ghost' label={t('cassis.decline')} onClick={() => setOfferState({ kind: 'idle' })} />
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
            {pendingUrl ? t('cassis.openLink', { host: new URL(pendingUrl).host || pendingUrl }) : ''}
          </Text>
          <Text color='neutral-500' small wrap>
            {pendingUrl ?? ''}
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
