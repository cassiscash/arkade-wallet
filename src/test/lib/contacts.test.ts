import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { merchants, orders, payments, type OrderRecord } from '../../lib/cassis/store'
import {
  contactAddressForActivity,
  contactDisplayName,
  contactSuggestions,
  dismissSuggestion,
  isReusableContact,
  forgetContact,
  readContacts,
  readRecents,
  recordSentRecent,
  rememberSentDestination,
  saveContact,
  saveRecentAsContact,
  savableActivityAddress,
  sendDestination,
} from '../../lib/contacts'

const alice = 'alice@pay.example'
const bitcoin = 'bcrt1pj7fdvrpdsn0cl6722tmcvwcw4yqpe46020g43nhgzl90qq4aqjrs33du9f'
const ark =
  'tark1qplnj2gett9j483fchy6chaxn4y52c4g7n5djh9xua3ywdxw0ldatc3e9xcj9xpx0r5tmr0dgvu2f4s352muklg0tcxx0scnnkraajy9jgz4xl'
const invoice =
  'lnbcrt21u1p5tqtaypp56yzglgfgwsm5pd49996jqvtmpf8fqdk7cq2znnjw5c2j5t8ua38qdql2djkuepqw3hjqs2jfvsxzerywfjhxuccqz95xqztfsp586s5vpsdxt05rm7hr6ycwq5ffmnx2gngv820seugky6j6z2wxqwq9qxpqysgqepuxr82pvlp8lgj7nqu8yp2f5q32323jxddx9qgtjhfhsyzvftgkwx8qv4772fzz46pwyw5ex3u7lf7na8a8403ur3gyeu22gv29rpspefzz2y'
const baseTx = {
  amount: 1,
  boardingTxid: '',
  createdAt: 1,
  explorable: undefined,
  preconfirmed: false,
  redeemTxid: '',
  roundTxid: '',
  settled: true,
  type: 'sent' as const,
}

describe('contacts', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('records sends as recents, never straight into contacts', () => {
    recordSentRecent(bitcoin, 1000)
    recordSentRecent(alice)
    recordSentRecent(alice, 2000)

    expect(readRecents()).toMatchObject([
      { address: alice, sendCount: 2, lastSentAt: 2000 },
      { address: bitcoin, sendCount: 1, lastSentAt: 1000 },
    ])
    expect(readContacts()).toEqual([])
  })

  it('does not turn one-time payment instructions into recents', () => {
    recordSentRecent(invoice, 1000)
    recordSentRecent(`bitcoin:${bitcoin}?lightning=${invoice}`, 1000)
    expect(readRecents()).toEqual([])
  })

  it('promotes a recent to a contact, keeping its history, and deletes it', () => {
    recordSentRecent(bitcoin, 1000)
    saveRecentAsContact(bitcoin, 'Coffee')
    expect(readContacts()).toMatchObject([{ address: bitcoin, name: 'Coffee', sendCount: 1, lastSentAt: 1000 }])
    // the recent row stays: it is history, not a staging copy
    expect(readRecents()).toHaveLength(1)
    expect(forgetContact(bitcoin)).toBe(true)
    expect(readContacts()).toEqual([])
    expect(readRecents()).toHaveLength(1)
  })

  it('saves a reusable destination without a name', () => {
    saveContact(alice, 'Coffee shop')
    expect(readContacts()).toContainEqual({ address: alice, name: 'Coffee shop', sendCount: 0, lastSentAt: 0 })
    saveContact(alice, '')
    expect(readContacts()).toContainEqual({ address: alice, name: undefined, sendCount: 0, lastSentAt: 0 })
  })

  it('refuses to save a destination that cannot be reused', () => {
    expect(saveContact(invoice, 'One-time')).toBe(false)
    expect(readContacts()).toEqual([])
  })

  it('keeps a saved contact stats in step with later sends', () => {
    recordSentRecent(bitcoin, 1000)
    saveRecentAsContact(bitcoin, 'Coffee')
    recordSentRecent(bitcoin, 2000)
    expect(readContacts()).toMatchObject([{ address: bitcoin, sendCount: 2, lastSentAt: 2000 }])
  })

  it('a stale save tick never overwrites the name of a saved contact', () => {
    saveContact(alice, 'Alice')
    expect(rememberSentDestination({ lnUrl: alice, saveAsContact: { address: alice, name: 'Bob' } }, 5000)).toBe(false)
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice', sendCount: 1 }])
  })

  it('the save tick adds an unnamed contact only when none exists', () => {
    rememberSentDestination({ lnUrl: alice, saveAsContact: { address: alice, name: '' } }, 5000)
    expect(readContacts()).toMatchObject([{ address: alice, sendCount: 1, lastSentAt: 5000 }])
    expect(readContacts()[0].name).toBeUndefined()
  })

  it('saves the tick name only for the payee it was ticked for', () => {
    const tick = { address: alice, name: 'Alice' }
    expect(rememberSentDestination({ arkAddress: ark, saveAsContact: tick }, 5000)).toBe(false)
    expect(readContacts()).toEqual([])
    expect(readRecents()).toMatchObject([{ address: ark }])

    expect(rememberSentDestination({ lnUrl: alice, saveAsContact: tick }, 6000)).toBe(true)
    expect(readContacts()).toMatchObject([{ address: alice, name: 'Alice', sendCount: 1, lastSentAt: 6000 }])
  })

  it('keeps the contact key and history when its destination is edited', () => {
    recordSentRecent(bitcoin, 1000)
    saveContact(bitcoin, 'Coffee')
    saveContact(alice, 'Coffee', bitcoin)
    expect(readContacts()).toMatchObject([{ address: alice, sendCount: 1, lastSentAt: 1000, name: 'Coffee' }])
    expect(readContacts()).toHaveLength(1)
  })

  it('uses the entered reusable destination, not an invoice on the payment URI', () => {
    const raw = `bitcoin:${bitcoin}?ark=${ark}&lightning=${invoice}`
    const send = { recipient: raw, address: bitcoin, arkAddress: ark, invoice }
    expect(sendDestination(send)).toBe(ark)
    expect(sendDestination({ ...send, recipient: undefined })).toBe(ark)
    expect(sendDestination({ recipient: undefined, address: bitcoin, invoice })).toBe(bitcoin)
  })

  it('ignores malformed stored records and storage failures', () => {
    localStorage.setItem('contacts', '{bad json')
    expect(readContacts()).toEqual([])
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage full')
    })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })
    expect(() => recordSentRecent(alice, 0)).not.toThrow()
  })

  it('migrates pre-split unnamed contacts into recents', () => {
    localStorage.setItem('contacts', JSON.stringify([{ address: alice, sendCount: 3, lastSentAt: 50 }]))
    expect(readContacts()).toEqual([])
    expect(readRecents()).toEqual([{ address: alice, sendCount: 3, lastSentAt: 50 }])
    expect(JSON.parse(localStorage.getItem('contacts')!)).toEqual([])
  })

  it('shows the full address for an unnamed contact', () => {
    expect(contactDisplayName({ address: 'user@asp.example.com', sendCount: 0, lastSentAt: 0 })).toBe(
      'user@asp.example.com',
    )
  })

  it('drops stored records whose name is not text', () => {
    localStorage.setItem('contacts', JSON.stringify([{ address: alice, name: 42, sendCount: 1, lastSentAt: 1 }]))
    expect(readContacts()).toEqual([])
  })

  it('offers a save action only for a reusable sent destination', () => {
    expect(savableActivityAddress({ ...baseTx, destination: bitcoin })).toBe(bitcoin)
    expect(savableActivityAddress({ ...baseTx, destination: invoice })).toBeUndefined()
    expect(savableActivityAddress({ ...baseTx, type: 'received' as const })).toBeUndefined()
  })

  describe('cassis merchants', () => {
    const shop = `cop://${'ab'.repeat(32)}#name=Shop`
    const icon = 'data:image/png;base64,AAAA'
    const order = (over: Partial<OrderRecord>): OrderRecord => ({
      session: 's1',
      uri: shop,
      name: 'Luigi',
      icon,
      singleUse: false,
      createdAt: 1,
      lastOpenedAt: 10,
      paid: ['h1'],
      issued: [],
      ...over,
    })

    it('saves a cop:// URI as a contact, in the form order records use', () => {
      expect(isReusableContact(shop)).toBe(true)
      expect(isReusableContact('cop://nothex')).toBe(false)
      expect(saveContact(`  COP://${'AB'.repeat(32)}#name=Shop `, 'Shop')).toBe(true)
      expect(readContacts()).toEqual([{ address: shop, name: 'Shop', sendCount: 0, lastSentAt: 0 }])
    })

    it('suggests merchants that start new flows, with their name and icon', () => {
      orders.put('s1', order({}))
      orders.put('s2', order({ session: 's2', lastOpenedAt: 20, paid: ['h2', 'h3'], icon: undefined }))
      orders.put('s3', order({ session: 's3', uri: `cop://${'cd'.repeat(32)}`, singleUse: true }))
      // Unpaid: suggested once its metadata said it starts new flows, never before.
      orders.put('s4', order({ session: 's4', uri: `cop://${'ef'.repeat(32)}`, paid: [], lastOpenedAt: 5 }))
      orders.put('s6', order({ session: 's6', uri: `cop://${'34'.repeat(32)}`, paid: [] }))
      merchants.put(`cop://${'ef'.repeat(32)}`, { uri: `cop://${'ef'.repeat(32)}`, lastUsedAt: 5 })
      orders.put('s5', order({ session: 's5', uri: `cop://${'12'.repeat(32)}`, icon: 'http://plain.example/i.png' }))

      expect(contactSuggestions()).toEqual([
        { address: shop, name: 'Luigi', icon, sendCount: 3, lastSentAt: 20_000 },
        { address: `cop://${'12'.repeat(32)}`, name: 'Luigi', icon: undefined, sendCount: 1, lastSentAt: 10_000 },
        { address: `cop://${'ef'.repeat(32)}`, name: 'Luigi', icon, sendCount: 0, lastSentAt: 5_000 },
      ])

      expect(dismissSuggestion(`cop://${'12'.repeat(32)}`)).toBe(true)
      expect(dismissSuggestion(`cop://${'ef'.repeat(32)}`)).toBe(true)
      expect(contactSuggestions().map(({ address }) => address)).toEqual([shop])

      // Saving it brings its icon and payments along, and ends the suggestion.
      expect(saveContact(shop, 'Luigi')).toBe(true)
      expect(readContacts()).toEqual([{ address: shop, name: 'Luigi', icon, sendCount: 3, lastSentAt: 20_000 }])
      expect(contactSuggestions()).toEqual([])

      // Moving the contact to another destination drops the icon.
      expect(saveContact(alice, 'Luigi', shop)).toBe(true)
      expect(readContacts()[0].icon).toBeUndefined()
    })

    it('matches transactions made in an order to its merchant, single-use ones to nobody', () => {
      orders.put('s1', order({}))
      orders.put('s2', order({ session: 's2', uri: `cop://${'cd'.repeat(32)}`, singleUse: true }))
      const sent = {
        amountMsat: 1000,
        createdAt: 1,
        expiresAt: 2,
        direction: 'sent' as const,
        status: 'completed' as const,
      }
      const paid = { ...sent, invoice: {} as never, route: [], failedHops: [] }
      payments.put('h1', { ...paid, paymentHash: 'h1', copSession: 's1', fundingTxid: 'lock', refundTxids: ['refund'] })
      payments.put('h2', { ...paid, paymentHash: 'h2', copSession: 's2', fundingTxid: 'once' })

      expect(contactAddressForActivity({ ...baseTx, redeemTxid: 'lock', destination: ark })).toBe(shop)
      expect(contactAddressForActivity({ ...baseTx, type: 'received', redeemTxid: 'refund' })).toBe(shop)
      expect(contactAddressForActivity({ ...baseTx, redeemTxid: 'once', destination: ark })).toBeUndefined()
      expect(contactAddressForActivity({ ...baseTx, redeemTxid: 'other', destination: ark })).toBe(ark)
    })
  })
})
