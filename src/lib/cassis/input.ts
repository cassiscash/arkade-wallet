import { isCopUri } from './cop/uri'

/** A bare Cassis invoice, as JSON: an object with a payment hash and networks. */
export const isCassisInvoice = (text: string): boolean => {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return typeof parsed === 'object' && parsed !== null && 'payment_hash' in parsed && 'networks' in parsed
  } catch {
    return false
  }
}

/** What the Cassis order screen opens: a `cop://` URI or a bare Cassis invoice. */
export const isCassisInput = (text: string): boolean => isCopUri(text) || isCassisInvoice(text)
