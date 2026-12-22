import { readFile } from 'node:fs/promises'

const template = JSON.parse(await readFile(new URL('./fixture.json', import.meta.url), 'utf8'))

export function createFixtureState() {
  const ready = structuredClone(template.meeting)
  const bare = { ...ready, summary: null, decisions: [], action_items: [], keywords: [], sections: [], open_questions: [] }
  return {
    meetings: [
      ready,
      { ...structuredClone(bare), id: 'qa-processing', title: '正在處理的會議 · QA', status: 'transcribing' },
      { ...structuredClone(bare), id: 'qa-failed', title: '處理失敗的會議 · QA', status: 'failed', error_code: 'QA_ASR_UNAVAILABLE', error_message: '測試用：語音服務暫時無法連線。' },
      { ...structuredClone(ready), id: 'qa-deleted', title: '已移除錄音的會議 · QA', media_deleted_at: '2026-10-28T03:00:00Z', decisions: [], action_items: [] },
    ],
    transcript: structuredClone(template.transcript),
    requests: [], uploads: [], unexpected: [], failures: new Map(), holds: new Map(),
  }
}

// A local silent PCM recording exercises real browser loading and seeking.
export function recording() {
  const sampleRate = 8000
  const byteLength = sampleRate * 90 * 2
  const wav = Buffer.alloc(44 + byteLength)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + byteLength, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(byteLength, 40)
  return wav
}
const audio = recording()

export async function interceptApi(context, getState) {
  await context.route('**/api/**', async route => {
    const state = getState()
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname.replace('/api/v1', '')
    const key = `${request.method()} ${path}`
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) })
    const body = request.method() === 'PATCH' ? request.postDataJSON() : null
    state.requests.push({ key, query: url.search, body })
    if (state.holds.has(key)) await state.holds.get(key)
    if (state.failures.has(key)) return json({ detail: state.failures.get(key) }, 503)
    if (key === 'GET /meetings') {
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || 50)
      return json(state.meetings.slice(offset, offset + limit))
    }
    if (key === 'POST /meetings') {
      const form = await new Response(request.postDataBuffer(), { headers: { 'Content-Type': request.headers()['content-type'] } }).formData()
      const values = Object.fromEntries([...form.entries()].map(([name, value]) => [name, typeof value === 'string' ? value : { name: value.name, size: value.size, type: value.type }]))
      state.uploads.push(values)
      const item = { ...structuredClone(state.meetings[1]), id: 'qa-uploaded', title: String(form.get('title') || '新會議'), status: 'queued' }
      state.meetings.unshift(item)
      return json(item, 202)
    }
    if (key === 'GET /action-items') {
      const offset = Number(url.searchParams.get('offset') || 0)
      const limit = Number(url.searchParams.get('limit') || 300)
      return json(state.meetings.flatMap(item => item.action_items).slice(offset, offset + limit))
    }
    if (/^GET \/action-items\/[^/]+\/history$/.test(key)) return json([])
    if (key === 'GET /cases') return json([])
    if (key === 'GET /decisions') return json(state.meetings.flatMap(item => item.decisions))
    if (key === 'GET /keywords') return json(state.meetings.flatMap(item => item.keywords))
    if (key === 'GET /system/chatgpt') return json({ status: 'disconnected' })
    if (key === 'GET /system/models') return json({
      asr: { model: 'qa-local-asr', base_url: 'http://localhost:8001', healthy: true },
      agent: { model: 'qa-local-agent', base_url: 'http://localhost:8002', healthy: false },
      diarization: state.diarization,
    })
    const entity = path.match(/^\/(decisions|action-items)\/([^/]+)$/)
    if (entity && request.method() === 'PATCH') {
      const field = entity[1] === 'decisions' ? 'decisions' : 'action_items'
      const item = state.meetings.flatMap(meeting => meeting[field]).find(item => item.id === entity[2])
      if (!item) return json({ detail: 'Not found' }, 404)
      Object.assign(item, body)
      return json(item)
    }
    const meeting = path.match(/^\/meetings\/([^/]+)(?:\/(.*))?$/)
    if (meeting) {
      const item = state.meetings.find(item => item.id === meeting[1])
      if (!item) return json({ detail: 'Meeting not found' }, 404)
      if (!meeting[2] && request.method() === 'GET') return json(item)
      if (meeting[2] === 'local-review' && request.method() === 'GET') return json({ cases: [], meetings: [] })
      if (!meeting[2] && request.method() === 'PATCH') { Object.assign(item, body); return json(item) }
      if (meeting[2] === 'transcript') {
        const offset = Number(url.searchParams.get('offset') || 0)
        const limit = Number(url.searchParams.get('limit') || 500)
        const ids = url.searchParams.getAll('ids')
        const rows = ids.length ? state.transcript.filter(row => ids.includes(row.id)) : state.transcript
        return json(rows.slice(offset, offset + limit))
      }
      if (meeting[2] === 'retry') { item.status = 'queued'; item.error_code = null; item.error_message = null; return json(item) }
      if (meeting[2] === 'media' && request.method() === 'DELETE') { item.media_deleted_at = new Date().toISOString(); return route.fulfill({ status: 204 }) }
      if (meeting[2] === 'media') {
        if (item.media_deleted_at) return json({ detail: 'Original media has been deleted' }, 404)
        return route.fulfill({ contentType: 'audio/wav', body: audio, headers: { 'Accept-Ranges': 'bytes' } })
      }
      if (meeting[2]?.startsWith('exports/')) return route.fulfill({ contentType: 'text/plain', body: 'QA 原始逐字稿匯出，不包含編輯後摘要。' })
    }
    state.unexpected.push(key)
    return json({ detail: `Unmocked API request: ${key}` }, 501)
  })
}
