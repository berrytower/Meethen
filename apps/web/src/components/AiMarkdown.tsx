import { msg } from '../messages'
import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import './aiMarkdown.css'

type Options = {
  en: boolean
  preview?: boolean
  // Only meeting chat can copy directly. Other tools recheck their sources first.
  copyCode?: true | ((code: string) => Promise<boolean | void>)
  disabled?: boolean
}
const Display = createContext<Options>({ en: false })

function webUrl(value: string, key: string) {
  if (key !== 'href' || !/^https?:\/\//i.test(value)) return
  try {
    const url = new URL(value)
    if (!url.username && !url.password) return url.href
  } catch { /* Keep the link text for malformed destinations. */ }
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const { en, preview, copyCode, disabled } = useContext(Display)
  const block = useRef<HTMLPreElement>(null)
  const [state, setState] = useState<'copying' | 'copied' | 'failed'>()
  useEffect(() => {
    if (state !== 'copied') return
    const timer = window.setTimeout(() => setState(undefined), 3000)
    return () => window.clearTimeout(timer)
  }, [state])
  async function copy() {
    if (!block.current || !copyCode || state === 'copying') return
    // The Markdown renderer appends one line feed to each code block.
    const code = block.current.textContent.replace(/\n$/, '')
    setState('copying')
    try {
      if (copyCode === true) await navigator.clipboard.writeText(code)
      else if (!await copyCode(code)) { setState(undefined); return }
      setState('copied')
    } catch { setState('failed') }
  }
  return <div className="ai-code">
    {!preview && copyCode && <div className="ai-code-actions">
      {state === 'failed' && <span role="alert">{msg(en, 'AiMarkdown.selectTheCodeAndCopyItManually')}</span>}
      <button type="button" className="wb-text-button" disabled={disabled} aria-busy={state === 'copying'} onClick={copy}>
        {state === 'copied' ? <Check size={16} aria-hidden="true"/> : <Copy size={16} aria-hidden="true"/>}
        <span aria-live="polite">{state === 'copied' ? (msg(en, 'AiMarkdown.copied')) : (msg(en, 'AiMarkdown.copyCode'))}</span>
      </button>
    </div>}
    <pre ref={block} dir="ltr" tabIndex={0}>{children}</pre>
  </div>
}

const components: Components = {
  a: function WebLink({ href, children }) {
    const { preview } = useContext(Display)
    return href && !preview ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>
  },
  img: ({ alt }) => <>{alt}</>,
  pre: CodeBlock,
  table: ({ children }) => <div className="ai-table" tabIndex={0}><table>{children}</table></div>,
}

// Typing a follow-up or checking a copy must not reparse prior answers.
const Body = memo(function Body({ text }: { text: string }) {
  return <Markdown skipHtml remarkPlugins={[remarkGfm]} urlTransform={webUrl} components={components}>{text}</Markdown>
})

export function AiMarkdown({ children, answer, writing, ...options }: Options & {
  children: string; answer?: boolean; writing?: boolean
}) {
  return <div className="ai-markdown" dir="auto" data-answer={answer} tabIndex={answer ? -1 : undefined}
    aria-live={options.preview ? 'off' : undefined} data-writing={writing || undefined}>
    <Display.Provider value={options}><Body text={children}/></Display.Provider>
  </div>
}
