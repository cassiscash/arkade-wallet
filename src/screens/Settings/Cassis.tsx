/**
 * Cassis in settings: the nostr relays router announcements are read from,
 * which decide how invoices on other networks can be paid.
 */
import { useContext, useMemo, useState, useSyncExternalStore } from 'react'
import Header from './Header'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import FlexCol from '../../components/FlexCol'
import Button from '../../components/Button'
import Input from '../../components/Input'
import ErrorMessage from '../../components/Error'
import { CassisContext } from '../../providers/cassis'
import { useTranslation } from '../../providers/language'
import { hapticLight } from '../../lib/haptics'
import { networkName } from '../../lib/cassis/network'
import { DEFAULT_RELAYS, getRelays, normalizeRelay, setRelays, subscribeStore } from '../../lib/cassis/store'

let version = 0
const subscribe = (listener: () => void) =>
  subscribeStore(() => {
    version++
    listener()
  })

export default function Cassis() {
  const { available, network } = useContext(CassisContext)
  const { t } = useTranslation()
  const revision = useSyncExternalStore(subscribe, () => version)
  const [relayInput, setRelayInput] = useState('')
  const [relayError, setRelayError] = useState('')

  const relays = useMemo(() => getRelays(), [revision])
  const isDefault = relays.length === DEFAULT_RELAYS.length && relays.every((relay, i) => relay === DEFAULT_RELAYS[i])

  const addRelay = () => {
    const relay = normalizeRelay(relayInput)
    if (!relay) return setRelayError(t('cassis.invalidRelay'))
    hapticLight()
    setRelays([...new Set([...relays, relay])])
    setRelayInput('')
    setRelayError('')
  }

  const removeRelay = (relay: string) => {
    hapticLight()
    setRelays(relays.filter((r) => r !== relay))
  }

  return (
    <>
      <Header text={t('settings.cassis')} back />
      <Content>
        <Padded>
          <FlexCol gap='1rem' className='settings-page'>
            <p className='settings-section-label'>
              {available && network
                ? t('cassis.settingsIntro', { network: networkName(network) })
                : t('cassis.unavailable')}
            </p>
            <section className='settings-section'>
              <p className='settings-section-label'>{t('cassis.relays')}</p>
              <div className='settings-row-group'>
                {relays.length === 0 ? (
                  <div className='flex min-h-14 items-center px-3 text-sm opacity-60'>{t('cassis.noRelays')}</div>
                ) : (
                  relays.map((relay) => (
                    <div
                      key={relay}
                      className='flex min-h-14 items-center justify-between gap-3 border-t border-neutral-500/10 px-3 py-2 first:border-t-0'
                    >
                      <span className='min-w-0 truncate'>{relay.replace(/^wss:\/\//, '')}</span>
                      <button
                        type='button'
                        className='shrink-0 rounded-lg px-2 py-1 text-sm text-red-500 focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:outline-none'
                        aria-label={t('cassis.removeRelay', { relay })}
                        onClick={() => removeRelay(relay)}
                      >
                        {t('cassis.remove')}
                      </button>
                    </div>
                  ))
                )}
              </div>
              <p className='settings-section-label'>{t('cassis.relaysHint')}</p>
            </section>
            <section className='settings-section'>
              <Input
                label={t('cassis.addRelay')}
                placeholder='relay.example.com'
                value={relayInput}
                onChange={(value: string) => {
                  setRelayInput(value)
                  setRelayError('')
                }}
                onEnter={addRelay}
              />
              {relayError ? <ErrorMessage error text={relayError} /> : null}
              <Button label={t('cassis.addRelay')} onClick={addRelay} disabled={!relayInput.trim()} secondary />
              {isDefault ? null : (
                <Button label={t('cassis.defaultRelays')} onClick={() => setRelays(DEFAULT_RELAYS)} variant='ghost' />
              )}
            </section>
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
