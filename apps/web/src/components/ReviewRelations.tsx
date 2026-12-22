import { labelColumn } from '../languages'
import { msg } from '../messages'
import { sourceName, type ReviewComparison, type ReviewQuote, type ReviewRelation } from './localReviewApi'

const kinds = {
  change: ['變更', 'Change', '变更', '這項變更的適用範圍和生效日是什麼？', 'When does this change take effect, and what does it cover?', '这项变更的适用范围和生效日是什么？'],
  continued: ['延續', 'Continued', '延续', '兩場記載相同的內容，目前仍然適用嗎？', 'Does this still apply under the same conditions?', '两场记载相同的内容，目前仍然适用吗？'],
  conflict: ['說法矛盾', 'Conflicting accounts', '说法矛盾', '兩場的說法不同，哪一項有確認依據？', 'Which account has been confirmed?', '两场的说法不同，哪一项有确认依据？'],
  gap: ['待補', 'Open question', '待补', '這項說法還缺哪些確認依據？', 'What evidence is still needed to confirm this?', '这项说法还缺哪些确认依据？'],
  related: ['相關說法', 'Related statements', '相关说法', '兩場提到的內容有何關聯，適用條件相同嗎？', 'How are these statements related? Do the same conditions apply?', '两场提到的内容有何关联，适用条件相同吗？'],
}
const status = {
  record: ['', '', ''], approval: ['記載同意或核准', 'Approval recorded', '记载同意或批准'],
  proposal: ['提議，仍待確認', 'Proposal awaiting confirmation', '提议，仍待确认'], pending: ['尚待確認', 'Unconfirmed', '尚待确认'],
}
type Pair = { relation: ReviewRelation; here: ReviewQuote; earlier: ReviewQuote[] }

function pairs(view: ReviewComparison) {
  const groups = new Map<string, Pair>()
  for (const relation of view.relations ?? []) {
    const here = view.quotes.find(q => q.key === relation.current)
    const prior = view.quotes.find(q => q.key === relation.prior)
    if (!here || !prior || here.kind !== 'passage' || prior.kind === 'note' || here.meeting_id === prior.meeting_id) continue
    const key = JSON.stringify([here.key, prior.meeting_id, relation.kind, relation.prior_status])
    const group = groups.get(key)
    if (group) group.earlier.push(prior)
    else groups.set(key, { relation, here, earlier: [prior] })
  }
  return [...groups.values()]
}

export function ReviewRelations({ view, en }: {
  view: ReviewComparison
  en: boolean
}) {
  const groups = pairs(view)
  if (!groups.length) return null
  const title = msg(en, 'ReviewRelations.acrossMeetings')
  return <section className="local-relations" aria-label={title}>
    <h3>{title}</h3>
    {groups.map(({ relation, here, earlier }) => {
      const question = relation.current_status === 'proposal'
        ? (msg(en, 'ReviewRelations.wasThisProposalApprovedWhatScopeWas'))
        : kinds[relation.kind][3 + labelColumn(en)]
      const when = relation.prior_date ?? (msg(en, 'ReviewRelations.dateUnknown'))
      const current = [msg(en, 'ReviewRelations.thisMeeting'), status[relation.current_status][labelColumn(en)]].filter(Boolean).join(' · ')
      const previous = [msg(en, 'ReviewRelations.earlierRecord'), when, status[relation.prior_status][labelColumn(en)]].filter(Boolean).join(' · ')
      return <article key={relation.prior} className="local-relation">
        <h4>{kinds[relation.kind][labelColumn(en)]}</h4>
        <strong>{current}</strong>
        <span className="minutes-note">{sourceName(here, en)}</span>
        <blockquote>{here.text}</blockquote>
        <strong>{previous}</strong>
        {earlier.map(row => <div key={row.key}>
          <span className="minutes-note">{sourceName(row, en)}</span>
          <blockquote>{row.text}</blockquote>
        </div>)}
        <details><summary>{msg(en, 'ReviewRelations.whatToCheckNext')}</summary><p>{question}</p></details>
      </article>
    })}
  </section>
}
