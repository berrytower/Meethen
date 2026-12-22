import { Fragment } from 'react'
import { Link } from 'react-router-dom'

function bareUrl(raw: string) {
  let extraParens = 0
  let extraBrackets = 0
  for (const char of raw) {
    if (char === '(') extraParens--
    if (char === ')') extraParens++
    if (char === '[') extraBrackets--
    if (char === ']') extraBrackets++
  }
  let end = raw.length
  while (end > 0) {
    const last = raw[end - 1]
    if (last === ')' && extraParens > 0) extraParens--
    else if (last === ']' && extraBrackets > 0) extraBrackets--
    else if (!'.,;:!?'.includes(last)) break
    end--
  }
  return raw.slice(0, end)
}

export function WrittenPassageText({ text, className, workspaceLinks = false }: {
  text: string; className?: string; workspaceLinks?: boolean | { id: string; title: string; search: string }
}) {
  const parts = []
  // Markdown/autolink markup binds first. For ordinary pasted URLs keep sentence punctuation outside the link.
  const links = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|<(https?:\/\/[^\s>]+)>|(https?:\/\/[^\s<>"，。、；！？」』】]+)/gi
  let cursor = 0
  for (const match of text.matchAll(links)) {
    const href = match[2] || match[3] || bareUrl(match[4])
    let url: URL
    if (href.startsWith('/') && !workspaceLinks) continue
    try { url = new URL(href, window.location.origin) } catch { continue }
    const local = workspaceLinks && url.origin === window.location.origin && !url.pathname.startsWith('//')
    if (local && typeof workspaceLinks === 'object' && /^\/meetings\/[^/]+$/.test(url.pathname)) url.searchParams.set('case', workspaceLinks.id)
    const label = match[1] || href
    parts.push(<Fragment key={match.index}>{text.slice(cursor, match.index)}{local
      ? <Link to={url.pathname + url.search + url.hash} state={typeof workspaceLinks === 'object' ? { caseReturn: workspaceLinks } : undefined}>{label}</Link>
      : <a href={href} target="_blank" rel="noreferrer">{label}</a>}</Fragment>)
    cursor = match.index + (match[4] ? href.length : match[0].length)
  }
  return <p className={className}>{parts}{text.slice(cursor)}</p>
}
