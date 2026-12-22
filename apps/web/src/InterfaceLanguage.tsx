import { Languages } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { chooseInterface, interfaceChoice, interfaces, languages, uiLanguage, type InterfaceChoice } from './languages'

const labels = {
  en: ['Interface language', 'Use browser language'],
  'zh-TW': ['介面語言', '跟隨瀏覽器'],
  'zh-CN': ['界面语言', '跟随浏览器'],
}

export function InterfaceLanguage({ compact = false }: { compact?: boolean }) {
  useTranslation()
  const locale = uiLanguage()
  const [label, automatic] = labels[locale]
  const picker = <select aria-label={label} value={interfaceChoice}
    onChange={event => void chooseInterface(event.target.value as InterfaceChoice)}>
    <option value="browser">{automatic}</option>
    {interfaces.map(key => <option lang={key} key={key} value={key}>{languages[key].name}</option>)}
  </select>
  return compact
    ? <label className="wb-language" title={label}><Languages size={18} aria-hidden="true"/>
        <span>{languages[locale].name}</span>{picker}</label>
    : <label>{label}{picker}</label>
}
