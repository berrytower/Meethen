import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

const compress = promisify(gzip)

export default defineConfig({
  plugins: [react(), {
    name: 'compress-web-assets',
    apply: 'build',
    async writeBundle({ dir }, bundle) {
      if (!dir) return
      await Promise.all(Object.keys(bundle).filter(name => /\.(js|css)$/.test(name)).map(async name => {
        const file = join(dir, name)
        const content = await readFile(file)
        if (content.length >= 1024) await writeFile(file + '.gz', await compress(content))
      }))
    },
  }],
  build: {
    rollupOptions: { output: { experimentalMinChunkSize: 6000 } },
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8000',
      '/healthz': 'http://127.0.0.1:8000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: './src/test/setup.ts',
  },
})
