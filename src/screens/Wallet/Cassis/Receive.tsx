/**
 * Receive over Cassis: a `cop://` link to the wallet's payment portal (see
 * `lib/cassis/portal`), for a set amount in sats or fiat or for what the payer
 * chooses. The link carries its terms, so a printed one keeps working while
 * the wallet is open. Payers' invoices are paid on the wallet's operator,
 * directly or over routers from any network they are on.
 */
import { useContext, useEffect, useState } from 'react'
import Header from '../../../components/Header'
import Content from '../../../components/Content'
import Padded from '../../../components/Padded'
import FlexCol from '../../../components/FlexCol'
import FlexRow from '../../../components/FlexRow'
import Text from '../../../components/Text'
import Button from '../../../components/Button'
import Input from '../../../components/Input'
import Toggle from '../../../components/Toggle'
import QrCode from '../../../components/QrCode'
import ErrorMessage from '../../../components/Error'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import { CassisContext } from '../../../providers/cassis'
import { ConfigContext } from '../../../providers/config'
import { useTranslation } from '../../../providers/language'
import { useCopyToClipboard } from '../../../hooks/useCopyToClipboard'
import { canBrowserShareData, shareData } from '../../../lib/share'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import { Currencies } from '../../../lib/types'
import { cn } from '@/lib/utils'
import type { LinkTerms } from '../../../lib/cassis/portal'

type Unit = 'sats' | Currencies

export default function CassisReceive() {
  const { available, receiveLink } = useContext(CassisContext)
  const { config } = useContext(ConfigContext)
  const { t } = useTranslation()
  const copyToClipboard = useCopyToClipboard()

  const fiat = config.currency !== Currencies.BTC ? config.currency : Currencies.USD
  const [unit, setUnit] = useState<Unit>('sats')
  const [amount, setAmount] = useState('')
  const [description, setDescription] = useState('')
  const [note, setNote] = useState(false)
  const [reuse, setReuse] = useState(false)
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  const [making, setMaking] = useState(false)

  const value = Number(amount.replace(',', '.'))
  const validAmount =
    amount.trim() === '' || (Number.isFinite(value) && value > 0 && (unit !== 'sats' || Number.isInteger(value)))

  // The link changes with its terms: drop a stale one.
  useEffect(() => setLink(''), [unit, amount, description, note, reuse])

  const make = async () => {
    setMaking(true)
    setError('')
    try {
      const terms: LinkTerms = {
        amount: amount.trim() === '' ? undefined : unit === 'sats' ? { sats: value } : { fiat: value, currency: unit },
        currency: amount.trim() === '' && unit !== 'sats' ? unit : undefined,
        description: description.trim() || undefined,
        note,
        reuse,
      }
      setLink(await receiveLink(terms))
    } catch (err) {
      consoleError(err, 'cassis: making a receive link')
      setError(extractError(err))
    } finally {
      setMaking(false)
    }
  }

  const share = async () => {
    if (canBrowserShareData({ text: link })) await shareData({ text: link }).catch(() => copyToClipboard(link))
    else await copyToClipboard(link)
  }

  return (
    <>
      <Header text={t('cassis.receiveTitle')} back />
      <Content>
        <Padded>
          {!available ? (
            <ErrorMessage error text={t('cassis.unavailable')} />
          ) : link ? (
            <FlexCol gap='1rem'>
              <QrCode value={link} />
              <Text small wrap color='neutral-500'>
                {t('cassis.receiveKeepOpen')}
              </Text>
              <button type='button' className='text-left' onClick={() => copyToClipboard(link)}>
                <Text tiny wrap>
                  {link}
                </Text>
              </button>
            </FlexCol>
          ) : (
            <FlexCol gap='1rem'>
              <Text small wrap color='neutral-500'>
                {t('cassis.receiveIntro')}
              </Text>
              <div role='radiogroup' aria-label={t('cassis.unit')} className='flex gap-2'>
                {(['sats', fiat] as Unit[]).map((option) => (
                  <button
                    key={option}
                    type='button'
                    role='radio'
                    aria-checked={unit === option}
                    onClick={() => setUnit(option)}
                    className={cn(
                      'rounded-lg border px-3 py-1',
                      unit === option ? 'border-current font-semibold' : 'border-neutral-300 dark:border-neutral-700',
                    )}
                  >
                    {option}
                  </button>
                ))}
              </div>
              <Input
                label={t('cassis.receiveAmount', { unit })}
                placeholder={t('cassis.receiveAmountHint')}
                value={amount}
                onChange={(next: string) => setAmount(next)}
                error={validAmount ? undefined : t('cassis.invalidAmount')}
              />
              <Input
                label={t('cassis.description')}
                value={description}
                maxLength={140}
                onChange={(next: string) => setDescription(next)}
              />
              <Toggle text={t('cassis.allowNote')} checked={note} onClick={() => setNote(!note)} />
              <Toggle
                text={t('cassis.reuse')}
                subtext={t('cassis.reuseHint')}
                checked={reuse}
                onClick={() => setReuse(!reuse)}
              />
              {error ? <ErrorMessage error text={error} /> : null}
            </FlexCol>
          )}
        </Padded>
      </Content>
      {available ? (
        <ButtonsOnBottom>
          {link ? (
            <FlexRow gap='0.75rem'>
              <Button label={t('cassis.newLink')} onClick={() => setLink('')} secondary />
              <Button label={t('receive.share')} onClick={share} />
            </FlexRow>
          ) : (
            <Button
              main
              label={making ? t('cassis.makingLink') : t('cassis.makeLink')}
              loading={making}
              disabled={making || !validAmount}
              onClick={make}
            />
          )}
        </ButtonsOnBottom>
      ) : null}
    </>
  )
}
