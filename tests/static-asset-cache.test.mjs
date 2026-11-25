import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { createStudioServer } from '../server/index.mjs'
import { createPlayerClientServer } from '../scripts/player-client-server.mjs'
import { createMerchantClientServer } from '../scripts/merchant-client-server.mjs'

test('only fingerprinted browser JS and CSS get immutable caching on all three entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-static-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'assets'))
  for (const path of ['index.html', 'player-sw.js', 'assets/runtime.js',
    'assets/index-A1B2C3D4.js', 'assets/index-RS_56-GU.css']) {
    await writeFile(join(root, path), '<head></head>sample')
  }

  const entryFactories = [
    ['admin', () => createStudioServer({ staticRoot: root, dbPath: ':memory:', seed: false, password: 'asset-cache-isolated-test' })],
    ['player', () => createPlayerClientServer({ staticRoot: root })],
    ['merchant', () => createMerchantClientServer({ staticRoot: root })]
  ]
  for (const [name, make] of entryFactories) {
    await t.test(name, async t => {
      const server = make()
      t.after(() => new Promise(resolve => {
        server.close(resolve)
        server.closeIdleConnections()
      }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const origin = `http://127.0.0.1:${server.address().port}`
      async function cache(path, method = 'GET') {
        const response = await fetch(origin + path, { method })
        assert.equal(response.status, 200, path)
        await response.text()
        return response.headers.get('cache-control')
      }
      assert.equal(await cache('/assets/index-A1B2C3D4.js'), 'public, max-age=31536000, immutable')
      assert.equal(await cache('/assets/index-RS_56-GU.css', 'HEAD'), 'public, max-age=31536000, immutable')
      assert.match(await cache('/'), /no-(cache|store)/)
      assert.equal(await cache('/assets/runtime.js'), 'public, max-age=3600')
      assert.match(await cache(name === 'merchant' ? '/merchant-entry.js' : '/player-sw.js'), /no-(cache|store)/)
      if (name === 'admin') assert.equal(await cache('/api/studio/health/live'), 'no-store')
    })
  }
})
