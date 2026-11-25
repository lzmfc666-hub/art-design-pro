import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

test('the globally registered directive keeps highlight.js out of the entry chunk', async () => {
  const [artifact] = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      lib: { entry: fileURLToPath(new URL('../src/directives/business/highlight.ts', import.meta.url)), formats: ['es'] },
      minify: false,
      reportCompressedSize: false,
      write: false
    }
  })
  const chunks = artifact.output.filter(item => item.type === 'chunk')
  const entry = chunks.find(item => item.isEntry)
  const includesHighlighter = chunk => Object.keys(chunk.modules).some(path => /[/\\]highlight\.js[/\\]/.test(path))

  assert.ok(entry)
  assert.equal(includesHighlighter(entry), false)
  assert.ok(entry.dynamicImports.some(file => chunks.some(chunk =>
    chunk.fileName === file && includesHighlighter(chunk))))
})

test('common menu and order icons are registered without an Iconify network request', async () => {
  const { iconLoaded } = await import('@iconify/vue')
  await import('../src/utils/ui/iconify-loader.ts')
  for (const icon of ['ri:add-box-line', 'ri:qr-code-line', 'ri:fingerprint-line',
    'vaadin:ctrl-a', 'iconamoon:arrow-down-2-thin', 'system-uicons:inbox']) {
    assert.ok(iconLoaded(icon), `missing local icon ${icon}`)
  }
})
