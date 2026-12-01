/**
 * Cassis network ids for Arkade operators, mirroring `NetworkId` in
 * cassis-core v0.7.0: `arkade` is the public mainnet operator,
 * `arkade::mutinynet` and `arkade::signet` the public test ones, and
 * `arkade::<host[:port]>` any other operator at the root of its host (reached
 * over `http` on loopback hosts, `https` otherwise).
 *
 * The wallet funds and claims HTLCs on its own operator only: invoices on any
 * other network are paid over routers (see `routes.ts`).
 */

const MAINNET_OPERATOR = 'https://arkade.computer'
const MUTINYNET_OPERATOR = 'https://mutinynet.arkade.sh'
const SIGNET_OPERATOR = 'https://signet.arkade.sh'

const isLoopback = (host: string): boolean => {
  const bare = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

/** `scheme://host[:port]`, lowercased, or `undefined` when `url` has a path, query or fragment. */
const rootUrl = (url: string): string | undefined => {
  try {
    const parsed = new URL(url.trim())
    if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) return undefined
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
  if (param === 'signet') return SIGNET_OPERATOR
  if (!param || param.includes('://') || param.includes('/')) return undefined
  return rootUrl(`${isLoopback(param) ? 'http' : 'https'}://${param}`)
}

/**
 * The network of the operator at `url`, or `undefined` when it has none: only
 * operators at the root of their host do, and a host names `https://<host>`
 * (`http` on loopback) and nothing else.
 */
export const networkIdForOperator = (url: string): string | undefined => {
  const root = rootUrl(url)
  if (!root) return undefined
  if (root === MAINNET_OPERATOR) return 'arkade'
  if (root === MUTINYNET_OPERATOR) return 'arkade::mutinynet'
  if (root === SIGNET_OPERATOR) return 'arkade::signet'
  const id = `arkade::${new URL(root).host}`
  return operatorUrlOf(id) === root ? id : undefined
}

/** Whether `networkId` is the Arkade operator at `operatorUrl`. */
export const isOperatorNetwork = (networkId: string, operatorUrl: string): boolean => {
  const named = operatorUrlOf(networkId)
  return named !== undefined && named === rootUrl(operatorUrl)
}

/** A network id as people read it: `Arkade (mutinynet)`, `Liquid`, `Cashu (mint.example.com)`. */
export const networkName = (networkId: string): string => {
  const [kind, param] = networkId.split(/::(.*)/s)
  const names: Record<string, string> = {
    arkade: 'Arkade',
    bitcoin: 'Bitcoin',
    liquid: 'Liquid',
    lightning: 'Lightning',
    cashu: 'Cashu',
    fedimint: 'Fedimint',
    rootstock: 'Rootstock',
    citrea: 'Citrea',
    'starknet-wbtc': 'WBTC on Starknet',
    'solana-wbtc': 'WBTC on Solana',
  }
  const name = names[kind] ?? kind
  if (!param) return name
  // Fedimint invite codes are long and say nothing to people.
  return kind === 'fedimint' ? `${name} (${param.slice(0, 12)}…)` : `${name} (${param})`
}
