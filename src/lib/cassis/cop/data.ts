/**
 * Data binding for Cassis Order Protocol surfaces: JSON Pointer reads and
 * writes on a surface's data model, dynamic values (literal, `{path}` or a
 * `{call, args}` function call) and the Basic Catalog functions. Everything
 * runs locally; nothing here talks to the server.
 */
import { format as formatDateFns } from 'date-fns'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }

/** Where relative paths resolve: the root, or one item of a template. */
export interface Scope {
  /** Absolute pointer of the current item, `''` at the root. */
  base: string
  /** Index of the current template item, for `@index`. */
  index?: number
}

export const ROOT_SCOPE: Scope = { base: '' }

const unescape = (segment: string) => segment.replace(/~1/g, '/').replace(/~0/g, '~')

const segments = (pointer: string): string[] =>
  pointer === '' || pointer === '/' ? [] : pointer.slice(1).split('/').map(unescape)

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Absolute pointer of `path` in `scope`. */
export const resolvePointer = (path: string, scope: Scope): string => {
  if (path.startsWith('/')) return path
  if (path === '' || path === '.') return scope.base
  return `${scope.base}/${path}`
}

export const getAt = (model: Json, pointer: string): Json | undefined => {
  let current: Json | undefined = model
  for (const segment of segments(pointer)) {
    if (Array.isArray(current)) current = current[Number(segment)]
    else if (isObject(current)) current = current[segment]
    else return undefined
  }
  return current
}

/** `model` with `value` at `pointer`; `null` removes the key. Never mutates. */
export const setAt = (model: Json, pointer: string, value: Json): Json => {
  const path = segments(pointer)
  if (path.length === 0) return value === null ? {} : value
  const write = (node: Json | undefined, depth: number): Json => {
    const key = path[depth]
    const last = depth === path.length - 1
    if (Array.isArray(node) && /^\d+$/.test(key)) {
      const copy = [...node]
      const index = Number(key)
      if (last && value === null) copy.splice(index, 1)
      else copy[index] = last ? value : write(copy[index], depth + 1)
      return copy
    }
    const copy: JsonObject = isObject(node) ? { ...node } : {}
    if (last) {
      if (value === null) delete copy[key]
      else copy[key] = value
    } else {
      copy[key] = write(copy[key], depth + 1)
    }
    return copy
  }
  return write(model, 0)
}

/** How a non-string value reads as text. */
export const toText = (value: unknown): string => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export interface EvalContext {
  model: Json
  scope: Scope
  locale?: string
}

type Fn = (args: Record<string, unknown>, ctx: EvalContext) => unknown

const truthy = (value: unknown) => value !== null && value !== undefined && value !== false && value !== ''
const numberOf = (value: unknown): number => (typeof value === 'number' ? value : Number(toText(value)))

const FUNCTIONS: Record<string, Fn> = {
  '@index': ({ offset }, ctx) => {
    if (ctx.scope.index === undefined) throw new Error('@index outside a template')
    return ctx.scope.index + (typeof offset === 'number' ? offset : 0)
  },
  required: ({ value }) => (Array.isArray(value) ? value.length > 0 : truthy(value)),
  regex: ({ value, pattern }) => {
    try {
      return new RegExp(toText(pattern)).test(toText(value))
    } catch {
      return false
    }
  },
  length: ({ value, min, max }) => {
    const length = Array.isArray(value) ? value.length : toText(value).length
    return (min === undefined || length >= numberOf(min)) && (max === undefined || length <= numberOf(max))
  },
  numeric: ({ value, min, max }) => {
    const number = numberOf(value)
    if (value === null || value === undefined || value === '' || Number.isNaN(number)) return false
    return (min === undefined || number >= numberOf(min)) && (max === undefined || number <= numberOf(max))
  },
  email: ({ value }) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toText(value)),
  and: ({ values }) => Array.isArray(values) && values.every(truthy),
  or: ({ values }) => Array.isArray(values) && values.some(truthy),
  not: ({ value }) => !truthy(value),
  formatString: ({ value }, ctx) => interpolate(toText(value), ctx),
  formatNumber: ({ value, decimals, grouping }, ctx) =>
    new Intl.NumberFormat(ctx.locale, {
      minimumFractionDigits: decimals === undefined ? undefined : numberOf(decimals),
      maximumFractionDigits: decimals === undefined ? undefined : numberOf(decimals),
      useGrouping: grouping === undefined ? true : truthy(grouping),
    }).format(numberOf(value)),
  formatCurrency: ({ value, currency, decimals }, ctx) => {
    try {
      return new Intl.NumberFormat(ctx.locale, {
        style: 'currency',
        currency: toText(currency),
        minimumFractionDigits: decimals === undefined ? undefined : numberOf(decimals),
        maximumFractionDigits: decimals === undefined ? undefined : numberOf(decimals),
      }).format(numberOf(value))
    } catch {
      return `${numberOf(value)} ${toText(currency)}`
    }
  },
  formatDate: ({ value, format }) => {
    const date = typeof value === 'number' ? new Date(value) : new Date(toText(value))
    if (Number.isNaN(date.getTime())) return ''
    try {
      return formatDateFns(date, toText(format) || 'yyyy-MM-dd HH:mm')
    } catch {
      return date.toISOString()
    }
  },
  pluralize: (args, ctx) => {
    const count = numberOf(args.value)
    if (count === 0 && args.zero !== undefined) return toText(args.zero)
    const category = new Intl.PluralRules(ctx.locale).select(count)
    return toText(args[category] ?? args.other)
  },
  // A local action, only meaningful when tapped (see `openUrlOf`).
  openUrl: () => undefined,
}

const isCall = (value: unknown): value is { call: string; args?: Record<string, unknown> } =>
  isObject(value) && typeof value.call === 'string'

const isBinding = (value: unknown): value is { path: string } =>
  isObject(value) && typeof value.path === 'string' && Object.keys(value).length === 1

/** Resolve a dynamic value: a literal, a `{path}` binding or a function call. */
export const evaluate = (value: unknown, ctx: EvalContext): unknown => {
  if (isBinding(value)) return getAt(ctx.model, resolvePointer(value.path, ctx.scope))
  if (isCall(value)) {
    const fn = FUNCTIONS[value.call]
    if (!fn) return undefined
    const args: Record<string, unknown> = {}
    for (const [key, arg] of Object.entries(value.args ?? {})) args[key] = evaluate(arg, ctx)
    try {
      return fn(args, ctx)
    } catch {
      return undefined
    }
  }
  return value
}

/** Resolve every dynamic value inside an action context. */
export const evaluateDeep = (value: unknown, ctx: EvalContext): Json => {
  if (isBinding(value) || isCall(value)) return (evaluate(value, ctx) ?? null) as Json
  if (Array.isArray(value)) return value.map((item) => evaluateDeep(item, ctx))
  if (isObject(value)) {
    const out: JsonObject = {}
    for (const [key, item] of Object.entries(value)) out[key] = evaluateDeep(item, ctx)
    return out
  }
  return (value ?? null) as Json
}

export const evaluateText = (value: unknown, ctx: EvalContext): string => toText(evaluate(value, ctx))
export const evaluateBoolean = (value: unknown, ctx: EvalContext): boolean => truthy(evaluate(value, ctx))

/**
 * `formatString` expressions: `${/abs/path}`, `${rel/path}` and
 * `${fn(name: value, other: 'text', nested: ${/path})}`; `\${` is a literal.
 */
const interpolate = (template: string, ctx: EvalContext): string => {
  let out = ''
  let i = 0
  while (i < template.length) {
    if (template.startsWith('\\${', i)) {
      out += '${'
      i += 3
    } else if (template.startsWith('${', i)) {
      const end = matchingBrace(template, i + 2)
      if (end < 0) {
        out += template.slice(i)
        break
      }
      out += toText(expression(template.slice(i + 2, end).trim(), ctx))
      i = end + 1
    } else {
      out += template[i++]
    }
  }
  return out
}

const matchingBrace = (text: string, from: number): number => {
  let depth = 1
  let quote: string | undefined
  for (let i = from; i < text.length; i++) {
    const char = text[i]
    if (quote) {
      if (char === quote) quote = undefined
    } else if (char === "'" || char === '"') quote = char
    else if (char === '{') depth++
    else if (char === '}' && --depth === 0) return i
  }
  return -1
}

const expression = (source: string, ctx: EvalContext): unknown => {
  const call = source.match(/^(@?[A-Za-z_][\w]*)\s*\(([\s\S]*)\)$/)
  if (!call) return getAt(ctx.model, resolvePointer(source, ctx.scope))
  const [, name, argSource] = call
  const args: Record<string, unknown> = {}
  for (const part of splitArgs(argSource)) {
    const colon = part.indexOf(':')
    if (colon < 0) continue
    args[part.slice(0, colon).trim()] = argument(part.slice(colon + 1).trim(), ctx)
  }
  return evaluate({ call: name, args }, ctx)
}

const splitArgs = (source: string): string[] => {
  const parts: string[] = []
  let depth = 0
  let quote: string | undefined
  let start = 0
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (quote) {
      if (char === quote) quote = undefined
    } else if (char === "'" || char === '"') quote = char
    else if (char === '{' || char === '(') depth++
    else if (char === '}' || char === ')') depth--
    else if (char === ',' && depth === 0) {
      parts.push(source.slice(start, i))
      start = i + 1
    }
  }
  if (source.slice(start).trim()) parts.push(source.slice(start))
  return parts
}

const argument = (source: string, ctx: EvalContext): unknown => {
  if (/^'.*'$|^".*"$/s.test(source)) return source.slice(1, -1)
  if (source.startsWith('${') && source.endsWith('}')) return expression(source.slice(2, -1).trim(), ctx)
  if (source === 'true' || source === 'false') return source === 'true'
  if (source === 'null') return null
  const number = Number(source)
  if (source !== '' && !Number.isNaN(number)) return number
  return getAt(ctx.model, resolvePointer(source, ctx.scope))
}

/** The URL of an `openUrl` local action, if `action` is one. */
export const openUrlOf = (action: unknown, ctx: EvalContext): string | undefined => {
  const call = isObject(action) ? (action.functionCall ?? action.call) : undefined
  const fnCall = isCall(call) ? call : isCall(action) ? action : undefined
  if (fnCall?.call !== 'openUrl') return undefined
  const url = toText(evaluate(fnCall.args?.url, ctx))
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}
