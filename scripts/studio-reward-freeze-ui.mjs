import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createStudioServer } from '../server/index.mjs'
import { createPlayerClientServer } from './player-client-server.mjs'
import { testMutate } from '../tests/helpers/current-intent.mjs'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.STUDIO_QA_PLAYWRIGHT || 'playwright')
const password = 'isolated-freeze-ui-' + randomUUID()
const day = 24 * 60 * 60 * 1000
const settledAt = Date.now()
let now = settledAt
const api = createStudioServer({
  dbPath: ':memory:',
  password,
  seed: false,
  clock: () => now,
  staticRoot: resolve('dist'),
  maintenanceFromEnv: false
})
const { service } = api
const mutate = (path, body, actor = 'admin') => testMutate(service, actor, path, body)
let playerServer
let browser

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function authenticatedPage(origin, username, viewport) {
  const context = await browser.newContext({ viewport })
  const login = await context.request.post(origin + '/api/studio/login', {
    data: { username, password }
  })
  assert.equal(login.status(), 200)
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    return url.origin === origin || ['blob:', 'data:'].includes(url.protocol)
      ? route.continue()
      : route.abort('blockedbyclient')
  })
  return context.newPage()
}

try {
  const adminOrigin = await listen(api)
  playerServer = createPlayerClientServer({ apiTarget: adminOrigin, staticRoot: resolve('player-client/dist') })
  const playerOrigin = await listen(playerServer)
  const level = mutate('/levels', { name: '隔离验收内部', delaySeconds: 0, rewardFreezeDays: 1 })
  const player = mutate('/users', {
    username: 'freeze-ui-player',
    name: '冻结验收打手',
    role: 'player',
    status: 'active',
    maxActiveOrders: 1,
    levelId: level.id,
    permissionOverrides: {},
    password
  })
  const customer = mutate('/customers', { name: '冻结验收虚构客户', gameId: 'FREEZE' })
  const template = mutate('/templates', { name: '冻结验收隔离订单', game: '隔离', amount: 5000, reward: 3200, active: true })
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII='
  const photo = actor => service.upload(actor, { name: 'isolated.png', mime: 'image/png', data: png })
  const order = mutate('/orders', {
    customerId: customer.id,
    templateId: template.id,
    platformId: 'hall',
    roomCode: 'ISOLATED',
    amount: 5000,
    reward: 3200,
    receivedAmount: 5000,
    paidAt: new Date(now).toISOString(),
    receipt: photo('admin'),
    dispatchMode: 'pool'
  })
  mutate('/player/orders/' + order.id + '/claim', {}, player.id)
  mutate('/player/orders/' + order.id + '/submit', { screenshots: [photo(player.id)] }, player.id)

  browser = await chromium.launch({
    headless: true,
    ...(process.env.STUDIO_QA_BROWSER && { channel: process.env.STUDIO_QA_BROWSER })
  })
  const admin = await authenticatedPage(adminOrigin, 'admin', { width: 1440, height: 900 })
  const query = new URLSearchParams({ secondary: 'order-detail', secondaryRecord: order.id })
  await admin.goto(adminOrigin + '/#/orders/list?' + query)
  await admin.getByText('预计报酬冻结', { exact: true }).waitFor()
  await admin.getByText(/冻结验收打手.*32\.00.*预计冻结 1 天/).waitFor()
  await admin.getByRole('button', { name: '验收通过', exact: true }).click()
  await admin.getByRole('button', { name: '核对无误，通过验收' }).click()
  await admin.getByText('财务验收通过，订单已完成', { exact: true }).waitFor()
  assert.equal(service.playerWallet(player.id).frozen, 3200)
  console.log('PASS admin review displays the projected freeze and settles through the actual approval button')

  await admin.goto(adminOrigin + '/#/personnel/players')
  const playerRow = admin.getByRole('row').filter({ hasText: player.name })
  await playerRow.getByRole('button', { name: '账户与历史' }).click()
  await admin.getByText('冻结中', { exact: true }).waitFor()
  await admin.getByText(/最近预计解冻/).waitFor()
  assert.equal(service.playerWallet(player.id).available, 0)
  console.log('PASS admin player wallet displays frozen rewards and expected release')

  await admin.goto(adminOrigin + '/#/system/business')
  await admin.getByRole('tab', { name: '打手等级' }).click()
  const levelRow = admin.getByRole('row').filter({ hasText: level.name })
  await levelRow.getByRole('button', { name: '编辑规则' }).click()
  const days = admin.getByRole('spinbutton', { name: '报酬冻结天数' })
  assert.equal(await days.inputValue(), '1')
  await days.fill('3')
  await admin.getByRole('button', { name: '保存配置' }).click()
  await levelRow.getByText('3 天', { exact: true }).waitFor()
  assert.equal(service.playerWallet(player.id).nextUnfreezeAt, new Date(settledAt + day).toISOString())
  console.log('PASS editing grade rules leaves the settled reward release time intact')

  now = settledAt + day - 5000
  const mobile = await authenticatedPage(playerOrigin, player.username, { width: 390, height: 844 })
  await mobile.goto(playerOrigin + '/#/player/wallet')
  const wallet = mobile.locator('.p-wallet-preview')
  await wallet.getByText('可提现报酬', { exact: true }).waitFor()
  await wallet.getByText('冻结中', { exact: true }).waitFor()
  await wallet.getByText('¥ 32.00', { exact: true }).waitFor()
  assert.match(await wallet.locator('strong').innerText(), /0\.00/)
  assert.doesNotMatch(await wallet.getByText('最近预计解冻时间').locator('..').locator('b').innerText(), /—/)
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  now = settledAt + day
  await wallet.locator('strong').filter({ hasText: /^¥ 32\.00$/ }).waitFor({ timeout: 22000 })
  assert.match(await wallet.getByText('冻结中').locator('..').locator('b').innerText(), /0\.00/)
  console.log('PASS mobile wallet refreshes at server release time without reloading the page')
} finally {
  await browser?.close()
  for (const server of [playerServer, api]) {
    if (server?.listening) await new Promise((done, reject) => server.close(error => error ? reject(error) : done()))
  }
}
