import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { request, ApiError } from '../api'

export type Text = (key: import('../messages').MessageKey)=>string
type Models = Record<string,'llm'|'speech'>
export type Provider = {
  id:string; name:string; source:string; url:string; enabled:boolean; models:Models; generation:string
  aliases:Record<string,string>; hasKey:boolean; discovered:Models
}
export const providers:Record<string,string> = {openai:'OpenAI API',anthropic:'Anthropic Claude',gemini:'Google Gemini',compatible:'OpenAI compatible',vllm:'vLLM'}
export const base='/workspace/providers'
export function useControls(t:Text){
  const client=useQueryClient()
  const [status,report]=useState('')
  const [busy,setBusy]=useState(false)
  const [failed,setFailed]=useState(false)
  async function send(path:string,method:string,body?:unknown,quiet=false){
    if(busy) return false
    setBusy(true);setFailed(false);report(t('serviceControls.working'))
    try{
      const result=await request<{ms?:number;discovered?:Models}>(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      report(quiet?'':result.ms!==undefined?t('serviceControls.benchmark')+result.ms+' ms':path.endsWith('/refresh')?
        t('serviceControls.listUpdatedNamesOnlyModelsFound')+Object.keys(result.discovered??{}).length:t('serviceControls.updated'))
      return true
    }catch(error){
      setFailed(true)
      const code=error instanceof ApiError ? error.message : ''
      const messages:Record<string,string>={
        provider_changed:t('serviceControls.connectionChangedReopenToEdit'),
        duplicate_name:t('serviceControls.chooseAUniqueName'),
        invalid_endpoint:t('serviceControls.useHTTPSOrALoopbackURL'),
        connection_inactive:t('serviceControls.enableTheConnectionAndSetAKey'),
        provider_denied:t('serviceControls.checkAPIKeyPermissionsAndQuota'),
        credential_store_unavailable:t('serviceControls.windowsCredentialManagerIsUnavailable'),
        invalid_catalog:t('serviceControls.checkServiceURLAndModelListingSupport'),
        insufficient_vram:t('serviceControls.notEnoughVRAMUnloadAModelOr'),
        runtime_unavailable:t('serviceControls.checkWSLCAndGPUAvailability'),
        download_changed:t('serviceControls.theDownloadChangedCheckTheCurrentProgress'),
        model_changed:t('serviceControls.theModelChangedCheckTheRefreshedList'),
        model_busy:t('serviceControls.modelInUseCheckOtherWorkspacesAnd'),
        already_managed:t('serviceControls.thisModelAlreadyHasADownloadOr'),
        download_exists:t('serviceControls.theDownloadFolderAlreadyExistsCheckModel'),
        files_changed:t('serviceControls.modelFilesChangedOrAreInaccessibleCheck'),
        shared_files:t('serviceControls.cannotDeleteAFolderContainingSharedFiles'),
        not_owned:t('serviceControls.cannotVerifyModelOwnershipRefreshTheList'),
        invalid_model_path:t('serviceControls.chooseALocalFolderContainingConfigAnd'),
      }
      report(messages[code]??t('serviceControls.checkSettingsAndRetry')+' '+code)
      return false
    }finally{
      // A slow initial list must not overwrite the just-saved connection or task.
      const queryKey=[path.startsWith(base)?'providers':'local-models']
      await client.cancelQueries({queryKey,exact:true})
      const keys=path.startsWith(base)?['workspace-models','providers']:['workspace-models','local-models','hardware']
      for(const key of keys) void client.invalidateQueries({queryKey:[key]})
      setBusy(false)
    }
  }
  return {send,busy,status,failed}
}
