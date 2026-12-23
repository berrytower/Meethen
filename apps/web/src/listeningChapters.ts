import { request } from './api'
import { captionTime } from './components/mediaTime'

function originalUrl(raw?: string | null) {
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined
  } catch { return undefined }
}

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

export interface ListeningChapter {
  start_ms: number
  title: string
  note: string
  revision: string
}

export interface ChapterDraft {
  start_ms: number
  title: string
  note: string
  expected_revision: string | null
}

const endpoint = (meeting: string) => '/meetings/' + encodeURIComponent(meeting) + '/listening-chapters'

export const chaptersApi = {
  list: (meeting: string, signal?: AbortSignal) =>
    request<ListeningChapter[]>(endpoint(meeting), { signal, cache: 'no-store' }),
  save: (meeting: string, { start_ms, ...body }: ChapterDraft) =>
    request<ListeningChapter>(endpoint(meeting) + '/' + start_ms, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  remove: (meeting: string, chapter: ListeningChapter) =>
    request<void>(endpoint(meeting) + '/' + chapter.start_ms + '?' + new URLSearchParams({ expected_revision: chapter.revision }), { method: 'DELETE' }),
}

export function chapterPath(meeting: string, ms: number, caseId?: string) {
  return '/meetings/' + encodeURIComponent(meeting) + '?' + new URLSearchParams({ tab: 'transcript', at: String(ms), ...(caseId && { case: caseId }) })
}

export function parseChapterTime(raw: string | null) {
  return raw !== null && /^\d{1,10}$/.test(raw) && Number(raw) <= 2147483647 ? Number(raw) : null
}

interface IndexSource {
  meeting: string
  title: string
  hasMedia: boolean
  attribution?: string | null
  sourceUrl?: string | null
}

export function indexAccessNote(hasMedia: boolean, origin: string, locale: 'zh' | 'cn' | 'en') {
  const c = chapterCopy[locale]
  if (!hasMedia) return c.missingHint
  const hostname = new URL(origin).hostname
  return /^(localhost|127\.[\d.]+|\[::1\])$/i.test(hostname) ? c.localHint : c.shareHint
}

export function chapterIndex(source: IndexSource, chapters: ListeningChapter[], origin: string, locale: 'zh' | 'cn' | 'en') {
  const entries = chapters.map((chapter, i) => [
    `${i + 1}. ${captionTime(chapter.start_ms)}  ${chapter.title}`,
    chapter.note, new URL(chapterPath(source.meeting, chapter.start_ms), origin).href,
  ].filter(Boolean).join('\n'))
  const header = [source.title + ' · ' + chapterCopy[locale].heading, source.attribution, originalUrl(source.sourceUrl)].filter(Boolean)
  return [header.join('\n'), ...entries, indexAccessNote(source.hasMedia, origin, locale)].join('\n\n')
}

export function chapterDocument(source: IndexSource, chapters: ListeningChapter[], origin: string, locale: 'zh' | 'cn' | 'en') {
  const c = chapterCopy[locale]
  const publication = originalUrl(source.sourceUrl)
  const entries = chapters.map(chapter => {
    const href = new URL(chapterPath(source.meeting, chapter.start_ms), origin).href
    return '<li><a href="' + escapeHtml(href) + '"><time datetime="PT' + chapter.start_ms / 1000 + 'S">' + captionTime(chapter.start_ms) + '</time> ' +
      escapeHtml(chapter.title) + '</a>' + (chapter.note ? '<p>' + escapeHtml(chapter.note) + '</p>' : '') + '</li>'
  })
  return '<!doctype html><html lang="' + (locale === 'en' ? 'en' : locale === 'cn' ? 'zh-Hans' : 'zh-Hant') + '"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"><title>' + escapeHtml(source.title + ' · ' + c.heading) + '</title>' +
    '<style>body{max-width:44rem;margin:3rem auto;padding:0 1.25rem;font:1rem/1.6 system-ui,sans-serif;color:#202824;overflow-wrap:anywhere}h1{line-height:1.2}ol{padding-left:1.75rem}li{padding:.7rem .3rem;border-bottom:1px solid #cbd4cf}a{font-weight:600;color:#176048}time{font-variant-numeric:tabular-nums;margin-right:.5rem}p{white-space:pre-wrap;margin:.35rem 0}small{color:#47544d}</style>' +
    '<main><h1>' + escapeHtml(source.title) + '</h1><h2>' + c.heading + '</h2>' +
    (source.attribution ? '<p>' + escapeHtml(source.attribution) + '</p>' : '') +
    (publication ? '<p><a href="' + escapeHtml(publication) + '">' + c.source + '</a></p>' : '') +
    '<ol>' + entries.join('') + '</ol><small>' + indexAccessNote(source.hasMedia, origin, locale) + '</small></main></html>'
}

export function downloadChapterIndex(source: IndexSource, chapters: ListeningChapter[], locale: 'zh' | 'cn' | 'en') {
  const html = chapterDocument(source, chapters, window.location.origin, locale)
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = (source.title.replace(/[<>:"/\\|?*]/g, '_').slice(0, 100).trim() || 'meeting') + '-' + chapterCopy[locale].heading + '.html'
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const chapterCopy = {
  zh: {
    heading: '聆聽目錄', mark: '標記此刻', empty: '聽到想再聽的地方，按「標記此刻」留下章節。',
    title: '章名', note: '說明（選填）', save: '儲存章節', cancel: '取消', copy: '複製目錄',
    edit: '編輯', remove: '移除章節', confirmRemove: '確定移除', retry: '重試', download: '下載目錄 HTML',
    copied: '已複製目錄與各章的錄音連結。', manual: '選取並複製下方目錄。', index: '含錄音連結的聆聽目錄',
    marked: (time: string) => '章節起點 ' + time, listen: (time: string) => '從 ' + time + ' 播放',
    saved: '已儲存章節。', removed: '已移除章節。', loading: '讀取章節中…',
    loadError: '章節讀取失敗。', saveError: '章節未儲存，請重試。', removeError: '章節未移除，請重試。',
    changed: '章節已變更。請核對上方最新目錄，你輸入的文字已保留。',
    lostAudio: '原錄音已無法播放，無法新增章節。你可以複製輸入欄的文字。',
    review: '使用最新版本編輯', unavailable: '原錄音已無法播放。', end: '請在錄音結束前選一個位置。',
    playError: '已定位，按播放即可收聽。', seekError: '無法定位到這個時間。',
    already: '此處已有章節，可以直接編輯。', source: '原始出處', emptyRemoved: '還沒有儲存章節。',
    localHint: '目錄可離線閱讀。播放連結需在執行這個 Meethen 的電腦開啟。',
    shareHint: '目錄可離線閱讀。收件人需能連到這個 Meethen 才能播放錄音。',
    missingHint: '目前無法播放原錄音。連結保留各章的位置與說明。',
  },
  cn: {
    heading: '聆听目录', mark: '标记此刻', empty: '听到想再听的地方，按「标记此刻」留下章节。',
    title: '章名', note: '说明（选填）', save: '保存章节', cancel: '取消', copy: '复制目录',
    edit: '编辑', remove: '移除章节', confirmRemove: '确定移除', retry: '重试', download: '下载目录 HTML',
    copied: '已复制目录与各章的录音链接。', manual: '选取并复制下方目录。', index: '含录音链接的聆听目录',
    marked: (time: string) => '章节起点 ' + time, listen: (time: string) => '从 ' + time + ' 播放',
    saved: '已保存章节。', removed: '已移除章节。', loading: '读取章节中…',
    loadError: '章节读取失败。', saveError: '章节未保存，请重试。', removeError: '章节未移除，请重试。',
    changed: '章节已变更。请核对上方最新目录，你输入的文字已保留。',
    lostAudio: '原录音已无法播放，无法添加章节。你可以复制输入栏的文字。',
    review: '使用最新版本编辑', unavailable: '原录音已无法播放。', end: '请在录音结束前选一个位置。',
    playError: '已定位，按播放即可收听。', seekError: '无法定位到这个时间。',
    already: '此处已有章节，可以直接编辑。', source: '原始出处', emptyRemoved: '还没有保存章节。',
    localHint: '目录可脱机阅读。播放链接需在执行这个 Meethen 的电脑打开。',
    shareHint: '目录可脱机阅读。收件人需能连到这个 Meethen 才能播放录音。',
    missingHint: '目前无法播放原录音。链接保留各章的位置与说明。',
  },
  en: {
    heading: 'Listening index', mark: 'Mark this moment', empty: 'Mark a moment in the recording to start a chapter.',
    title: 'Chapter title', note: 'Listening note (optional)', save: 'Save chapter', cancel: 'Cancel', copy: 'Copy index',
    edit: 'Edit', remove: 'Remove chapter', confirmRemove: 'Confirm removal', retry: 'Retry', download: 'Download HTML index',
    copied: 'Copied the index and its recording links.', manual: 'Select and copy the index below.', index: 'Listening index with recording links',
    marked: (time: string) => 'Chapter starts at ' + time, listen: (time: string) => 'Play from ' + time,
    saved: 'Chapter saved.', removed: 'Chapter removed.', loading: 'Loading chapters…',
    loadError: 'The chapters could not be loaded.', saveError: 'Could not save this chapter. Try again.', removeError: 'Could not remove this chapter. Try again.',
    changed: 'This chapter changed. Compare the latest index above with the text in your fields.',
    lostAudio: 'The recording is unavailable. You can copy your text from the fields.',
    review: 'Edit against latest version', unavailable: 'The original recording is unavailable.', end: 'Choose a point before the end of the recording.',
    playError: 'Ready at this position. Press play to listen.', seekError: 'This position could not be reached.',
    already: 'There is already a chapter here. You can edit it below.', source: 'Original source', emptyRemoved: 'No chapters were saved.',
    localHint: 'Read the index offline. Open recording links on the computer running this Meethen.',
    shareHint: 'Read the index offline. Recipients need access to this Meethen to play the recording.',
    missingHint: 'The recording is unavailable. The links preserve the chapter positions and notes.',
  },
}
