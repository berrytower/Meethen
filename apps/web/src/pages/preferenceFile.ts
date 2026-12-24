import { outputs } from '../languages'
import { defaultAppearance, validAppearance, type Appearance } from '../appearance'
import { defaultPreferences, efforts, type Preferences } from '../preferences'

export type Settings = { appearance: Appearance; preferences: Preferences }

const strings = (items: string[], count: number, max: number) => Array.isArray(items)
  && items.length <= count && items.every(item => typeof item === 'string' && item.trim() && item.length <= max)
  && new Set(items.map(item => item.trim().toLowerCase())).size === items.length
function sameKeys(item: object, shape: object) {
  return item && Object.keys(item).length === Object.keys(shape).length
    && Object.keys(shape).every(key => Object.hasOwn(item, key))
}
const text = (value: string, max: number) => typeof value === 'string' && value.length <= max

export function validGlossary(items: Preferences['glossary']) {
  return Array.isArray(items) && items.every(item => sameKeys(item, {name:'', note:'', category:''})
    && text(item.note, 300) && text(item.category, 100)) && strings(items.map(item => item.name), 500, 100)
}
export function validTemplates(items: Preferences['templates']) {
  return Array.isArray(items) && items.every(item => sameKeys(item, {name:'', sections:[], instructions:''})
    && text(item.instructions, 2000) && strings(item.sections, 20, 100) && item.sections.length > 0)
    && strings(items.map(item => item.name), 50, 100)
}

export function encodeSettings({preferences, appearance}: Settings) {
  return { version: 1, appearance, preferences: { ...preferences, revision: 0, recent: [] } }
}

export function parseSettings(data: string, revision: number): Settings {
  const file = JSON.parse(data)
  if (file?.version !== 1 || !sameKeys(file, { version: 1, appearance: {}, preferences: {} })) throw Error()
  const { appearance } = file as Settings
  if (appearance && !Object.hasOwn(appearance, 'text')) appearance.text = defaultAppearance.text
  // Older exports predate the independent minutes model and AI options.
  const p = { transcript_script:null, organize_llm:'', extend:false, preload:false, ...file.preferences,
    ai: { organize_reasoning:'auto', ...file.preferences?.ai } } as Preferences
  if (!sameKeys(appearance, defaultAppearance) || !validAppearance(appearance)
    || !sameKeys(p, defaultPreferences) || !sameKeys(p.ai, defaultPreferences.ai)) throw Error()
  const ai = p.ai
  if (!text(p.llm, 128) || (p.llm && !p.llm.includes(':')) || !text(p.voice, 128) || (p.voice && !p.voice.includes(':')) || !['auto','zh','en','ja'].includes(p.spoken)
    || (p.transcript_script !== null && !['original','zh-TW','zh-CN'].includes(p.transcript_script ?? ''))
    || ![...outputs,'auto','ui'].includes(ai.language) || !['natural','formal','professional'].includes(ai.tone)
    || !['short','normal','full'].includes(ai.detail) || !['bullet','text','group'].includes(ai.format)
    || !['keep','translate'].includes(ai.terms) || !efforts.includes(ai.reasoning)
    || !text(p.organize_llm,128) || (p.organize_llm && !p.organize_llm.includes(':')) || !efforts.includes(ai.organize_reasoning)
    || typeof p.extend !== 'boolean' || typeof p.preload !== 'boolean'
    || typeof ai.timestamps !== 'boolean' || typeof ai.conclusionFirst !== 'boolean' || !text(ai.instructions, 2000)
    || !validGlossary(p.glossary) || !validTemplates(p.templates)
    || (ai.template !== '' && !p.templates.some(item => item.name === ai.template))
    || !strings(p.favorites, 100, 128) || !strings(p.recent, 20, 128)) throw Error()
  return { appearance, preferences: { ...p, revision } }
}

export function downloadSettings(name: string, value: unknown) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], {type: 'application/json'}))
  link.download = 'meethen-' + name + '.json'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
