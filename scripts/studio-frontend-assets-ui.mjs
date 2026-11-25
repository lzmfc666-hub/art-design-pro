import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { createStudioServer } from '../server/index.mjs'
import { testMutate } from '../tests/helpers/current-intent.mjs'

// Check the production bundle in a real browser against a fresh in-memory database.
const require = createRequire(import.meta.url)
const { chromium } = require(process.env.STUDIO_QA_PLAYWRIGHT || 'playwright')
const password = randomUUID()
const staticRoot = resolve(process.env.STUDIO_QA_STATIC_ROOT || 'dist')
const server = createStudioServer({
  dbPath: ':memory:',
  seed: false,
  password,
  staticRoot,
  maintenanceFromEnv: false,
  notificationIntervalMs: 86_400_000,
  uploadCleanup: { enabled: false },
  backups: { intervalMinutes: 0, failureWebhook: '' },
  notifications: { publicKey: '', privateKey: '', subject: '', allowedPushHosts: [] }
})
const detailScript = /\/assets\/order-detail-[\w-]+\.js$/
const orderTitle = '独立验收订单'

let browser
try {
  const { service } = server
  const mutate = (path, body) => testMutate(service, 'admin', path, body)
  const logo = service.uploadBinary('admin', {
    name: 'browser-fixture-logo.png',
    mime: 'image/png',
    data: await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: '#245980' }
    }).png().toBuffer()
  })
  const appearance = service.getAppearance('admin')
  mutate('/appearance', { config: { ...appearance, logo }, revision: appearance.revision })
  const platform = mutate('/platforms', {
    name: '独立验收来源',
    rules: {
      requiresShop: false, requiresExternalOrderNo: false, requiresReceipt: false, allowPayOnArrival: false
    }
  })
  const customer = mutate('/customers', { name: '独立验收客户', gameId: 'fixture' })
  const template = mutate('/templates', {
    name: orderTitle, game: '验收', amount: 10000, reward: 1000, active: true
  })
  const order = mutate('/orders', {
    templateId: template.id, customerId: customer.id, platformId: platform.id,
    roomCode: 'fixture', amount: 10000, reward: 1000, receivedAmount: 10000,
    paidAt: new Date().toISOString(), dispatchMode: 'pool'
  })
  const orderDetail = () => service.orderDetail('admin', order.id).order
  const orderPanel = page => page.locator('[data-page-key="order-detail"]:visible')
  const detailApi = `/api/studio/orders/${order.id}`
  await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready))
  const base = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ headless: true, ...(process.env.STUDIO_QA_BROWSER && { channel: process.env.STUDIO_QA_BROWSER }) })

  async function openPage(authenticated = false) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1440, height: 1000 } })
    await context.route('**/*', route => route.request().url().startsWith(`${base}/`)
      ? route.continue() : route.abort())
    if (authenticated) {
      assert.equal((await context.request.post(`${base}/api/studio/login`, {
        data: { username: 'admin', password }
      })).status(), 200)
    }
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    return { context, page }
  }

  const results = await Promise.allSettled([
    (async () => {
      const { context, page } = await openPage(true)
      try {
        const requests = []
        let externalIconRequests = 0
        page.on('request', request => {
          const url = new URL(request.url())
          requests.push(url.pathname)
          if (/^api\.(iconify\.design|simplesvg\.com|unisvg\.com)$/.test(url.hostname)) externalIconRequests++
        })
        await page.goto(`${base}/#/orders/list`)
        const entry = page.getByRole('button', { name: orderTitle, exact: true })
        await entry.waitFor()
        const assets = [...new Set(requests.filter(path => /^\/assets\/[\w.-]+$/.test(path)))]
        const assetBytes = assets.reduce((bytes, path) => bytes + statSync(resolve(staticRoot, `.${path}`)).size, 0)
        console.log(`COLD_ORDER_LIST assets=${assets.length} decodedBytes=${assetBytes} externalIconRequests=${externalIconRequests}`)
        assert.equal(requests.some(path => detailScript.test(path)), false, 'a cold order list requested the detail chunk')
        assert.equal(requests.includes(detailApi), false, 'a cold order list requested record detail')
        await entry.click()
        await orderPanel(page).getByText(orderDetail().orderNo, { exact: true }).first().waitFor()
        assert.ok(requests.some(path => detailScript.test(path)), 'opening a record did not load the detail chunk')
        assert.ok(requests.includes(detailApi), 'opening a record did not request detail')
        await page.goBack()
        await orderPanel(page).waitFor({ state: 'hidden' })
        await entry.waitFor()
        await page.goto(`${base}/#/orders/list?id=${order.id}`)
        await orderPanel(page).getByText(orderDetail().orderNo, { exact: true }).first().waitFor()
        console.log('PASS cold list, opening detail, browser back and direct link')
      } finally { await context.close() }
    })(),
    (async () => {
      const { context, page } = await openPage()
      try {
        const requests = []
        page.on('request', request => requests.push(new URL(request.url()).pathname))
        await page.goto(`${base}/#/orders/list?id=${order.id}`)
        await page.waitForURL(url => url.hash.startsWith('#/auth/login'))
        assert.equal(requests.includes(detailApi), false, 'guest order link requested protected detail')
        const favicon = page.locator('link[rel~="icon"]')
        await page.waitForFunction(id => document.querySelector('link[rel~="icon"]')?.href.includes(id), logo.id)
        const faviconPath = await favicon.getAttribute('href')
        const url = new URL(faviconPath, base)
        assert.equal(url.pathname, `/api/studio/public-assets/${logo.id}`)
        assert.equal(url.searchParams.get('variant'), 'thumb', 'the browser favicon requested the full-size public logo')
        assert.equal(await favicon.getAttribute('type'), 'image/webp')
        const image = await context.request.get(url.href)
        assert.equal(image.status(), 200)
        assert.equal(image.headers()['content-type'], 'image/webp')
        const pixels = await sharp(await image.body()).metadata()
        assert.ok(pixels.width <= 480 && pixels.height <= 360)
        console.log('PASS guest deep link redirects to login with the small public logo variant')
      } finally { await context.close() }
    })(),
    ...(process.argv.includes('--retry') ? [(async () => {
      const { context, page } = await openPage(true)
      try {
        await page.goto(`${base}/#/orders/list`)
        const entry = page.getByRole('button', { name: orderTitle, exact: true })
        await entry.waitFor()
        let blocked = true
        let failedRequests = 0
        await page.route(detailScript, route => {
          if (!blocked) return route.continue()
          failedRequests++
          return route.abort('failed')
        })
        await entry.click()
        await orderPanel(page).getByRole('alert').getByText('订单详情加载失败。').waitFor()
        assert.ok(failedRequests > 0)
        blocked = false
        await orderPanel(page).getByRole('button', { name: '重新加载页面', exact: true }).click()
        await orderPanel(page).getByText(orderDetail().orderNo, { exact: true }).first().waitFor()
        console.log('PASS failed detail download can be retried and restores the same record')
      } finally { await context.close() }
    })()] : [])
  ])
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
  if (failures.length) throw new AggregateError(failures, 'Frontend asset checks failed')
} finally {
  await browser?.close()
  if (server.listening) await new Promise(ready => server.close(ready))
  else server.service.close()
}
