import type { CSSProperties } from 'react'

export const palette = {
  pine: ['#215f4b', '#87d7b5'], indigo: ['#4049ae', '#aebaff'],
  amber: ['#895004', '#ffc774'], wisteria: ['#75429b', '#d9afff'],
}
export type Appearance = {
  mode: 'auto' | 'light' | 'dark'
  color: keyof typeof palette
  background: string
  accent: string
  text: string
  font: 'sans' | 'serif' | 'system'
  size: 16 | 18 | 20 | 22
  spacing: 'compact' | 'normal' | 'loose'
  measure: 'narrow' | 'standard' | 'wide'
  density: 'compact' | 'comfortable'
  compact: boolean
  rail: number | null
}
export const defaultAppearance: Appearance = {
  mode: 'auto', color: 'pine', background: '', accent: '', text: '', font: 'sans',
  size: 18, spacing: 'normal', measure: 'standard', density: 'comfortable', compact: false, rail: null,
}
export const railLimits = { min: 320, max: 720 }
export const navKey = 'meethen.navigation.compact'
export const widthKey = 'meethen.meeting-tools.width'
const styleKey = 'meethen.appearance.v1'
export const appearanceChanged = 'meethen:appearance'
export const navigationChanged = 'meethen:navigation'
const hex = /^#[a-f0-9]{6}$/i

export function validAppearance(a: Appearance) {
  return !!a && ['auto', 'light', 'dark'].includes(a.mode) && typeof a.color === 'string' && Object.hasOwn(palette, a.color)
    && [16, 18, 20, 22].includes(a.size) && ['sans', 'serif', 'system'].includes(a.font)
    && ['compact', 'normal', 'loose'].includes(a.spacing) && ['narrow', 'standard', 'wide'].includes(a.measure)
    && ['compact', 'comfortable'].includes(a.density) && typeof a.compact === 'boolean'
    && (a.rail === null || (Number.isInteger(a.rail) && a.rail >= railLimits.min && a.rail <= railLimits.max))
    && [a.background, a.accent, a.text].every(value => typeof value === 'string' && (!value || hex.test(value)))
}
export function readAppearance(): Appearance {
  try {
    const rail = Number(localStorage.getItem(widthKey))
    const parsed = JSON.parse(localStorage.getItem(styleKey) || '{}')
    const value = { ...defaultAppearance, ...parsed, compact: localStorage.getItem(navKey) === '1',
      rail: Number.isInteger(rail) && rail >= railLimits.min && rail <= railLimits.max ? rail : null }
    if (validAppearance(value)) return value
  } catch { /* Storage may be disabled or from an older client. */ }
  return defaultAppearance
}

function luminance(color: string) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const value = parseInt(color.slice(i, i + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export function colors(a: Appearance, darkSystem: boolean) {
  const dark = a.mode === 'auto' ? darkSystem : a.mode === 'dark'
  const index = dark ? 1 : 0
  const presetBackground = dark ? '#1c2126' : '#ffffff'
  const presetAccent = palette[a.color][index]
  const background = hex.test(a.background) ? a.background : presetBackground
  const accent = hex.test(a.accent) ? a.accent : presetAccent
  const surface = luminance(background)
  const darkSurface = surface < .18
  const presetText = darkSurface ? '#f1f4f6' : '#1c2924'
  const text = hex.test(a.text) ? a.text : presetText
  const tone = luminance(accent)
  const ratio = (Math.max(tone, surface) + .05) / (Math.min(tone, surface) + .05)
  return { index, background, accent, text, presetBackground, presetAccent, presetText, ratio, darkSurface, tone }
}
export function appearanceStyle(a: Appearance, darkSystem: boolean) {
  const { background, accent, text, presetText, darkSurface, tone, ratio } = colors(a, darkSystem)
  // The mode selects presets. Foreground colors follow the actual swatches.
  return {
    colorScheme: darkSurface ? 'dark' : 'light',
    '--surface': background,
    '--accent': accent,
    '--text': text,
    '--auto-text': presetText,
    '--control-accent': ratio < 3 ? presetText : accent,
    '--on-accent': a.accent || a.background ? (tone < .18 ? '#fff' : '#000') : 'var(--surface)',
    '--reading-size': a.size + 'px',
    '--reading-font': { serif: 'Georgia, "Noto Serif TC", "PMingLiU", serif',
      sans: '"IBM Plex Sans", "Microsoft JhengHei", "PingFang TC", sans-serif', system: 'system-ui, sans-serif' }[a.font],
    '--reading-gap': { compact: '8px', normal: '14px', loose: '24px' }[a.spacing],
    '--reading-height': { compact: 1.55, normal: 1.75, loose: 2 }[a.spacing],
    '--reading-width': { narrow: '30rem', standard: '44rem', wide: '100%' }[a.measure],
  } as CSSProperties
}

export function applyAppearance() {
  const value = readAppearance()
  const root = document.documentElement
  root.dataset.density = value.density
  const style = appearanceStyle(value, window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
  for (const [key, property] of Object.entries(style)) {
    if (key.startsWith('--')) root.style.setProperty(key, String(property))
  }
  root.style.colorScheme = style.colorScheme ?? ''
}
export function saveAppearance(value: Appearance) {
  const { compact, rail, ...settings } = value
  localStorage.setItem(styleKey, JSON.stringify(settings))
  if (compact) localStorage.setItem(navKey, '1')
  else localStorage.removeItem(navKey)
  if (rail === null) localStorage.removeItem(widthKey)
  else localStorage.setItem(widthKey, String(rail))
  applyAppearance()
  window.dispatchEvent(new Event(appearanceChanged))
}
