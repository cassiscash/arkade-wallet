import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ResolvedTree } from 'hypereffect/client'
import Hyper, { hasRemoteMedia, type HyperHost } from '../../../screens/Wallet/Cassis/Hyper'

const node = (id: string, type: string, attrs: Record<string, unknown>, children: ResolvedTree[] = []): ResolvedTree =>
  ({ id, type, attrs: { visible: true, ...attrs }, children }) as ResolvedTree

const page = [
  node('page', 'column', { gap: 'medium' }, [
    node('title', 'text', { variant: 'h1', text: 'Your order' }),
    node('hidden', 'text', { text: 'secret', visible: false }),
    node('address', 'input', { label: 'Delivery address', bind: 'order.address', variant: 'text', onChange: null }),
    node('pay', 'button', { label: 'Pay $10.75', variant: 'primary', disabled: false, onPress: { action: 'pay' } }),
    node('logo', 'image', { src: 'https://shop.example/logo.png', alt: 'Luigi', variant: 'avatar' }),
    node('notice', 'notice', { variant: 'failure', text: 'Out of chili' }),
  ]),
]

const host = (): HyperHost & { values: Record<string, unknown> } => {
  const values: Record<string, unknown> = { 'order.address': '' }
  return {
    values,
    value: (path) => values[path] as never,
    write: vi.fn((path, value) => {
      values[path] = value
    }),
    trigger: vi.fn(),
  }
}

describe('cassis order pages', () => {
  it('draws the merchant page with the wallet widgets, hiding what is not visible', () => {
    render(<Hyper tree={page} host={host()} remoteMedia={false} />)
    expect(screen.getByRole('heading', { name: 'Your order' })).toBeInTheDocument()
    expect(screen.queryByText('secret')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Out of chili')
    // Remote images stay off until the payer allows them; their alt text shows.
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByText('[Luigi]')).toBeInTheDocument()
    expect(hasRemoteMedia(page)).toBe(true)
  })

  it('writes bound controls and runs handlers', () => {
    const h = host()
    render(<Hyper tree={page} host={h} remoteMedia />)
    fireEvent.change(screen.getByLabelText('Delivery address'), { target: { value: '221B Baker St' } })
    expect(h.write).toHaveBeenCalledWith('order.address', '221B Baker St')
    fireEvent.click(screen.getByRole('button', { name: 'Pay $10.75' }))
    expect(h.trigger).toHaveBeenCalledWith('pay', 'onPress')
    expect(screen.getByRole('img', { name: 'Luigi' })).toHaveAttribute('referrerpolicy', 'no-referrer')
  })

  it('shows a saved snapshot without letting anyone operate it', () => {
    render(<Hyper tree={page} remoteMedia={false} />)
    expect(screen.getByRole('button', { name: 'Pay $10.75' })).toBeDisabled()
    expect(screen.getByLabelText('Delivery address')).toBeDisabled()
  })
})
