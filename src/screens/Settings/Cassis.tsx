/**
 * Cassis in settings: the payments made and received over Cassis (with what
 * stays locked and until when), the order flows to reopen, the merchants to
 * start new ones with, and the nostr relays routes are read from.
 */
import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import Header from './Header'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import FlexCol from '../../components/FlexCol'
import FlexRow from '../../components/FlexRow'
import Text from '../../components/Text'
import Button from '../../components/Button'
import Input from '../../components/Input'
import ErrorMessage from '../../components/Error'
import { FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { CassisContext } from '../../providers/cassis'
import { useTranslation } from '../../providers/language'
import { hapticLight } from '../../lib/haptics'
import { prettyAgo, prettyAmount, prettyLongText } from '../../lib/format'
import { satsForMsat } from '../../lib/cassis/arkade'
import { networkName } from '../../lib/cassis/network'
import {
  DEFAULT_RELAYS,
  getRelays,
  merchants,
  normalizeRelay,
  orders,
  payments,
  setRelays,
  subscribeStore,
  type PaymentRecord,
  type ReceivedStatus,
  type SentStatus,
} from '../../lib/cassis/store'

let version = 0
const subscribe = (listener: () => void) =>
  subscribeStore(() => {
    version++
    listener()
  })

const Section = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <FlexCol gap='0.5rem'>
    <Text bold>{title}</Text>
    {children}
  </FlexCol>
)

const rowClass =
  'flex w-full flex-col items-start gap-1 rounded-xl border border-neutral-200 p-3 text-left dark:border-neutral-800'

export default function Cassis() {
  const { setOrderInfo } = useContext(FlowContext)
  const { navigate } = useContext(NavigationContext)
  const { available, network } = useContext(CassisContext)
  const { t } = useTranslation()
  const revision = useSyncExternalStore(subscribe, () => version)
  const [relayInput, setRelayInput] = useState('')
  const [relayError, setRelayError] = useState('')

  const allPayments = useMemo(() => payments.list().sort((a, b) => b.createdAt - a.createdAt), [revision])
  const allOrders = useMemo(() => orders.list().sort((a, b) => b.lastOpenedAt - a.lastOpenedAt), [revision])
  const allMerchants = useMemo(() => merchants.list().sort((a, b) => b.lastUsedAt - a.lastUsedAt), [revision])
  const relays = useMemo(() => getRelays(), [revision])

  const open = (input: string, session?: string) => {
    hapticLight()
    setOrderInfo({ input, session })
    navigate(Pages.CassisOrder)
  }

  const status = (record: PaymentRecord): string => {
    if (record.direction === 'received') {
      const received: Record<ReceivedStatus, string> = {
        pending: t('cassis.received_pending'),
        completed: t('cassis.received_completed'),
        expired: t('cassis.received_expired'),
      }
      return received[record.status]
    }
    if ((record.status === 'pending' || record.status === 'funding') && record.htlc) {
      return t('cassis.lockedUntil', { time: new Date(record.htlc.expiry * 1000).toLocaleString() })
    }
    const sent: Record<SentStatus, string> = {
      funding: t('cassis.sent_funding'),
      pending: t('cassis.sent_pending'),
      completed: t('cassis.sent_completed'),
      refunded: t('cassis.sent_refunded'),
      failed: t('cassis.sent_failed'),
    }
    return sent[record.status]
  }

  const addRelay = () => {
    const relay = normalizeRelay(relayInput)
    if (!relay) return setRelayError(t('cassis.invalidRelay'))
    setRelays([...new Set([...relays, relay])])
    setRelayInput('')
    setRelayError('')
  }

  return (
    <>
      <Header text={t('settings.cassis')} back />
      <Content>
        <Padded>
          <FlexCol gap='1.5rem'>
            <Text small wrap color='neutral-500'>
              {available && network
                ? t('cassis.settingsIntro', { network: networkName(network) })
                : t('cassis.unavailable')}
            </Text>
            {available ? (
              <Button label={t('cassis.receiveTitle')} onClick={() => navigate(Pages.CassisReceive)} secondary />
            ) : null}

            <Section title={t('cassis.payments')}>
              {allPayments.length === 0 ? (
                <Text color='neutral-500' small>
                  {t('cassis.noPayments')}
                </Text>
              ) : (
                allPayments.map((record) => (
                  <div key={record.paymentHash} className={rowClass}>
                    <FlexRow between>
                      <Text bold small>
                        {record.direction === 'sent' ? '−' : '+'}
                        {prettyAmount(satsForMsat(record.amountMsat))}
                      </Text>
                      <Text tiny color='neutral-500'>
                        {prettyAgo(record.createdAt)}
                      </Text>
                    </FlexRow>
                    <Text tiny wrap>
                      {[record.peer, record.description, record.direction === 'received' ? record.note : undefined]
                        .filter(Boolean)
                        .join(' · ') || prettyLongText(record.paymentHash, 8)}
                    </Text>
                    <Text tiny color='neutral-500' wrap>
                      {status(record)}
                    </Text>
                    {record.direction === 'sent' && record.route.length > 0 ? (
                      <Text tiny color='neutral-500' wrap>
                        {t('cassis.route')}:{' '}
                        {record.route
                          .map((hop) => `${hop.name ?? hop.node.slice(0, 8)} (${networkName(hop.to)})`)
                          .join(' → ')}
                      </Text>
                    ) : null}
                    {record.error && record.status !== 'completed' ? (
                      <Text tiny color='red-500' wrap>
                        {record.error}
                      </Text>
                    ) : null}
                  </div>
                ))
              )}
            </Section>

            <Section title={t('cassis.orders')}>
              {allOrders.length === 0 ? (
                <Text color='neutral-500' small>
                  {t('cassis.noOrders')}
                </Text>
              ) : (
                allOrders.map((record) => (
                  <button
                    key={record.session}
                    type='button'
                    className={rowClass}
                    onClick={() => open(record.uri, record.session)}
                  >
                    <Text bold small>
                      {record.name ?? t('cassis.merchant')}
                    </Text>
                    <Text tiny color='neutral-500' wrap>
                      {[
                        prettyAgo(record.lastOpenedAt),
                        record.paid.length ? t('cassis.paidCount', { count: record.paid.length }) : '',
                        record.issued.length ? t('cassis.issuedCount', { count: record.issued.length }) : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </button>
                ))
              )}
            </Section>

            {allMerchants.length > 0 ? (
              <Section title={t('cassis.merchants')}>
                {allMerchants.map((record) => (
                  <div key={record.uri} className={rowClass}>
                    <Text bold small>
                      {record.label ?? record.name ?? t('cassis.merchant')}
                    </Text>
                    <FlexRow gap='0.5rem'>
                      <Button label={t('cassis.newOrder')} onClick={() => open(record.uri)} secondary />
                      <Button label={t('cassis.forget')} onClick={() => merchants.remove(record.uri)} variant='ghost' />
                    </FlexRow>
                  </div>
                ))}
              </Section>
            ) : null}

            <Section title={t('cassis.relays')}>
              <Text tiny color='neutral-500' wrap>
                {t('cassis.relaysHint')}
              </Text>
              {relays.map((relay) => (
                <FlexRow key={relay} between>
                  <Text small>{relay.replace(/^wss:\/\//, '')}</Text>
                  <Button
                    label={t('cassis.remove')}
                    variant='ghost'
                    onClick={() => setRelays(relays.filter((r) => r !== relay))}
                  />
                </FlexRow>
              ))}
              <Input
                label={t('cassis.addRelay')}
                placeholder='relay.example.com'
                value={relayInput}
                onChange={(value: string) => setRelayInput(value)}
                onEnter={addRelay}
              />
              {relayError ? <ErrorMessage error text={relayError} /> : null}
              <FlexRow gap='0.5rem'>
                <Button label={t('cassis.addRelay')} onClick={addRelay} disabled={!relayInput.trim()} secondary />
                <Button label={t('cassis.defaultRelays')} onClick={() => setRelays(DEFAULT_RELAYS)} variant='ghost' />
              </FlexRow>
            </Section>
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
