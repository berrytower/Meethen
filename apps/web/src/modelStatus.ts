import { msg } from './messages'
export function availableFirst(a:{available:boolean}, b:{available:boolean}) {
  return Number(b.available) - Number(a.available)
}

export function unavailable(model: {status?:string} | undefined, en:boolean) {
  switch (model?.status) {
    case 'verify_speech': return msg(en, 'modelStatus.refreshToVerifyASRSupport')
    case 'not_installed': return msg(en, 'modelStatus.notInstalled')
    case 'runtime_missing': return msg(en, 'modelStatus.vLLMSetupRequired')
    case 'disabled': return msg(en, 'modelStatus.disabled')
    case 'unconfigured': return msg(en, 'modelStatus.setupRequired')
    default: return msg(en, 'modelStatus.unavailable')
  }
}
