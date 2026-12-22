import { request } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { checkTestPort } from './qa-ports.mjs'

export const { port, stories, screenshots, suite } = JSON.parse(readFileSync(0, 'utf8'))
checkTestPort(port)
if (!Number.isInteger(port) || port < 8400 || port >= 8500) throw new Error('Expected a temporary 84xx server.')
export const baseURL = 'http://127.0.0.1:' + port
export const button = (scope, name) => scope.getByRole('button', { name, exact: true })
export const link = (scope, name) => scope.getByRole('link', { name, exact: true })

export async function verifyEmpty() {
  const api = await request.newContext({ baseURL, maxRedirects: 0 })
  try {
    for (const path of ['meetings?include_archived=true', 'cases', 'action-items']) {
      const response = await api.get('/api/v1/' + path)
      if (response.status() !== 200 || JSON.stringify(await response.json()) !== '[]') {
        throw new Error('Refusing to run on a non-empty or unknown database.')
      }
    }
  } finally { await api.dispose() }
}
