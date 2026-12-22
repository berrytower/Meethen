import i18n from './i18n'
import { uiLanguage, type Locale } from './languages'
import { workspaceMessages } from './locales/workspaceMessages'
import { audioMessages } from './locales/audioMessages'
import { settingsMessages } from './locales/settingsMessages'
import { writingMessages } from './locales/writingMessages'

export const messages = { ...workspaceMessages, ...settingsMessages, ...audioMessages, ...writingMessages }
export type MessageKey = keyof typeof messages
const columns = { en: 0, 'zh-TW': 1, 'zh-CN': 2 } satisfies Record<Locale, number>
for (const [locale, index] of Object.entries(columns)) {
  const strings = Object.fromEntries(Object.entries(messages).map(([key, row]) => [key, row[index]]))
  i18n.addResourceBundle(locale, 'labels', strings)
}

// Keep explicit English overrides in older callers until they accept a full locale.
export function msg(language: boolean | Locale, key: keyof typeof messages, values?: Record<string, unknown>): string {
  return i18n.t(key, { lng: typeof language === 'boolean' ? uiLanguage(language) : language, ns: 'labels', keySeparator: false, replace: values })
}

// Stored messages may be from another locale or an older service. Only show known codes.
export function failureMessage(language: boolean | Locale, code: string | null): string {
  const key = 'error.' + code
  return msg(language, Object.hasOwn(messages, key) ? key as MessageKey : 'error.processing_failed')
}
