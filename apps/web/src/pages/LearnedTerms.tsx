import { msg } from '../messages'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { request } from '../api'

type Term = { original: string; replacement: string; count: number }
type Props = { en: boolean; terms: { name:string }[]; add: (name:string) => void }

export function LearnedTerms({ en, terms, add }: Props) {
  const [open, setOpen] = useState(false)
  const client = useQueryClient()
  const queryKey = ['learned-terms', 'list']
  const query = useQuery({
    queryKey, enabled:open, retry:false, gcTime:0,
    queryFn: ({signal}) => request<Term[]>('/meetings/learned-terms/list', { signal }),
  })
  const save = useMutation({
    retry:false,
    mutationFn: ({ original, replacement, value }: Omit<Term,'count'> & { value:string|null }) =>
      request<Term[]>('/meetings/learned-terms/update', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ original, replacement, value }),
      }),
    onSuccess: data => {
      client.setQueryData(queryKey, data)
      void client.invalidateQueries({queryKey:['learned-terms']})
    },
  })
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{msg(en, 'LearnedTerms.learnedFromCorrections')}</summary>
    <small>{msg(en, 'LearnedTerms.changesHereTakeEffectImmediatelyOnThis')}</small>
    {query.isError || save.isError ? <p role="alert">{msg(en, 'LearnedTerms.checkTheSpellingOrRefreshThisList')}</p>
      : query.data?.length === 0 && <p>{msg(en, 'LearnedTerms.noTermsLearnedYet')}</p>}
    {query.data?.map(({original,replacement,count}) =>
      <form className="pref-entry" key={original+':'+replacement} onSubmit={event => {
        event.preventDefault()
        const value = String(new FormData(event.currentTarget).get('term')).trim()
        if (value && value !== replacement) save.mutate({original,replacement,value})
      }}>
        <label>{original} → <input name="term" required minLength={2} maxLength={20} defaultValue={replacement}/></label>
        <div className="pref-buttons">
          <small>{msg(en, 'LearnedTerms.passages', { count })}</small>
          <button type="submit" disabled={save.isPending}>{msg(en, 'LearnedTerms.updateSpelling')}</button>
          <button type="button" disabled={save.isPending} onClick={() => save.mutate({original,replacement,value:null})}>{msg(en, 'LearnedTerms.forget')}</button>
          <button type="button" disabled={save.isPending || terms.length>=500 || terms.some(t=>t.name.toLowerCase()===replacement.toLowerCase())}
            onClick={() => add(replacement)}>{msg(en, 'LearnedTerms.addToGlossary')} · {replacement}</button>
        </div>
      </form>)}
  </details>
}
