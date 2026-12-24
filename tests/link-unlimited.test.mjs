import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LinkNode } from '../lib/link.js'

test('LAN agent requests have no client or server timeout, including explicit AbortError propagation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tp-link-unlimited-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const link = new LinkNode({ manager: null, home: root, port: 0 })
  t.after(() => link.stop())
  await link.start()
  assert.equal(link.server.requestTimeout, 0)
  assert.equal(link.server.headersTimeout, 0)
  assert.equal(link.server.timeout, 0)
  const ping = await link.fetchJson(`http://127.0.0.1:${link.port}/link/v1/ping`, {}, { timeoutMs: 0 })
  assert.equal(ping.ok, true)
  assert.equal(ping.plugin, 'dsh-team-pulse')

  // A custom slow endpoint verifies that timeoutMs:0 actually takes the
  // socket path and honors Stop without turning it into a generic timeout.
  const slow = http.createServer((req, res) => setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true,"delayed":true}') }, 180))
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => slow.close(resolve)))
  const url = `http://127.0.0.1:${slow.address().port}/`
  assert.equal((await link.fetchJson(url, {}, { timeoutMs: 0 })).delayed, true)
  const ctrl = new AbortController()
  const pending = link.fetchJson(url, { signal: ctrl.signal }, { timeoutMs: 0 })
  setTimeout(() => ctrl.abort(), 25)
  await assert.rejects(pending, error => error.name === 'AbortError')
})
