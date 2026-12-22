import { msg } from './messages'
export const subscriptionName = (en: boolean) => msg(en, 'serviceName.chatGPTSubscription')

type Service = { provider: string; source?: string; host?: string; remote?: boolean }

export function serviceName(model: Service, en: boolean) {
  if (model.source === 'subscription') return subscriptionName(en)
  const location = model.remote === false ? (msg(en, 'serviceName.local')) : (msg(en, 'serviceName.remote'))
  return [location, model.provider, model.host].filter(Boolean).join(' · ')
}
