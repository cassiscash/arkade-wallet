/**
 * The wallet's own payment screen for a Cassis invoice. Amount, payee and
 * expiry come from the invoice alone, never from the page it was sent with.
 *
 * Lists the ways to pay it, best first: directly when it accepts the wallet's
 * operator, else over routers, each with what it costs on top and how long it
 * is expected to take.
 */
import { useContext, useEffect, useState } from 'react'
import Button from '../../../components/Button'
import ErrorMessage from '../../../components/Error'
import FlexCol from '../../../components/FlexCol'
import SheetModal from '../../../components/SheetModal'
import Table from '../../../components/Table'
import Text from '../../../components/Text'
import { CassisContext } from '../../../providers/cassis'
import { useTranslation } from '../../../providers/language'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import { prettyAmount } from '../../../lib/format'
import { cn } from '@/lib/utils'
import { loadCassis } from '../../../lib/cassis/wasm'
import { networkName } from '../../../lib/cassis/network'
import { PayError, type PaymentOffer } from '../../../lib/cassis/payer'
import { routeCostMsat, routeWaitSecs, type PayRoute, type RouteFinder } from '../../../lib/cassis/routes'
import { satsForMsat } from '../../../lib/cassis/arkade'

/** Routes shown to choose from. */
const ROUTE_OPTIONS = 3

type State =
  | { kind: 'ready' }
  | { kind: 'paying' }
  | { kind: 'paid' }
  /** `locked`: coins stay locked until the HTLC expires, unless the payment goes through first. */
  | { kind: 'error'; error: string; locked: boolean }

interface RouteOption {
  route: PayRoute
  feeSats: number
  waitSecs: number
}

interface Props {
  open: boolean
  offer: PaymentOffer | undefined
  /** Why the invoice cannot be paid, when it cannot. */
  notPayable?: string
  peer?: string
  copSession?: string
  onClose: () => void
  onPaid?: () => void
}

const routeKey = (route: PayRoute) =>
  [route.network, ...route.hops.map((hop) => `${hop.node_pubkey}:${hop.from}:${hop.to}`)].join('|')

export default function PaySheet({ open, offer, notPayable, peer, copSession, onClose, onPaid }: Props) {
  const { routes, pay } = useContext(CassisContext)
  const { t } = useTranslation()
  const [state, setState] = useState<State>({ kind: 'ready' })
  const [finder, setFinder] = useState<RouteFinder>()
  const [options, setOptions] = useState<RouteOption[]>([])
  const [routesError, setRoutesError] = useState('')
  const [loadingRoutes, setLoadingRoutes] = useState(false)
  const [selected, setSelected] = useState(0)

  useEffect(() => {
    setState({ kind: 'ready' })
    setOptions([])
    setRoutesError('')
    setSelected(0)
    setFinder(undefined)
    if (!offer) return
    let cancelled = false
    setLoadingRoutes(true)
    ;(async () => {
      const cassis = await loadCassis()
      const found = await routes(offer)
      const list: RouteOption[] = []
      while (list.length < ROUTE_OPTIONS) {
        try {
          const route = await found.next()
          list.push({
            route,
            feeSats: satsForMsat(routeCostMsat(route)) - offer.sats,
            waitSecs: routeWaitSecs(cassis, route),
          })
          if (!cancelled) setOptions([...list])
        } catch (err) {
          if (list.length === 0 && !cancelled) setRoutesError(extractError(err))
          break
        }
      }
      if (!cancelled) setFinder(found)
    })()
      .catch((err) => !cancelled && setRoutesError(extractError(err)))
      .finally(() => !cancelled && setLoadingRoutes(false))
    return () => {
      cancelled = true
    }
  }, [offer, routes])

  const handlePay = async () => {
    if (!offer || !finder) return
    setState({ kind: 'paying' })
    try {
      await pay(offer, finder, options[selected]?.route, { peer, copSession })
      setState({ kind: 'paid' })
      onPaid?.()
    } catch (err) {
      consoleError(err, 'cassis: paying invoice')
      const locked = err instanceof PayError && (err.phase === 'execute' || err.phase === 'commit')
      setState({ kind: 'error', error: extractError(err), locked })
    }
  }

  const close = () => state.kind !== 'paying' && onClose()
  // Where the payee takes the payment, as the invoice lists them.
  const receivingNetworks = (paying: PaymentOffer['invoice']) =>
    [...new Set(paying.networks.map((entry) => networkName(entry.network)))].join(', ')
  const invoice = offer?.invoice
  const option = options[selected]

  const routeLabel = (route: PayRoute) =>
    route.hops.length === 0
      ? t('cassis.routeDirect')
      : t('cassis.routeVia', {
          count: route.hops.length,
          network: networkName(route.network),
        })

  return (
    <SheetModal isOpen={Boolean(open && (offer || notPayable))} onClose={close} ariaLabel={t('cassis.payTitle')}>
      <FlexCol gap='1rem'>
        <Text bold big>
          {state.kind === 'paid' ? t('cassis.paid') : t('cassis.payTitle')}
        </Text>
        {notPayable ? <ErrorMessage error text={t('cassis.notPayable', { reason: notPayable })} /> : null}
        {offer && invoice ? (
          <Table
            data={[
              [t('cassis.amount'), prettyAmount(offer.sats)],
              // Shown shortened by the table, copied in full.
              [t('cassis.payee'), offer.payee],
              ...(invoice.description ? ([[t('cassis.description'), invoice.description]] as [string, string][]) : []),
              [t('cassis.expires'), new Date(invoice.expires_at * 1000).toLocaleString()],
            ]}
          />
        ) : null}
        {invoice ? (
          // Out of the table, which would cut a long list in the middle.
          <FlexCol gap='0.25rem'>
            <Text small thin color='neutral-500'>
              {t('cassis.networks')}
            </Text>
            <Text small bold wrap>
              {receivingNetworks(invoice)}
            </Text>
          </FlexCol>
        ) : null}
        {offer && state.kind === 'ready' ? (
          <FlexCol gap='0.5rem'>
            <Text small bold>
              {t('cassis.routesAvailable')}
            </Text>
            {options.map((candidate, i) => (
              <button
                key={routeKey(candidate.route)}
                type='button'
                aria-pressed={i === selected}
                onClick={() => setSelected(i)}
                className={cn(
                  'flex w-full flex-col items-start gap-0.5 rounded-xl border p-3 text-left',
                  i === selected ? 'border-current' : 'border-neutral-300 dark:border-neutral-700',
                )}
              >
                <Text small bold>
                  {routeLabel(candidate.route)}
                </Text>
                <Text tiny color='neutral-500' wrap>
                  {[
                    candidate.feeSats > 0
                      ? t('cassis.fee', { fee: prettyAmount(candidate.feeSats) })
                      : t('cassis.noFee'),
                    candidate.waitSecs > 0 ? t('cassis.wait', { secs: candidate.waitSecs }) : '',
                    candidate.route.hops.map((hop) => networkName(hop.to)).join(' → '),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </button>
            ))}
            {loadingRoutes ? (
              <Text tiny color='neutral-500'>
                {t('cassis.findingRoutes')}
              </Text>
            ) : null}
            {routesError ? <ErrorMessage error text={t('cassis.noRoute', { reason: routesError })} /> : null}
          </FlexCol>
        ) : null}
        {state.kind === 'error' ? <ErrorMessage error text={state.error} /> : null}
        {state.kind === 'error' && state.locked ? (
          <Text small wrap>
            {t('cassis.lockedDetail')}
          </Text>
        ) : null}
        {state.kind === 'paid' ? (
          <Text small wrap>
            {t('cassis.paidDetail')}
          </Text>
        ) : null}
        {offer && (state.kind === 'ready' || state.kind === 'paying') ? (
          <Button
            main
            label={
              state.kind === 'paying'
                ? t('cassis.paying')
                : t('cassis.payNow', {
                    amount: prettyAmount(option ? satsForMsat(routeCostMsat(option.route)) : offer.sats),
                  })
            }
            loading={state.kind === 'paying'}
            disabled={state.kind === 'paying' || !option || !finder}
            onClick={handlePay}
          />
        ) : null}
        {state.kind !== 'paying' ? <Button variant='ghost' label={t('common.close')} onClick={onClose} /> : null}
      </FlexCol>
    </SheetModal>
  )
}
