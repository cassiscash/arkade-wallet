/**
 * Cassis network ids for Arkade operators, mirroring `NetworkId` in
 * cassis-core: `arkade` is the public mainnet operator, `arkade::mutinynet`
 * the public mutinynet one, and `arkade::<host[:port]>` any other operator
 * (reached over `http` on loopback hosts, `https` otherwise).
 *
 * Without routers the wallet can only pay an invoice on its own operator, so
 * what matters is telling whether an id names the operator the wallet uses.
 */

const MAINNET_OPERATOR = 'https://arkade.computer'
const MUTINYNET_OPERATOR = 'https://mutinynet.arkade.sh'

const isLoopback = (host: string): boolean => {
  const bare = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1' || host === '::1'
}

/** `scheme://host[:port]` with default ports and any path dropped. */
const normalizeUrl = (url: string): string | undefined => {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`.toLowerCase()
  } catch {
    return undefined
  }
}

/** The operator URL an `arkade*` network id names, or `undefined` for other kinds. */
export const operatorUrlOf = (networkId: string): string | undefined => {
  const [kind, param] = networkId.split(/::(.*)/s)
  if (kind !== 'arkade') return undefined
  if (param === undefined) return MAINNET_OPERATOR
  if (param === 'mutinynet') return MUTINYNET_OPERATOR
  if (!param || param.includes('://')) return undefined
  return normalizeUrl(`${isLoopback(param) ? 'http' : 'https'}://${param}`)
}

/** The network id invoices of this wallet name, for its operator at `url`. */
export const networkIdForOperator = (url: string): string => {
  const normalized = normalizeUrl(url) ?? url
  if (normalized === MAINNET_OPERATOR) return 'arkade'
  if (normalized === MUTINYNET_OPERATOR) return 'arkade::mutinynet'
  return `arkade::${new URL(normalized).host}`
}

/** Whether `networkId` is the Arkade operator at `operatorUrl`. */
export const isOperatorNetwork = (networkId: string, operatorUrl: string): boolean => {
  const named = operatorUrlOf(networkId)
  return named !== undefined && named === normalizeUrl(operatorUrl)
}
