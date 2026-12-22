import { Fragment, useSyncExternalStore, type ReactNode } from 'react'

/** App languages. English is built in, the rest load on demand. Names are shown in their own language. */
export const languages = [
  ['en', 'English'],
  ['es', 'Español'],
  ['de', 'Deutsch'],
  ['fr', 'Français'],
  ['pt', 'Português'],
  ['it', 'Italiano'],
  ['nl', 'Nederlands'],
  ['tr', 'Türkçe'],
  ['ru', 'Русский'],
  ['zh', '中文'],
  ['ja', '日本語'],
  ['ko', '한국어'],
] as const

export type Language = typeof languages[number][0]
type Dictionary = Record<string, string>

const loaders: Record<Exclude<Language, 'en'>, () => Promise<{ default: Dictionary }>> = {
  es: () => import('./locales/es'),
  de: () => import('./locales/de'),
  fr: () => import('./locales/fr'),
  pt: () => import('./locales/pt'),
  it: () => import('./locales/it'),
  nl: () => import('./locales/nl'),
  tr: () => import('./locales/tr'),
  ru: () => import('./locales/ru'),
  zh: () => import('./locales/zh'),
  ja: () => import('./locales/ja'),
  ko: () => import('./locales/ko'),
}

const KEY = 'still.language'
const isLanguage = (value: unknown): value is Language => languages.some(([code]) => code === value)

/** What the device asks for, English if none of ours match. */
export function deviceLanguage(): Language {
  for (const tag of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const base = tag?.toLowerCase().split('-')[0]
    if (isLanguage(base)) return base
  }
  return 'en'
}

function savedChoice(): Language | 'auto' {
  try {
    const value = localStorage.getItem(KEY)
    return isLanguage(value) ? value : 'auto'
  } catch { return 'auto' }
}

let choice = savedChoice()
let current: Language = 'en'
let dictionary: Dictionary = {}
let request = 0
const listeners = new Set<() => void>()

async function apply(language: Language, loaded?: () => void) {
  const id = ++request
  const next = language === 'en' ? {} : (await loaders[language]()).default
  if (id !== request) return
  loaded?.()
  dictionary = next
  current = language
  document.documentElement.lang = language
  listeners.forEach((listener) => listener())
}

/** Resolves once the first language is loaded, so the app never flashes English. */
export const languageReady = apply(choice === 'auto' ? deviceLanguage() : choice).catch(() => undefined)

/** 'auto' follows the device. */
export function languageChoice() { return choice }

/** Loads the language first and only then saves the choice. Throws when its file can't load (no connection), with nothing changed. */
export async function setLanguage(next: Language | 'auto') {
  await apply(next === 'auto' ? deviceLanguage() : next, () => {
    choice = next
    try {
      if (next === 'auto') localStorage.removeItem(KEY)
      else localStorage.setItem(KEY, next)
    } catch { /* Keep it for this visit. */ }
  })
}

// The device language can change while the app is open.
addEventListener('languagechange', () => { if (choice === 'auto') void apply(deviceLanguage()).catch(() => undefined) })

/** Locale for dates and times: the app language, in the device's own flavor of it when they match (en-GB keeps 24h time). `english` is what English falls back to. */
export function dateLocale(english?: string) {
  if (current === 'en' && english) return english
  return (navigator.languages?.length ? navigator.languages : [navigator.language]).find((tag) => tag?.toLowerCase().split('-')[0] === current) ?? current
}

/** Re-render on language change. */
export function useLanguage() {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener) }, () => current)
}

/** Translate an English string. {name} placeholders get filled from `values`. Unknown strings stay English. */
export function t(text: string, values?: Record<string, string | number>) {
  const out = dictionary[text] ?? text
  return values ? out.replace(/\{(\w+)\}/g, (match, key: string) => key in values ? String(values[key]) : match) : out
}

// Errors with a coin, a network or an amount inside are thrown as finished English text, so they match no key.
// These are the sentences they were built from. More specific ones first.
const errorShapes = [
  'Use up to {decimals} decimal places.',
  'Enter at least {amount} {symbol}.',
  'Enter a valid {name} mainnet address.',
  'Enter a valid {name} address ({hint}).',
  'Enter a valid {network} address.',
  'Enter a valid address starting with {prefix}1.',
  'Enter a valid {network} token contract address.',
  'No token found at this address on {network}. Check the network and address.',
  "That is the {symbol} contract itself. Tokens sent there are lost; use the recipient's wallet address.",
  'Insufficient {symbol} to cover the amount and network fee.',
  'Insufficient {symbol} to cover the network fee.',
  'Insufficient {symbol} to cover this transfer.',
  'Insufficient {symbol} to cover this swap.',
  'Insufficient {symbol} in your associated token account.',
  'Insufficient ALGO. {amount} ALGO stays locked as the minimum balance.',
  'Insufficient NEAR. {amount} NEAR stays locked for account storage.',
  'Insufficient XLM. Stellar keeps {amount} XLM locked as the account reserve.',
  'Insufficient {symbol}. Receive some first to activate this address.',
  'Insufficient {symbol}. Receive some {coin} first to activate this address.',
  'Insufficient confirmed {symbol} in the available inputs to cover this amount and fee.',
  'There is no confirmed {symbol} to spend from this address.',
  'There is no confirmed {symbol} to spend yet.',
  'Send at least {amount} XRP to activate this address.',
  'Keep the memo under {count} bytes.',
  '{name} memos fit up to {count} bytes.',
  '{name} transfers from Still don’t carry a memo.',
  '{name} transfers don’t carry a memo.',
  'The {name} fee quote expired. Request another quote.',
  'The {name} quote expired. Request another quote.',
  '{name} network fees are currently unavailable.',
  'The {name} provider returned an unsuccessful response.',
  'The {name} provider could not load transaction data.',
  'The {name} provider could not load your coins.',
  'The {name} provider could not load the balance.',
  'The {name} provider did not return a balance.',
  'The provider is connected to a different {name} network.',
  '{name} submission is unverified.',
  "{symbol} on {network} can't be swapped right now.",
  'Open the {app} app on your Ledger and try again.',
  'Turn on Blind signing in the {app} app settings on your Ledger, then try again.',
  'Your Ledger answered with an error ({code}).',
  'No {device} was found. Plug it in, unlock it and try again.',
  'Your {device} answered with an error. Unlock it and try again.',
  'Update your {device} in {app} and try again.',
  "{symbol} on {network} can't be swapped with Monero right now.",
  "{symbol} can't be swapped with Monero. Try a main coin, USDT or USDC.",
  'Swap at least {amount} {symbol} with Monero.',
  'Swap at most {amount} {symbol} with Monero.',
]
let shapes: { key: string; match: RegExp; names: string[] }[] | undefined

/** t for errors and toasts: also translates a sentence that was thrown with its values already filled in. */
export function tError(text: string) {
  if (current === 'en' || text in dictionary) return dictionary[text] ?? text
  shapes ??= errorShapes.map((key) => ({
    key,
    names: [...key.matchAll(/\{(\w+)\}/g)].map((found) => found[1]),
    match: new RegExp(`^${key.split(/\{\w+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+?)')}$`),
  }))
  for (const { key, match, names } of shapes) {
    const found = key in dictionary && match.exec(text)
    if (found) return t(key, Object.fromEntries(names.map((name, index) => [name, found[index + 1]])))
  }
  return text
}

/** Same as t, but placeholders can be elements (bold names, links). */
export function tx(text: string, values: Record<string, ReactNode>): ReactNode {
  return (dictionary[text] ?? text).split(/(\{\w+\})/).map((part, index) => {
    const key = /^\{(\w+)\}$/.exec(part)?.[1]
    return <Fragment key={index}>{key && key in values ? values[key] : part}</Fragment>
  })
}
