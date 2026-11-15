/**
 * Cassis Order Protocol connection URIs:
 *
 *   cop:<endpoint-id>?relay=<url>&claim=<string>&name=<string>
 *
 * The endpoint id is the server's iroh key, 64 lowercase hex characters, and
 * the only thing iroh authenticates. `name` is the server's unverified
 * description of itself. Unknown parameters are ignored.
 */

export interface CopUri {
  endpoint: string
  relay?: string
  claim?: string
  name?: string
}

export class CopUriError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CopUriError'
  }
}

export const isCopUri = (text: string): boolean => /^cop:/i.test(text.trim())

/** A `cop:` URI in the page's fragment (`#cop:...`), as a shared link opens the wallet. */
export const copUriInUrl = (): string => {
  const fragment = window.location.hash.slice(1)
  return isCopUri(fragment) ? fragment : ''
}

/** The URI a recorded flow is reached through again. */
export const formatCopUri = ({ endpoint, relay, claim, name }: CopUri): string => {
  const params = new URLSearchParams()
  if (relay) params.set('relay', relay)
  if (claim !== undefined) params.set('claim', claim)
  if (name) params.set('name', name)
  const query = params.toString()
  return `cop:${endpoint}${query ? `?${query}` : ''}`
}

export const parseCopUri = (text: string): CopUri => {
  const trimmed = text.trim()
  if (!isCopUri(trimmed)) throw new CopUriError('not a cop: URI')
  const rest = trimmed.slice('cop:'.length)
  const [endpointPart, query = ''] = rest.split(/\?(.*)/s)
  const endpoint = endpointPart.toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(endpoint)) throw new CopUriError('invalid server endpoint id')
  const params = new URLSearchParams(query)
  const uri: CopUri = { endpoint }
  const relay = params.get('relay')
  if (relay) {
    let url: URL
    try {
      url = new URL(relay)
    } catch {
      throw new CopUriError('invalid relay URL')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new CopUriError('invalid relay URL')
    // Reaching an onion relay needs Tor, which a browser wallet does not have:
    // refuse rather than connect around the privacy the merchant asked for.
    if (url.hostname.endsWith('.onion')) throw new CopUriError('this server is only reachable through Tor')
    uri.relay = relay
  }
  const claim = params.get('claim')
  if (claim !== null) uri.claim = claim
  const name = params.get('name')?.trim()
  if (name) uri.name = name.slice(0, 80)
  return uri
}
