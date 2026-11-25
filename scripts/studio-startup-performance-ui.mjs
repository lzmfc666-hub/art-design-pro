import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { createStudioServer } from '../server/index.mjs'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.STUDIO_QA_PLAYWRIGHT || 'playwright')
const password = `qa-startup-${randomUUID()}`
const staticRoot = resolve(process.env.STUDIO_QA_STATIC_ROOT || 'dist')
process.env.STUDIO_SECURE_COOKIE = 'false'

const api = createStudioServer({ dbPath: ':memory:', password, seed: true, staticRoot })
let browser

function recordRequests(page) {
  const requests = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (!url.pathname.startsWith('/api/studio/')) return
    requests.push({
      path: url.pathname,
      includeOrders: url.searchParams.get('includeOrders'),
      includeReports: url.searchParams.get('includeReports')
    })
  })
  return requests
}

const bootstrapPath = '/api/studio/bootstrap'
const consoleBootstrap = { path: bootstrapPath, includeOrders: 'true', includeReports: 'true' }
const orderBootstrap = { path: bootstrapPath, includeOrders: 'false', includeReports: 'false' }
const recordedBootstraps = requests => requests.filter(request => request.path === bootstrapPath)

async function login(page) {
  await page.locator('input[autocomplete="username"]').fill('admin')
  await page.locator('input[autocomplete="current-password"]').fill(password)
  const slider = await page.locator('.drag_verify').boundingBox()
  const handler = await page.locator('.dv_handler').boundingBox()
  assert.ok(slider && handler, 'login slider is rendered')
  const y = handler.y + handler.height / 2
  await page.mouse.move(handler.x + handler.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(slider.x + slider.width - 2, y, { steps: 12 })
  await page.mouse.up()
  await page.locator('form .el-button--primary').click()
}

async function waitForConsole(page, trigger) {
  const requests = recordRequests(page)
  const overviewResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/studio/overview' && response.status() === 200)
  await trigger()
  await page.waitForURL('**/#/dashboard/console')
  const response = await overviewResponse
  await response.finished()
  await page.locator('.overview-page').getByText('经营工作台').waitFor()
  return requests
}

try {
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const origin = `http://127.0.0.1:${api.address().port}`
  browser = await chromium.launch({
    headless: true,
    ...(process.env.STUDIO_QA_BROWSER && { channel: process.env.STUDIO_QA_BROWSER })
  })
  async function newPage() {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1080 } })
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      return url.origin === origin || ['blob:', 'data:'].includes(url.protocol)
        ? route.continue()
        : route.abort('blockedbyclient')
    })
    return context.newPage()
  }

  const page = await newPage()
  await page.goto(`${origin}/#/auth/login`)
  const loginRequests = await waitForConsole(page, () => login(page))
  assert.deepEqual(recordedBootstraps(loginRequests), [consoleBootstrap],
    'default login transfers one complete console bootstrap')

  const reloadRequests = await waitForConsole(page, () => page.reload())
  assert.deepEqual(recordedBootstraps(reloadRequests), [consoleBootstrap],
    'console document reload transfers one complete bootstrap')

  const rootRequests = await waitForConsole(page, () => page.goto(origin))
  assert.deepEqual(recordedBootstraps(rootRequests), [consoleBootstrap],
    'authenticated root entry transfers one complete console bootstrap')

  const manualRequests = await waitForConsole(page,
    () => page.getByRole('button', { name: '刷新概览' }).click())
  assert.deepEqual(recordedBootstraps(manualRequests), [consoleBootstrap],
    'manual refresh still transfers fresh console data')

  await page.evaluate(() => { location.hash = '/orders/list' })
  await page.waitForURL('**/#/orders/list')
  await page.getByRole('heading', { name: '订单管理', exact: true }).waitFor()
  const returnedRequests = await waitForConsole(page,
    () => page.evaluate(() => { location.hash = '/dashboard/console' }))
  assert.deepEqual(recordedBootstraps(returnedRequests), [consoleBootstrap],
    'later console navigation still refreshes after the initial snapshot was consumed')

  const deepLink = await newPage()
  await deepLink.goto(`${origin}/#/orders/list`)
  const orderRequests = recordRequests(deepLink)
  const orderResponse = deepLink.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/studio/orders' && response.status() === 200)
  await login(deepLink)
  await deepLink.waitForURL('**/#/orders/list')
  await (await orderResponse).finished()
  assert.deepEqual(recordedBootstraps(orderRequests), [orderBootstrap],
    'order deep link retains the paginated list and omits the full orders snapshot')

  const reportFailure = await newPage()
  await reportFailure.route('**/api/studio/bootstrap?*', route => {
    return new URL(route.request().url()).searchParams.get('includeReports') === 'true'
      ? route.fulfill({ status: 503, json: { message: '模拟报表暂不可用' } })
      : route.continue()
  })
  await reportFailure.goto(`${origin}/#/auth/login`)
  const recoveredRequests = recordRequests(reportFailure)
  await login(reportFailure)
  await reportFailure.waitForURL('**/#/dashboard/console', { timeout: 8_000 })
  await reportFailure.locator('.overview-page').getByText('经营工作台').waitFor()
  assert.ok(recordedBootstraps(recoveredRequests).some(request => request.includeReports === 'false'),
    'report outage still admits authenticated users using the regular no-report bootstrap')

  async function bootstrapSizes(includeReports) {
    const response = await page.request.get(`${origin}/api/studio/bootstrap?includeOrders=true&includeReports=${includeReports}`)
    assert.equal(response.status(), 200)
    const body = await response.body()
    return { raw: body.length, gzip: gzipSync(body).length }
  }
  const withoutReports = await bootstrapSizes(false)
  const withReports = await bootstrapSizes(true)
  console.log('Isolated seeded bootstrap bytes', { withoutReports, withReports })
  console.log('PASS default login, console reload, root entry, manual refresh, console return, order deep link and report outage')
} finally {
  await browser?.close()
  await new Promise(resolve => api.close(resolve))
}
