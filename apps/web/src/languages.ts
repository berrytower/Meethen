import i18n from 'i18next'
import catalog from '../../api/meethen/languages.json'
import type { resources } from './locales/base'

export type Locale = keyof typeof resources
export type OutputLanguage = keyof typeof catalog | 'auto' | 'ui'
export type InterfaceChoice = Locale | 'browser'
export const languages = catalog
export const interfaces = (Object.keys(catalog) as (keyof typeof catalog)[])
  .filter((key): key is Locale => catalog[key].ui)
export const outputs = (Object.keys(catalog) as (keyof typeof catalog)[]).filter(key => catalog[key].output)
export function isLocale(value: unknown): value is Locale {
  return interfaces.some(key => key === value)
}
export function browserLanguage(tags: readonly string[]): Locale {
  for (const tag of tags) {
    try {
      const { language, script, region } = new Intl.Locale(tag.replaceAll('_', '-'))
      for (const alias of [script && language + '-' + script, region && language + '-' + region, language]) {
        const key = alias && interfaces.find(key => catalog[key].aliases.includes(alias))
        if (key) return key
      }
    } catch { /* Try the next browser preference. */ }
  }
  return 'en'
}

const storageKey = 'meethen-language'
function readChoice(): InterfaceChoice {
  try {
    const choice = localStorage.getItem(storageKey)
    if (isLocale(choice)) return choice
  } catch { /* Session only. */ }
  return 'browser'
}
export let interfaceChoice = readChoice()
export function resolveInterface(choice: InterfaceChoice) {
  return choice === 'browser' ? browserLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]) : choice
}
export function chooseInterface(choice: InterfaceChoice) {
  interfaceChoice = choice
  try { localStorage.setItem(storageKey, choice) } catch { /* Session only. */ }
  return i18n.changeLanguage(resolveInterface(choice))
}

export function uiLanguage(english = i18n.resolvedLanguage === 'en'): Locale {
  return english ? 'en' : i18n.resolvedLanguage === 'zh-CN' ? 'zh-CN' : 'zh-TW'
}

export function copyKey(english = i18n.resolvedLanguage === 'en') {
  return english ? 'en' : uiLanguage(false) === 'zh-CN' ? 'cn' : 'zh'
}

export function labelColumn(english: boolean) {
  return english ? 1 : uiLanguage(false) === 'zh-CN' ? 2 : 0
}

export function chinese(traditional: string, simplified: string): string {
  return uiLanguage(false) === 'zh-CN' ? simplified : traditional
}

const initialLanguage = resolveInterface(interfaceChoice)
export const initialScript = initialLanguage === 'en' ? 'original' : initialLanguage

// A fixed output locale also fixes the task prompt. Only source detection needs a UI fallback.
export function taskLanguage(ui: Locale, output?: OutputLanguage): Locale {
  if (isLocale(output)) return output
  return output === 'ja' ? 'en' : ui
}
