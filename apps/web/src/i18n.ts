import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { resources } from './locales/base'
import { interfaceChoice, resolveInterface } from './languages'

i18n.on('languageChanged', language => { document.documentElement.lang = language })
window.addEventListener('languagechange', () => {
  if (interfaceChoice === 'browser') void i18n.changeLanguage(resolveInterface(interfaceChoice))
})
void i18n.use(initReactI18next).init({
  resources, lng: resolveInterface(interfaceChoice), load: 'currentOnly',
  fallbackLng: 'en', interpolation: { escapeValue: false },
})
export default i18n
