// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { base64, hex } from '@scure/base'
import { sha256 } from '@noble/hashes/sha2.js'
import { decodeTerms, encodeTerms, issueTerms, openTerms, preimageOf } from '../../../lib/cassis/invoice'
import { keysFromSeed, peerKey, seedFromMnemonic, seedFromPrivateKey } from '../../../lib/cassis/keys'
import { isOperatorNetwork, networkIdForOperator, networkName, operatorUrlOf } from '../../../lib/cassis/network'

const SECRET = new Uint8Array(32).fill(7)
const NOW = 1_800_000_000
const terms = { amountMsat: 21_000, expiresAt: NOW + 600, memo: 'Two coffees', peer: 'Café', note: 'See you Friday' }
const hashOf = (preimage: Uint8Array) => hex.encode(sha256(preimage))

describe('stateless invoices', () => {
  it('opens what it issued, terms and all', () => {
    const { metadata, preimage } = issueTerms(SECRET, terms)
    const opened = openTerms(SECRET, hashOf(preimage), metadata, NOW)
    expect(opened?.terms).toEqual(terms)
    expect(hex.encode(opened!.preimage)).toBe(hex.encode(preimage))
  })

  it('opens an invoice without notes, whose metadata is the bare header', () => {
    const bare = { amountMsat: 1_000, expiresAt: NOW + 60 }
    const { metadata, preimage } = issueTerms(SECRET, bare)
    expect(base64.decode(metadata)).toHaveLength(1 + 16 + 8 + 8)
    expect(openTerms(SECRET, hashOf(preimage), metadata, NOW)?.terms).toEqual(bare)
  })

  it('refuses changed terms: every byte is covered', () => {
    const { metadata, preimage } = issueTerms(SECRET, terms)
    const bytes = base64.decode(metadata)
    for (let i = 0; i < bytes.length; i++) {
      const changed = bytes.slice()
      changed[i] ^= 1
      expect(openTerms(SECRET, hashOf(preimage), base64.encode(changed), NOW)).toBeUndefined()
    }
  })

  it("refuses another wallet's invoice, another hash, no metadata and expired invoices", () => {
    const { metadata, preimage } = issueTerms(new Uint8Array(32).fill(8), terms)
    expect(openTerms(SECRET, hashOf(preimage), metadata, NOW)).toBeUndefined()
    const ours = issueTerms(SECRET, terms)
    expect(openTerms(SECRET, hex.encode(ours.preimage), ours.metadata, NOW)).toBeUndefined()
    expect(openTerms(SECRET, hashOf(ours.preimage), undefined, NOW)).toBeUndefined()
    expect(openTerms(SECRET, hashOf(ours.preimage), ours.metadata, terms.expiresAt)).toBeUndefined()
  })

  it('never gives two invoices the same hash', () => {
    expect(hashOf(issueTerms(SECRET, terms).preimage)).not.toBe(hashOf(issueTerms(SECRET, terms).preimage))
  })

  it("reads caskade's layout, and only it", () => {
    const bytes = encodeTerms(new Uint8Array(16), terms)
    expect(decodeTerms(bytes)).toEqual(terms)
    expect(decodeTerms(bytes.slice(0, 32))).toBeUndefined()
    const other = bytes.slice()
    other[0] = 2
    expect(decodeTerms(other)).toBeUndefined()
  })

  it('keys preimages with HMAC-SHA256, as caskade does', () => {
    // `hmac.new(bytes([7] * 32), b"praline", hashlib.sha256).hexdigest()`
    expect(hex.encode(preimageOf(SECRET, new TextEncoder().encode('praline')))).toBe(
      '363f02645effcf08215cad2cd0d87cae0e04f31d55973981eaa61182fe2ef836',
    )
  })
})

describe('cassis keys', () => {
  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

  // The same vectors as cassis-core's `keys.rs`.
  it('derives the receiver key cassis-core derives from the same words', () => {
    const keys = keysFromSeed(seedFromMnemonic(MNEMONIC))
    expect(hex.encode(keys.iroh)).toBe('b2deb92355de577029df4611dcc56631dc216465189ad3f2155cbbb919b95d0c')
  })

  it('derives one stable key per peer, as cassis-core does', () => {
    const keys = keysFromSeed(seedFromMnemonic(MNEMONIC))
    // The peer whose secret is 32 bytes of 0x11.
    const peer = 'd04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737'
    expect(hex.encode(peerKey(keys, peer))).toBe('a123203941ab826af9de83ce97132d175c9707bd51b73310e36faec92e854a27')
    expect(hex.encode(peerKey(keys, ` ${peer.toUpperCase()} `))).toBe(hex.encode(peerKey(keys, peer)))
    expect(hex.encode(peerKey(keys, 'cd'.repeat(32)))).not.toBe(hex.encode(peerKey(keys, peer)))
    expect(() => peerKey(keys, 'abcd')).toThrow()
  })

  it('derives distinct secrets from a bare private key', () => {
    const a = keysFromSeed(seedFromPrivateKey(new Uint8Array(32).fill(1)))
    const b = keysFromSeed(seedFromPrivateKey(new Uint8Array(32).fill(2)))
    expect(hex.encode(a.invoice)).not.toBe(hex.encode(b.invoice))
    expect(hex.encode(a.iroh)).not.toBe(hex.encode(b.iroh))
  })
})

describe('cassis network ids', () => {
  it('names the network of an operator at the root of its host', () => {
    expect(networkIdForOperator('https://arkade.computer/')).toBe('arkade')
    expect(networkIdForOperator('https://mutinynet.arkade.sh')).toBe('arkade::mutinynet')
    expect(networkIdForOperator('https://signet.arkade.sh')).toBe('arkade::signet')
    expect(networkIdForOperator('https://ark.example.com')).toBe('arkade::ark.example.com')
    expect(networkIdForOperator('http://localhost:7070')).toBe('arkade::localhost:7070')
    // A host names https (http on loopback), and nothing below its root.
    expect(networkIdForOperator('http://ark.example.com')).toBeUndefined()
    expect(networkIdForOperator('https://ark.example.com/v1')).toBeUndefined()
  })

  it('tells whether a network is the operator at a URL', () => {
    expect(operatorUrlOf('arkade::127.0.0.1:7070')).toBe('http://127.0.0.1:7070')
    expect(isOperatorNetwork('arkade::mutinynet', 'https://mutinynet.arkade.sh/')).toBe(true)
    expect(isOperatorNetwork('arkade', 'https://mutinynet.arkade.sh')).toBe(false)
    expect(isOperatorNetwork('liquid', 'https://arkade.computer')).toBe(false)
  })

  it('names networks for people', () => {
    expect(networkName('arkade::mutinynet')).toBe('Arkade (mutinynet)')
    expect(networkName('liquid')).toBe('Liquid')
    expect(networkName('cashu::mint.example.com')).toBe('Cashu (mint.example.com)')
  })
})
