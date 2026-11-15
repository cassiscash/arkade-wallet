/**
 * Draws a Cassis Order Protocol surface with the Basic Catalog, from the
 * session's flat component map.
 *
 * Everything here is the merchant's: none of it may look like the wallet's own
 * payment screen, so surfaces render inside a bordered frame and buttons never
 * use the wallet's main button style. Remote media stays off unless the payer
 * turns it on, since loading it reveals their IP address.
 */
import { ReactNode, useId, useState } from 'react'
import * as Icons from 'lucide-react'
import { cn } from '@/lib/utils'
import { hapticLight } from '../../../lib/haptics'
import SheetModal from '../../../components/SheetModal'
import {
  evaluate,
  evaluateBoolean,
  evaluateText,
  getAt,
  openUrlOf,
  resolvePointer,
  toText,
  type EvalContext,
  type Json,
  type Scope,
} from '../../../lib/cassis/cop/data'
import type { CopComponent, CopSession, Surface } from '../../../lib/cassis/cop/session'
import { useTranslation } from '../../../providers/language'

export interface SurfaceProps {
  surface: Surface
  session: CopSession
  mediaAllowed: boolean
  onOpenUrl: (url: string) => void
  onError: (error: string) => void
}

type RenderProps = SurfaceProps & { locale?: string }

/** Deep enough for any real surface; stops a cyclic adjacency list. */
const MAX_DEPTH = 32

const ICONS: Record<string, keyof typeof Icons> = {
  accountCircle: 'CircleUser',
  add: 'Plus',
  arrowBack: 'ArrowLeft',
  arrowForward: 'ArrowRight',
  calendarToday: 'Calendar',
  call: 'Phone',
  camera: 'Camera',
  check: 'Check',
  close: 'X',
  delete: 'Trash2',
  download: 'Download',
  edit: 'Pencil',
  error: 'CircleAlert',
  event: 'CalendarDays',
  favorite: 'Heart',
  help: 'CircleHelp',
  home: 'House',
  info: 'Info',
  locationOn: 'MapPin',
  lock: 'Lock',
  mail: 'Mail',
  menu: 'Menu',
  payment: 'CreditCard',
  person: 'User',
  phone: 'Phone',
  photo: 'Image',
  refresh: 'RefreshCw',
  remove: 'Minus',
  search: 'Search',
  send: 'Send',
  settings: 'Settings',
  share: 'Share2',
  shoppingCart: 'ShoppingCart',
  star: 'Star',
  upload: 'Upload',
  warning: 'TriangleAlert',
}

const isBinding = (value: unknown): value is { path: string } =>
  typeof value === 'object' && value !== null && typeof (value as { path?: unknown }).path === 'string'

const childIds = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [])

/** Inline markdown: `**bold**`, `*italic*`, `` `code` ``. Links stay plain text. */
const inline = (text: string): ReactNode[] =>
  text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g).map((part, i) => {
    const key = `${i}:${part}`
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={key}>{part.slice(2, -2)}</strong>
    if (/^\*[^*]+\*$/.test(part)) return <em key={key}>{part.slice(1, -1)}</em>
    if (/^`[^`]+`$/.test(part)) return <code key={key}>{part.slice(1, -1)}</code>
    return part
  })

const HEADING_CLASS = ['text-2xl font-semibold', 'text-xl font-semibold', 'text-lg font-semibold', 'font-semibold']

const Markdown = ({ text, variant }: { text: string; variant?: string }) => {
  const variantLevel = variant && /^h[1-5]$/.test(variant) ? Number(variant[1]) : undefined
  return (
    <div className={cn('break-words whitespace-pre-wrap', variant === 'caption' && 'text-sm text-neutral-500')}>
      {text.split('\n').map((line, i) => {
        const heading = line.match(/^(#{1,6})\s+(.*)$/)
        const level = heading ? heading[1].length : variantLevel
        const content = heading ? heading[2] : line
        const key = `${i}:${line}`
        if (level) {
          const Tag = `h${Math.min(level + 1, 6)}` as 'h2'
          return (
            <Tag key={key} className={HEADING_CLASS[Math.min(level, 4) - 1]}>
              {inline(content)}
            </Tag>
          )
        }
        if (/^\s*[-*]\s+/.test(line)) {
          return (
            <div key={key} className='pl-4'>
              • {inline(line.replace(/^\s*[-*]\s+/, ''))}
            </div>
          )
        }
        return <div key={key}>{inline(content) || ' '}</div>
      })}
    </div>
  )
}

const safeMediaUrl = (url: string): string | undefined => {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}

const MediaPlaceholder = ({ label }: { label: string }) => (
  <div className='flex min-h-16 items-center justify-center rounded-lg border border-dashed border-neutral-300 p-3 text-sm text-neutral-500'>
    {label}
  </div>
)

const JUSTIFY: Record<string, string> = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  spaceBetween: 'justify-between',
  spaceAround: 'justify-around',
  spaceEvenly: 'justify-evenly',
  stretch: 'justify-stretch',
}
const ALIGN: Record<string, string> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
}

export default function SurfaceView(props: SurfaceProps) {
  const { language } = useTranslation()
  if (!props.surface.components.root) return null
  return (
    <div className='flex flex-col gap-3'>
      <ComponentNode {...props} locale={language} id='root' scope={{ base: '' }} depth={0} />
    </div>
  )
}

function Children(props: RenderProps & { value: unknown; scope: Scope; depth: number }) {
  const { value, scope, depth, surface } = props
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const template = value as { componentId?: unknown; path?: unknown }
    if (typeof template.componentId !== 'string' || typeof template.path !== 'string') return null
    const pointer = resolvePointer(template.path, scope)
    const items = getAt(surface.model, pointer)
    if (!Array.isArray(items)) return null
    // Data items have no ids of their own: each is its pointer.
    const scopes: Scope[] = items.map((_, index) => ({ base: `${pointer}/${index}`, index }))
    return (
      <>
        {scopes.map((itemScope) => (
          <ComponentNode
            {...props}
            key={itemScope.base}
            id={template.componentId as string}
            scope={itemScope}
            depth={depth + 1}
          />
        ))}
      </>
    )
  }
  return (
    <>
      {childIds(value).map((id) => (
        <ComponentNode {...props} key={id} id={id} scope={scope} depth={depth + 1} />
      ))}
    </>
  )
}

function ComponentNode(props: RenderProps & { id: string; scope: Scope; depth: number }) {
  const { id, scope, depth, surface } = props
  if (depth > MAX_DEPTH) return null
  const component = surface.components[id]
  // Not arrived yet: the server may send children after their parent.
  if (!component) return <div className='h-5 animate-pulse rounded bg-neutral-100' aria-hidden />
  return <ComponentBody {...props} component={component} ctx={{ model: surface.model, scope, locale: props.locale }} />
}

function ComponentBody(
  props: RenderProps & { component: CopComponent; ctx: EvalContext; scope: Scope; depth: number },
) {
  const { component, ctx, scope, depth, surface, session, mediaAllowed } = props
  const text = (value: unknown) => evaluateText(value, ctx)
  const child = (childId: unknown) =>
    typeof childId === 'string' ? <ComponentNode {...props} id={childId} scope={scope} depth={depth + 1} /> : null
  const write = (binding: unknown, value: Json) => {
    if (isBinding(binding)) session.setValue(surface.id, resolvePointer(binding.path, scope), value)
  }
  const label = component.label !== undefined ? text(component.label) : undefined

  switch (component.component) {
    case 'Text':
      return (
        <Markdown
          text={text(component.text)}
          variant={typeof component.variant === 'string' ? component.variant : undefined}
        />
      )

    case 'Image': {
      const url = safeMediaUrl(text(component.url))
      if (!url) return null
      if (!mediaAllowed) return <MediaPlaceholder label={text(component.alt) || '🖼'} />
      return (
        <img
          src={url}
          alt={text(component.alt)}
          referrerPolicy='no-referrer'
          className={cn('max-w-full rounded-lg', component.fit === 'cover' && 'object-cover')}
        />
      )
    }

    case 'Icon': {
      const name = ICONS[text(component.name)]
      const Icon = name ? (Icons[name] as Icons.LucideIcon) : undefined
      return Icon ? <Icon size={20} aria-hidden /> : null
    }

    case 'Video':
    case 'AudioPlayer': {
      const url = safeMediaUrl(text(component.url))
      if (!url) return null
      if (!mediaAllowed) return <MediaPlaceholder label={text(component.description) || '▶'} />
      return component.component === 'Video' ? (
        <video src={url} controls className='max-w-full rounded-lg' />
      ) : (
        <audio src={url} controls className='w-full' />
      )
    }

    case 'Row':
    case 'Column': {
      const row = component.component === 'Row'
      return (
        <div
          className={cn(
            'flex gap-2',
            row ? 'flex-row flex-wrap' : 'flex-col',
            JUSTIFY[toText(component.justify)],
            ALIGN[toText(component.align)] ?? (row ? 'items-center' : 'items-stretch'),
          )}
        >
          <Children {...props} value={component.children} scope={scope} depth={depth} />
        </div>
      )
    }

    case 'List': {
      const horizontal = component.direction === 'horizontal'
      return (
        <div className={cn('flex gap-2', horizontal ? 'flex-row overflow-x-auto' : 'flex-col')} role='list'>
          <Children {...props} value={component.children} scope={scope} depth={depth} />
        </div>
      )
    }

    case 'Card':
      return (
        <div className='flex flex-col gap-2 rounded-xl border border-neutral-200 p-4'>{child(component.child)}</div>
      )

    case 'Divider':
      return component.axis === 'vertical' ? (
        <div className='w-px self-stretch bg-neutral-200' />
      ) : (
        <hr className='border-neutral-200' />
      )

    case 'Tabs':
      return <TabsView {...props} />

    case 'Modal':
      return <ModalView {...props} />

    case 'Button':
      return <ButtonView {...props} />

    case 'CheckBox': {
      const checked = evaluateBoolean(component.value, ctx)
      return (
        <label className='flex cursor-pointer items-center gap-3'>
          <input
            type='checkbox'
            className='size-5 accent-[var(--purple)]'
            checked={checked}
            onChange={(e) => write(component.value, e.target.checked)}
          />
          <span>{label}</span>
        </label>
      )
    }

    case 'TextField':
      return <TextFieldView {...props} label={label} write={write} />

    case 'DateTimeInput': {
      const enableDate = component.enableDate !== false
      const enableTime = component.enableTime === true
      const type = enableDate && enableTime ? 'datetime-local' : enableTime ? 'time' : 'date'
      return (
        <FieldFrame label={label}>
          {(fieldId) => (
            <input
              id={fieldId}
              type={type}
              className='w-full rounded-lg border border-neutral-300 bg-transparent p-3'
              value={text(component.value)}
              min={component.min !== undefined ? text(component.min) : undefined}
              max={component.max !== undefined ? text(component.max) : undefined}
              onChange={(e) => write(component.value, e.target.value)}
            />
          )}
        </FieldFrame>
      )
    }

    case 'ChoicePicker':
      return <ChoicePickerView {...props} label={label} write={write} />

    case 'Slider': {
      const min = Number(evaluate(component.min, ctx) ?? 0)
      const max = Number(evaluate(component.max, ctx) ?? 100)
      const value = Number(evaluate(component.value, ctx) ?? min)
      return (
        <FieldFrame label={label ? `${label}: ${value}` : undefined}>
          {(fieldId) => (
            <input
              id={fieldId}
              type='range'
              className='w-full accent-[var(--purple)]'
              min={min}
              max={max}
              step={component.step !== undefined ? Number(evaluate(component.step, ctx)) : undefined}
              value={value}
              onChange={(e) => write(component.value, Number(e.target.value))}
            />
          )}
        </FieldFrame>
      )
    }

    default:
      return null
  }
}

function FieldFrame({
  label,
  error,
  children,
}: {
  label?: string
  error?: string
  children: (id: string) => ReactNode
}) {
  const fieldId = useId()
  return (
    <div className='flex flex-col gap-1'>
      {label ? (
        <label htmlFor={fieldId} className='text-sm text-neutral-500'>
          {label}
        </label>
      ) : null}
      {children(fieldId)}
      {error ? <span className='text-sm text-[var(--red)]'>{error}</span> : null}
    </div>
  )
}

type Checks = { condition?: unknown; message?: unknown }[]

/** The message of the first failing check, if any. */
const failingCheck = (checks: unknown, ctx: EvalContext): string | undefined => {
  if (!Array.isArray(checks)) return undefined
  for (const check of checks as Checks) {
    if (check && !evaluateBoolean(check.condition, ctx)) return evaluateText(check.message, ctx) || ' '
  }
  return undefined
}

function TextFieldView(
  props: RenderProps & {
    component: CopComponent
    ctx: EvalContext
    label?: string
    write: (binding: unknown, value: Json) => void
  },
) {
  const { component, ctx, label, write } = props
  const [touched, setTouched] = useState(false)
  const binding = component.value ?? component.text
  const value = evaluateText(binding, ctx)
  let error = failingCheck(component.checks, ctx)
  if (!error && typeof component.validationRegexp === 'string' && value) {
    try {
      if (!new RegExp(component.validationRegexp).test(value)) error = ' '
    } catch {
      // A broken pattern from the server validates nothing.
    }
  }
  const variant = toText(component.variant ?? component.textFieldType)
  const shared = {
    className: 'w-full rounded-lg border border-neutral-300 bg-transparent p-3',
    value,
    onBlur: () => setTouched(true),
  }
  return (
    <FieldFrame label={label} error={touched ? error?.trim() : undefined}>
      {(fieldId) =>
        variant === 'longText' ? (
          <textarea id={fieldId} rows={3} {...shared} onChange={(e) => write(binding, e.target.value)} />
        ) : (
          <input
            id={fieldId}
            type={variant === 'number' ? 'number' : variant === 'obscured' ? 'password' : 'text'}
            {...shared}
            onChange={(e) =>
              write(binding, variant === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)
            }
          />
        )
      }
    </FieldFrame>
  )
}

function ChoicePickerView(
  props: RenderProps & {
    component: CopComponent
    ctx: EvalContext
    label?: string
    write: (binding: unknown, value: Json) => void
  },
) {
  const { component, ctx, label, write } = props
  const raw = evaluate(component.value ?? component.selections, ctx)
  const selected = Array.isArray(raw) ? raw.map(toText) : raw === undefined || raw === null ? [] : [toText(raw)]
  const single =
    component.variant === 'mutuallyExclusive' ||
    component.maxAllowedSelections === 1 ||
    (component.variant === undefined && component.maxAllowedSelections === undefined)
  const options = Array.isArray(component.options) ? (component.options as { label?: unknown; value?: unknown }[]) : []
  const toggle = (value: string) => {
    hapticLight()
    const next = single
      ? [value]
      : selected.includes(value)
        ? selected.filter((v) => v !== value)
        : [...selected, value]
    write(component.value ?? component.selections, next)
  }
  return (
    <FieldFrame label={label}>
      {() => (
        <div className='flex flex-wrap gap-2' role={single ? 'radiogroup' : 'group'}>
          {options.map((option) => {
            const value = toText(option.value)
            const active = selected.includes(value)
            return (
              <button
                key={value}
                type='button'
                role={single ? 'radio' : 'checkbox'}
                aria-checked={active}
                onClick={() => toggle(value)}
                className={cn(
                  'rounded-full border px-3 py-1.5 text-sm',
                  active ? 'border-[var(--purple)] bg-[var(--purple10)]' : 'border-neutral-300',
                )}
              >
                {evaluateText(option.label, ctx)}
              </button>
            )
          })}
        </div>
      )}
    </FieldFrame>
  )
}

function ButtonView(props: RenderProps & { component: CopComponent; ctx: EvalContext; scope: Scope; depth: number }) {
  const { component, ctx, scope, depth, surface, session, onOpenUrl, onError } = props
  const [busy, setBusy] = useState(false)
  const blocked = failingCheck(component.checks, ctx)
  const disabled = busy || blocked !== undefined || evaluate(component.enabled, ctx) === false
  const action = component.action as { event?: { name?: unknown; context?: unknown } } | undefined

  const onClick = async () => {
    if (disabled) return
    hapticLight()
    const url = openUrlOf(action, ctx)
    if (url) return onOpenUrl(url)
    if (!action?.event) return
    setBusy(true)
    try {
      await session.sendAction({
        surfaceId: surface.id,
        sourceComponentId: component.id,
        event: action.event,
        scope,
        locale: ctx.locale,
      })
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const variant = toText(component.variant) || (component.primary === true ? 'primary' : '')
  return (
    <button
      type='button'
      onClick={onClick}
      disabled={disabled}
      title={blocked?.trim() || undefined}
      className={cn(
        'flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 py-2 text-left transition-opacity disabled:opacity-40',
        variant === 'primary' && 'bg-[var(--purple10)] font-semibold text-[var(--purpletext)]',
        variant === 'borderless' && 'underline-offset-4 hover:underline',
        variant !== 'primary' && variant !== 'borderless' && 'border border-neutral-300',
      )}
    >
      {typeof component.child === 'string' ? (
        <ComponentNode {...props} id={component.child} scope={scope} depth={depth + 1} />
      ) : null}
    </button>
  )
}

function TabsView(props: RenderProps & { component: CopComponent; ctx: EvalContext; scope: Scope; depth: number }) {
  const { component, ctx, scope, depth } = props
  const [active, setActive] = useState(0)
  const tabs = (
    Array.isArray(component.tabs) ? component.tabs : Array.isArray(component.tabItems) ? component.tabItems : []
  ) as {
    title?: unknown
    child?: unknown
  }[]
  const current = tabs[Math.min(active, tabs.length - 1)]
  const titles = tabs.map((tab, index) => ({ index, title: evaluateText(tab.title, ctx), key: `tab-${index}` }))
  return (
    <div className='flex flex-col gap-3'>
      <div className='flex gap-1 overflow-x-auto border-b border-neutral-200' role='tablist'>
        {titles.map((tab) => (
          <button
            key={tab.key}
            type='button'
            role='tab'
            aria-selected={tab.index === active}
            onClick={() => setActive(tab.index)}
            className={cn(
              'px-3 py-2 text-sm',
              tab.index === active ? 'border-b-2 border-[var(--purple)] font-semibold' : 'text-neutral-500',
            )}
          >
            {tab.title}
          </button>
        ))}
      </div>
      {current && typeof current.child === 'string' ? (
        <ComponentNode {...props} id={current.child} scope={scope} depth={depth + 1} />
      ) : null}
    </div>
  )
}

function ModalView(props: RenderProps & { component: CopComponent; scope: Scope; depth: number }) {
  const { component, scope, depth } = props
  const [open, setOpen] = useState(false)
  const trigger = component.trigger ?? component.entryPointChild
  const content = component.content ?? component.contentChild
  return (
    <>
      <div
        role='button'
        tabIndex={0}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setOpen(true)}
      >
        {typeof trigger === 'string' ? <ComponentNode {...props} id={trigger} scope={scope} depth={depth + 1} /> : null}
      </div>
      <SheetModal isOpen={open} onClose={() => setOpen(false)}>
        <div className='flex flex-col gap-3'>
          {typeof content === 'string' ? (
            <ComponentNode {...props} id={content} scope={scope} depth={depth + 1} />
          ) : null}
        </div>
      </SheetModal>
    </>
  )
}
