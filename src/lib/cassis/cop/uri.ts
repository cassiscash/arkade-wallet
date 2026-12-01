/**
 * Cassis Order Protocol connection URIs, as COP v1.0 and freya-cop read them:
 *
 *   cop://<endpoint-id>[?_relay=<url>][#<key>=<value>&...]
 *
 * The endpoint id is the server's iroh key, 64 hex characters (lowercased),
 * and the only thing iroh authenticates. `_relay` is a relay to reach it
 * through; other query parameters are ignored. The fragment parameters are
 * forwarded as the `hello`'s `params`: `name` is the server's unverified name
 * for itself, until its metadata arrives.
 */

export interface CopUri {
  endpoint: string
  relay?: string
  /** The fragment parameters, in order. */
  params: Record<string, string>
}

export class CopUriError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CopUriError'
  }
}

export const isCopUri = (text: string): boolean => /^cop:\/\//i.test(text.trim())

/** A `cop://` URI in the page's fragment (`#cop://...`), as a shared link opens the wallet. */
export const copUriInUrl = (): string => {
  let fragment = window.location.hash.slice(1)
  try {
    if (/^cop%3A/i.test(fragment)) fragment = decodeURIComponent(fragment)
  } catch {
    return ''
  }
  return isCopUri(fragment) ? fragment : ''
}

const decode = (text: string): string => {
  try {
    // Values are percent-encoded UTF-8; `+` is a plus, not a space.
    return decodeURIComponent(text)
  } catch {
    throw new CopUriError('bad percent-encoding')
  }
}

/** Unreserved characters stay, everything else is percent-encoded, as freya-cop writes them. */
const encode = (text: string): string =>
  Array.from(new TextEncoder().encode(text), (byte) => {
    const char = String.fromCharCode(byte)
    return /[A-Za-z0-9\-_.~]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }).join('')

export const parseCopUri = (text: string): CopUri => {
  const trimmed = text.trim()
  if (!isCopUri(trimmed)) throw new CopUriError('not a cop:// URI')
  let rest = trimmed.slice('cop://'.length)
  let fragment: string | undefined
  const hash = rest.indexOf('#')
  if (hash >= 0) {
    fragment = rest.slice(hash + 1)
    rest = rest.slice(0, hash)
  }
  const question = rest.indexOf('?')
  const endpoint = (question >= 0 ? rest.slice(0, question) : rest).toLowerCase()
  const query = question >= 0 ? rest.slice(question + 1) : ''
  if (!/^[0-9a-f]{64}$/.test(endpoint)) throw new CopUriError('the endpoint id must be 64 hex characters')
  const uri: CopUri = { endpoint, params: {} }
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=')
    if (eq >= 0 && pair.slice(0, eq) === '_relay') {
      const relay = decode(pair.slice(eq + 1))
      let url: URL
      try {
        url = new URL(relay)
      } catch {
        throw new CopUriError('invalid relay URL')
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new CopUriError('invalid relay URL')
      // Reaching an onion relay needs Tor, which a browser wallet does not
      // have: refuse rather than connect around the privacy the server asked for.
      if (url.hostname.endsWith('.onion')) throw new CopUriError('this server is only reachable through Tor')
      uri.relay = relay
    }
  }
  if (fragment) {
    for (const pair of fragment.split('&')) {
      const eq = pair.indexOf('=')
      if (eq < 0) throw new CopUriError('a parameter has no =')
      if (eq === 0) throw new CopUriError('a parameter has no name')
      const key = decode(pair.slice(0, eq))
      if (Object.hasOwn(uri.params, key)) throw new CopUriError('a parameter is repeated')
      uri.params[key] = decode(pair.slice(eq + 1))
    }
  }
  return uri
}

export const formatCopUri = ({ endpoint, relay, params }: CopUri): string => {
  let uri = `cop://${endpoint}`
  if (relay) uri += `?_relay=${encode(relay)}`
  const pairs = Object.entries(params).map(([key, value]) => `${encode(key)}=${encode(value)}`)
  if (pairs.length) uri += `#${pairs.join('&')}`
  return uri
}

/** The display name the URI suggests, until the server sends its metadata. */
export const uriName = (uri: CopUri): string | undefined => uri.params.name?.trim().slice(0, 80) || undefined

/** A fresh `session`: 128 random bits, as the protocol requires, in base64url. */
export const newSessionId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}
