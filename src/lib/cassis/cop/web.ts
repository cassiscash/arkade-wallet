/**
 * Web addresses that publish an order: `example.com/order/1` or
 * `https://...`, fetched over HTTPS for the `<link rel="cassis-order"
 * href="cop://...">` of their `<head>`, as COP v1.0 and freya-cop resolve them.
 *
 * The page is never rendered and its links never followed. Fetching it shows
 * the payer's address to its host, so only addresses the payer chose are
 * resolved. A browser can only read pages that allow it (CORS); for the others
 * the payer is told to scan the order's QR code instead.
 */
import { CopUriError, isCopUri, parseCopUri, type CopUri } from './uri'

/** More than this is not the page of an order: the link is in its head. */
const MAX_CHARS = 256 * 1024
const TIMEOUT_MS = 10_000

export class ResolveError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResolveError'
  }
}

/** Whether `text` reads as a web address rather than anything else a payer pastes. */
export const looksLikeWebAddress = (text: string): boolean => {
  const trimmed = text.trim()
  if (/\s/.test(trimmed) || trimmed.length > 2000) return false
  if (/^https?:\/\//i.test(trimmed)) return true
  // A bare host with a dot and a TLD, then an optional path.
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(trimmed)
}

/** The `href` of the first `<link rel="... cassis-order ..." href="cop://...">` in the `<head>`. */
export const findOrderLink = (html: string): string | undefined => {
  const lower = html.toLowerCase()
  const headStart = lower.indexOf('<head')
  if (headStart < 0) return undefined
  const start = lower.indexOf('>', headStart) + 1
  if (start <= 0) return undefined
  const headEnd = lower.indexOf('</head', start)
  const end = headEnd < 0 ? html.length : headEnd
  let at = start
  for (;;) {
    const i = lower.indexOf('<link', at)
    if (i < 0 || i >= end) return undefined
    const tagStart = i + '<link'.length
    // `<linkfoo` is another element.
    if (!/[\s/]/.test(lower[tagStart] ?? '')) {
      at = tagStart
      continue
    }
    const close = lower.indexOf('>', tagStart)
    const tagEnd = close < 0 || close > end ? end : close
    const attrs = attributes(html.slice(tagStart, tagEnd))
    const rel = attrs.get('rel')
    const href = attrs.get('href')
    if (rel && href && rel.split(/\s+/).some((token) => token.toLowerCase() === 'cassis-order')) {
      try {
        parseCopUri(href)
        return href
      } catch {
        // Not a valid order link: look on.
      }
    }
    at = tagEnd
  }
}

/** The first value of each attribute of a tag, by lowercase name. */
const attributes = (tag: string): Map<string, string> => {
  const out = new Map<string, string>()
  const pattern = /([^\s"'=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  for (const match of tag.matchAll(pattern)) {
    const name = match[1].toLowerCase()
    if (!out.has(name)) out.set(name, match[2] ?? match[3] ?? match[4] ?? '')
  }
  return out
}

/** Turn what was scanned or typed into a connection URI. */
export const resolveOrder = async (input: string, fetcher: typeof fetch = fetch): Promise<CopUri> => {
  const trimmed = input.trim()
  if (isCopUri(trimmed)) return parseCopUri(trimmed)
  let url: string
  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase()
  if (scheme === 'http') url = `https://${trimmed.slice('http://'.length)}`
  else if (scheme === 'https') url = trimmed
  else if (scheme) throw new CopUriError('not an order address')
  else url = `https://${trimmed}`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let html: string
  try {
    const response = await fetcher(url, {
      signal: controller.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'follow',
    })
    if (!response.url.startsWith('https://')) throw new ResolveError('the page redirected away from HTTPS')
    if (!response.ok) throw new ResolveError(`could not fetch the page: status ${response.status}`)
    if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('html')) {
      throw new ResolveError('could not fetch the page: not an HTML page')
    }
    html = (await response.text()).slice(0, MAX_CHARS)
  } catch (err) {
    if (err instanceof ResolveError) throw err
    // A browser cannot tell a page that refuses to be read (CORS) from one that is down.
    throw new ResolveError(
      'could not read the page: it may not allow wallets to read it. Scan the order’s QR code instead.',
    )
  } finally {
    clearTimeout(timer)
  }
  const href = findOrderLink(html)
  if (!href) throw new ResolveError('the page does not point to an order')
  return parseCopUri(href)
}
