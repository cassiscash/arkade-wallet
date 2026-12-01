/**
 * Draws a hypereffect page (a merchant's order page) with the wallet's own
 * widgets, from the resolved tree `hypereffect/client` keeps: every attribute
 * is already evaluated and type-checked, so this only maps the eighteen
 * components to elements.
 *
 * Everything here is the merchant's: none of it may look like the wallet's own
 * payment screen, so pages render inside a frame and buttons never use the
 * wallet's main button style. Remote images stay off unless the payer turns
 * them on, since loading them reveals their IP address.
 *
 * Without a `session` the tree is a saved snapshot: shown, never operated.
 */
import { useEffect, useId, useState, type ReactNode } from 'react'
import type { ResolvedTree } from 'hypereffect/client'
import type { Json, JsonObject } from 'hypereffect'
import { cn } from '@/lib/utils'
import { hapticLight } from '../../../lib/haptics'

export interface HyperHost {
  write(path: string, value: Json): void
  trigger(id: string, event: string): void
  value(path: string): Json | undefined
}

interface Props {
  tree: ResolvedTree[]
  host?: HyperHost
  remoteMedia: boolean
}

const str = (value: Json | undefined): string => (typeof value === 'string' ? value : '')
const bool = (value: Json | undefined): boolean => value === true
const num = (value: Json | undefined, fallback: number): number => (typeof value === 'number' ? value : fallback)

const GAP: Record<string, string> = { none: 'gap-0', small: 'gap-2', medium: 'gap-3', large: 'gap-5' }
const ALIGN_COL: Record<string, string> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
}
const JUSTIFY: Record<string, string> = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  between: 'justify-between',
}
const TONE: Record<string, string> = {
  info: 'border-sky-400/50 bg-sky-500/10',
  success: 'border-emerald-400/50 bg-emerald-500/10',
  warning: 'border-amber-400/50 bg-amber-500/10',
  failure: 'border-red-400/50 bg-red-500/10',
  neutral: 'border-neutral-400/40 bg-neutral-500/10',
}

const visible = (node: ResolvedTree) => node.attrs.visible !== false

const isAllowedImage = (src: string, remoteMedia: boolean): boolean => {
  if (src.startsWith('data:image/')) return true
  if (!remoteMedia) return false
  try {
    return new URL(src).protocol === 'https:'
  } catch {
    return false
  }
}

/** Whether the tree shows any remote image, which the payer must allow first. */
export const hasRemoteMedia = (tree: ResolvedTree[]): boolean =>
  tree.some(
    (node) =>
      (node.type === 'image' && visible(node) && /^https?:/i.test(str(node.attrs.src))) ||
      hasRemoteMedia(node.children),
  )

/** A text control that keeps what is typed locally and writes it through. */
const TextInput = ({ node, host, disabled }: { node: ResolvedTree; host?: HyperHost; disabled: boolean }) => {
  const id = useId()
  const { attrs } = node
  const path = str(attrs.bind)
  const variant = str(attrs.variant)
  const bound = path && host ? host.value(path) : undefined
  const shown = bound === null || bound === undefined ? '' : String(bound)
  const [text, setText] = useState(shown)
  // The server may write the path: show its value.
  useEffect(() => setText(shown), [shown])
  const write = (raw: string) => {
    setText(raw)
    if (!path || !host) return
    if (variant === 'number') {
      const number = Number(raw.replace(',', '.'))
      host.write(path, raw.trim() === '' || !Number.isFinite(number) ? null : number)
    } else {
      host.write(path, raw)
    }
  }
  const error = str(attrs.error)
  const common = {
    id,
    value: text,
    disabled,
    placeholder: str(attrs.placeholder),
    'aria-invalid': error ? true : undefined,
    onChange: (event: { target: { value: string } }) => write(event.target.value),
    onBlur: () => attrs.onChange && host?.trigger(node.id, 'onChange'),
    className: cn(
      'w-full rounded-lg border bg-transparent px-3 py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-sky-400',
      error ? 'border-red-400' : 'border-neutral-400/50',
    ),
  }
  return (
    <label htmlFor={id} className='flex w-full flex-col gap-1'>
      {attrs.label ? <span className='text-sm'>{str(attrs.label)}</span> : null}
      {variant === 'multiline' ? (
        <textarea rows={3} {...common} />
      ) : (
        <input
          {...common}
          type={variant === 'password' ? 'password' : variant === 'email' ? 'email' : 'text'}
          inputMode={variant === 'number' ? 'decimal' : undefined}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && attrs.onSubmit) host?.trigger(node.id, 'onSubmit')
          }}
        />
      )}
      {error ? <span className='text-sm text-red-500'>{error}</span> : null}
    </label>
  )
}

const Tabs = ({
  node,
  render,
  host,
}: {
  node: ResolvedTree
  render: (n: ResolvedTree) => ReactNode
  host?: HyperHost
}) => {
  const tabs = node.children.filter((child) => child.type === 'tab' && visible(child))
  const path = str(node.attrs.bind)
  const [local, setLocal] = useState<string>()
  const bound = path && host ? host.value(path) : local
  const selected = tabs.find((tab) => tab.id === bound) ?? tabs[0]
  const select = (id: string) => {
    if (!host) return
    hapticLight()
    if (path) host.write(path, id)
    else setLocal(id)
    if (node.attrs.onChange) host.trigger(node.id, 'onChange')
  }
  return (
    <div className='flex flex-col gap-3'>
      <div role='tablist' className='flex gap-1 overflow-x-auto border-b border-neutral-400/30'>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            role='tab'
            type='button'
            aria-selected={tab === selected}
            onClick={() => select(tab.id)}
            className={cn(
              'px-3 py-2 text-sm',
              tab === selected ? 'border-b-2 border-current font-semibold' : 'opacity-70',
            )}
          >
            {str(tab.attrs.label) || tab.id}
          </button>
        ))}
      </div>
      {selected ? (
        <div role='tabpanel' className={cn('flex flex-col', GAP[str(selected.attrs.gap)] ?? GAP.medium)}>
          {selected.children.map(render)}
        </div>
      ) : null}
    </div>
  )
}

export default function Hyper({ tree, host, remoteMedia }: Props) {
  const operable = Boolean(host)

  const render = (node: ResolvedTree): ReactNode => {
    if (!visible(node)) return null
    const { attrs } = node
    const disabled = !operable || bool(attrs.disabled)
    const children = () => node.children.map(render)
    switch (node.type) {
      case 'column':
        return (
          <div
            key={node.id}
            className={cn(
              'flex flex-col',
              GAP[str(attrs.gap)] ?? GAP.medium,
              ALIGN_COL[str(attrs.align)] ?? 'items-stretch',
            )}
          >
            {children()}
          </div>
        )
      case 'row':
        return (
          <div
            key={node.id}
            className={cn(
              'flex flex-row flex-wrap',
              GAP[str(attrs.gap)] ?? GAP.small,
              ALIGN_COL[str(attrs.align)] ?? 'items-center',
              JUSTIFY[str(attrs.justify)] ?? 'justify-start',
            )}
          >
            {children()}
          </div>
        )
      case 'card':
        return (
          <section
            key={node.id}
            className={cn(
              'flex flex-col rounded-xl border border-neutral-400/40 p-3',
              GAP[str(attrs.gap)] ?? GAP.medium,
            )}
          >
            {attrs.title ? <h3 className='font-semibold'>{str(attrs.title)}</h3> : null}
            {children()}
          </section>
        )
      case 'list': {
        const items = node.children.filter(visible)
        return (
          <ul key={node.id} className='flex flex-col divide-y divide-neutral-400/30'>
            {items.length === 0 && attrs.empty ? (
              <li className='py-2 text-sm opacity-70'>{str(attrs.empty)}</li>
            ) : (
              items.map((item) => (
                <li key={item.id} className='py-2'>
                  {render(item)}
                </li>
              ))
            )}
          </ul>
        )
      }
      case 'tabs':
        return <Tabs key={node.id} node={node} render={render} host={host} />
      case 'tab':
        return null
      case 'dialog':
        if (attrs.open === false) return null
        return (
          <div key={node.id} className='fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4'>
            <div
              role='dialog'
              aria-modal='true'
              aria-label={str(attrs.title) || undefined}
              className='flex max-h-full w-full max-w-md flex-col gap-3 overflow-y-auto rounded-xl bg-white p-4 text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100'
            >
              <div className='flex items-start justify-between gap-2'>
                {attrs.title ? <h2 className='text-lg font-semibold'>{str(attrs.title)}</h2> : <span />}
                {attrs.onDismiss && operable ? (
                  <button
                    type='button'
                    aria-label='Close'
                    className='px-2 text-lg'
                    onClick={() => host?.trigger(node.id, 'onDismiss')}
                  >
                    ×
                  </button>
                ) : null}
              </div>
              {children()}
            </div>
          </div>
        )
      case 'text': {
        const variant = str(attrs.variant)
        const text = str(attrs.text)
        if (variant === 'h1')
          return (
            <h2 key={node.id} className='text-2xl font-semibold break-words whitespace-pre-wrap'>
              {text}
            </h2>
          )
        if (variant === 'h2')
          return (
            <h3 key={node.id} className='text-xl font-semibold break-words whitespace-pre-wrap'>
              {text}
            </h3>
          )
        if (variant === 'h3')
          return (
            <h4 key={node.id} className='text-lg font-semibold break-words whitespace-pre-wrap'>
              {text}
            </h4>
          )
        if (variant === 'code')
          return (
            <code key={node.id} className='font-mono text-sm break-all whitespace-pre-wrap'>
              {text}
            </code>
          )
        return (
          <p
            key={node.id}
            className={cn('break-words whitespace-pre-wrap', variant === 'caption' && 'text-sm opacity-70')}
          >
            {text}
          </p>
        )
      }
      case 'notice': {
        const variant = str(attrs.variant) || 'info'
        return (
          <div
            key={node.id}
            role={variant === 'warning' || variant === 'failure' ? 'alert' : 'status'}
            className={cn('rounded-lg border px-3 py-2', TONE[variant] ?? TONE.info)}
          >
            {attrs.title ? <p className='font-semibold'>{str(attrs.title)}</p> : null}
            <p className='break-words whitespace-pre-wrap'>{str(attrs.text)}</p>
          </div>
        )
      }
      case 'badge':
        return (
          <span
            key={node.id}
            className={cn(
              'inline-block rounded-full border px-2 py-0.5 text-xs',
              TONE[str(attrs.variant)] ?? TONE.neutral,
            )}
          >
            {str(attrs.text)}
          </span>
        )
      case 'image': {
        const src = str(attrs.src)
        const alt = str(attrs.alt)
        if (!isAllowedImage(src, remoteMedia)) {
          return alt ? (
            <span key={node.id} className='text-sm italic opacity-70'>
              [{alt}]
            </span>
          ) : null
        }
        const variant = str(attrs.variant)
        return (
          <img
            key={node.id}
            src={src}
            alt={alt}
            referrerPolicy='no-referrer'
            className={cn(
              variant === 'avatar' && 'h-12 w-12 rounded-full object-cover',
              variant === 'thumbnail' && 'h-20 w-20 rounded-lg object-cover',
              variant === 'full' && 'w-full rounded-lg',
              (!variant || variant === 'inline') && 'max-w-full',
            )}
          />
        )
      }
      case 'divider':
        return <hr key={node.id} className='border-neutral-400/40' />
      case 'progress': {
        const value = attrs.value
        const label = str(attrs.label)
        if (str(attrs.variant) === 'spinner') {
          return (
            <div key={node.id} role='status' className='flex items-center gap-2'>
              <span className='h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent' />
              {label ? <span className='text-sm'>{label}</span> : null}
            </div>
          )
        }
        return (
          <div key={node.id} className='flex flex-col gap-1'>
            {label ? <span className='text-sm'>{label}</span> : null}
            <progress
              className='w-full'
              aria-label={label || undefined}
              max={1}
              value={typeof value === 'number' ? Math.min(1, Math.max(0, value)) : undefined}
            />
          </div>
        )
      }
      case 'button': {
        const variant = str(attrs.variant) || 'secondary'
        return (
          <button
            key={node.id}
            type='button'
            disabled={disabled}
            onClick={() => {
              hapticLight()
              host?.trigger(node.id, 'onPress')
            }}
            className={cn(
              'rounded-lg px-4 py-2 text-base disabled:opacity-50',
              variant === 'primary' && 'border-2 border-current font-semibold',
              variant === 'secondary' && 'border border-neutral-400/60',
              variant === 'plain' && 'underline underline-offset-2',
              variant === 'success' && 'border border-emerald-500 text-emerald-600',
              variant === 'failure' && 'border border-red-500 text-red-600',
            )}
          >
            {str(attrs.label)}
          </button>
        )
      }
      case 'input':
        return <TextInput key={node.id} node={node} host={host} disabled={disabled} />
      case 'checkbox': {
        const path = str(attrs.bind)
        const checked = path && host ? host.value(path) === true : false
        return (
          <label key={node.id} className='flex items-center gap-2'>
            <input
              type='checkbox'
              role={str(attrs.variant) === 'switch' ? 'switch' : undefined}
              checked={checked}
              disabled={disabled}
              onChange={(event) => {
                if (path) host?.write(path, event.target.checked)
                if (attrs.onChange) host?.trigger(node.id, 'onChange')
              }}
              className='h-5 w-5'
            />
            <span>{str(attrs.label)}</span>
          </label>
        )
      }
      case 'select': {
        const path = str(attrs.bind)
        const selected = path && host ? host.value(path) : null
        const options = (Array.isArray(attrs.options) ? attrs.options : []).filter(
          (option): option is JsonObject =>
            typeof option === 'object' && option !== null && !Array.isArray(option) && typeof option.value === 'string',
        )
        const choose = (value: string) => {
          if (path) host?.write(path, value)
          if (attrs.onChange) host?.trigger(node.id, 'onChange')
        }
        const variant = str(attrs.variant)
        if (variant === 'radio' || variant === 'segmented') {
          return (
            <fieldset key={node.id} className='flex flex-col gap-1' disabled={disabled}>
              {attrs.label ? <legend className='text-sm'>{str(attrs.label)}</legend> : null}
              <div className={cn('flex gap-2', variant === 'radio' ? 'flex-col' : 'flex-row flex-wrap')}>
                {options.map((option) => (
                  <label
                    key={str(option.value)}
                    className={cn(
                      'flex items-center gap-2',
                      variant === 'segmented' && 'rounded-lg border border-neutral-400/50 px-3 py-1',
                      variant === 'segmented' && selected === option.value && 'border-current font-semibold',
                    )}
                  >
                    <input
                      type='radio'
                      name={node.id}
                      className={variant === 'segmented' ? 'sr-only' : undefined}
                      checked={selected === option.value}
                      onChange={() => choose(str(option.value))}
                    />
                    {str(option.label)}
                  </label>
                ))}
              </div>
            </fieldset>
          )
        }
        return (
          <label key={node.id} className='flex flex-col gap-1'>
            {attrs.label ? <span className='text-sm'>{str(attrs.label)}</span> : null}
            <select
              disabled={disabled}
              value={typeof selected === 'string' ? selected : ''}
              onChange={(event) => choose(event.target.value)}
              className='rounded-lg border border-neutral-400/50 bg-transparent px-3 py-2'
            >
              {typeof selected === 'string' ? null : <option value='' disabled />}
              {options.map((option) => (
                <option key={str(option.value)} value={str(option.value)}>
                  {str(option.label)}
                </option>
              ))}
            </select>
          </label>
        )
      }
      case 'slider': {
        const path = str(attrs.bind)
        const value = path && host ? host.value(path) : null
        const min = num(attrs.min, 0)
        return (
          <label key={node.id} className='flex flex-col gap-1'>
            {attrs.label ? (
              <span className='text-sm'>
                {str(attrs.label)}
                {typeof value === 'number' ? `: ${value}` : ''}
              </span>
            ) : null}
            <input
              type='range'
              disabled={disabled}
              min={min}
              max={num(attrs.max, 100)}
              step={num(attrs.step, 1)}
              value={typeof value === 'number' ? value : min}
              onChange={(event) => path && host?.write(path, Number(event.target.value))}
              onPointerUp={() => attrs.onChange && host?.trigger(node.id, 'onChange')}
              onKeyUp={() => attrs.onChange && host?.trigger(node.id, 'onChange')}
            />
          </label>
        )
      }
      default:
        return null
    }
  }

  return <div className='flex flex-col gap-3'>{tree.map(render)}</div>
}
