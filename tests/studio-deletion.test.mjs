import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createStudioServer } from '../server/index.mjs'
import { createStudioService } from '../server/studio.mjs'

const password = 'isolated-delete-test-123'

function fixture(t) {
  const studio = createStudioService({ dbPath: ':memory:', seed: false, password })
  t.after(() => studio.close())
  const level = studio.mutate('admin', '/levels', { name: '测试等级', delaySeconds: 0, rewardFreezeDays: 0 })
  const staff = (role, username = role, fields = {}) => studio.mutate('admin', '/users', {
    username: `deletion-${username}`, name: username, role, status: 'active', password,
    maxActiveOrders: 1, levelId: level.id, ...fields
  })
  const customer = (name) => studio.mutate('admin', '/customers', { name })
  const platform = studio.mutate('admin', '/platforms', {
    name: '测试来源',
    rules: { requiresShop: false, requiresExternalOrderNo: false, requiresReceipt: false, allowPayOnArrival: true }
  })
  const template = studio.mutate('admin', '/templates', {
    name: '测试项目', game: '测试', amount: 10000, reward: 7000, active: true
  })
  const order = (customerId, fields = {}) => studio.mutate('admin', '/orders', {
    requestId: randomUUID(), customerId, templateId: template.id, platformId: platform.id,
    roomCode: 'room', dispatchMode: 'pool', payOnArrival: true, ...fields
  })
  const mutate = (actor, path, fields = {}) => studio.mutate(actor, path, {
    reason: '测试删除与归档', requestId: randomUUID(), ...fields
  })
  const orderAction = (row, action, fields = {}) => mutate('admin', `/orders/${row.id}/action`, {
    action, expectedRevision: row.revision, ...fields
  })
  return { studio, staff, customer, order, mutate, orderAction }
}

function status(fn, expected) {
  assert.throws(fn, (error) => error.status === expected)
}

test('账号删除遵守角色层级，撤销会话且重试不会重复写审计', (t) => {
  const f = fixture(t)
  const admin = f.staff('admin')
  const manager = f.staff('manager')
  const worker = f.staff('support', 'worker')
  const owner = f.staff('owner')
  const peer = f.staff('owner', 'owner-peer')
  const delegatedManager = f.staff('manager', 'delegated-manager', { permissionOverrides: { 'users.delete': true } })

  status(() => f.mutate(admin.id, `/users/${manager.id}/delete-internal`), 403)
  status(() => f.mutate(owner.id, `/users/${peer.id}/delete-internal`), 403)
  status(() => f.mutate(delegatedManager.id, `/users/${worker.id}/delete-internal`), 403)
  status(() => f.studio.mutate(admin.id, '/users', { ...manager, role: 'support' }), 403)
  status(() => f.studio.mutate(admin.id, '/users', { ...owner, username: 'changed-owner', password }), 403)
  status(() => f.mutate('admin', '/users/admin/delete-internal'), 403)
  const session = f.studio.login(worker.username, password)
  assert.equal(f.studio.session(session.token).id, worker.id)
  const intent = { reason: '离职测试', requestId: randomUUID() }
  const deleted = f.studio.mutate(admin.id, `/users/${worker.id}/delete-internal`, intent)
  assert.equal(deleted.status, 'disabled')
  assert.ok(deleted.deletedAt)
  const version = f.studio.staffChanges('admin').version
  assert.deepEqual(f.studio.mutate(admin.id, `/users/${worker.id}/delete-internal`, intent), deleted)
  assert.equal(f.studio.staffChanges('admin').version, version)
  assert.equal(f.studio.session(session.token), null)
  status(() => f.studio.login(worker.username, password), 401)
  assert.ok(f.mutate(owner.id, `/users/${manager.id}/delete-internal`).deletedAt)
})

test('有历史的客户可归档和恢复，全新客户才可删除，归档时不能创建新订单', (t) => {
  const f = fixture(t)
  const customer = f.customer('已有历史')
  const order = f.order(customer.id)
  const path = `/customers/${customer.id}/action`
  status(() => f.mutate('admin', path, { action: 'delete' }), 409)
  status(() => f.mutate('admin', path, { action: 'archive' }), 409)
  f.orderAction(order, 'cancel')
  assert.ok(f.mutate('admin', path, { action: 'archive' }).archivedAt)
  status(() => f.order(customer.id), 409)
  assert.equal(f.mutate('admin', path, { action: 'restore' }).archivedAt, null)
  assert.ok(f.order(customer.id).id)

  const unused = f.customer('无历史')
  assert.ok(f.mutate('admin', `/customers/${unused.id}/action`, { action: 'delete' }).deletedAt)
  status(() => f.order(unused.id), 409)
})

test('订单删除只允许未发生业务的误建单，归档按视图隔离且恢复不改变业务状态', (t) => {
  const f = fixture(t)
  const customer = f.customer('订单客户')
  const fresh = f.order(customer.id)
  status(() => f.orderAction(fresh, 'delete', { expectedRevision: fresh.revision + 1 }), 409)
  assert.ok(f.orderAction(fresh, 'delete').deletedAt)
  status(() => f.studio.orderDetail('admin', fresh.id), 404)
  status(() => f.orderAction(fresh, 'remark', { remark: '尝试写入' }), 409)

  const paid = f.order(customer.id, { payOnArrival: false, receivedAmount: 10000, paidAt: '2026-11-27' })
  status(() => f.orderAction(paid, 'delete'), 409)
  status(() => f.orderAction(paid, 'archive'), 409)
  const closed = f.orderAction(f.order(customer.id), 'cancel')
  const archived = f.orderAction(closed, 'archive')
  assert.ok(archived.archivedAt)
  assert.equal(f.studio.ordersPage('admin', {}).records.some((record) => record.id === closed.id), false)
  assert.equal(f.studio.ordersPage('admin', { archive: 'archived' }).records.some((record) => record.id === closed.id), true)
  const restored = f.orderAction(archived, 'restore')
  assert.equal(restored.archivedAt, null)
  assert.equal(restored.status, closed.status)
  assert.equal(restored.receivedAmount, closed.receivedAmount)
  assert.ok(f.studio.logs('admin').records.some((entry) =>
    entry.entityId === fresh.id && entry.after?.deletedAt))
})

test('打手若有待接指派或资金则不能删除，历史接单仍可查询', (t) => {
  const f = fixture(t)
  const player = f.staff('player')
  const customer = f.customer('打手历史客户')
  const path = `/users/${player.id}/delete-internal`
  const direct = f.order(customer.id, { dispatchMode: 'direct', assignedTo: player.id })
  status(() => f.mutate('admin', path), 409)
  const pooled = f.orderAction(direct, 'dispatch', { dispatchMode: 'pool' })
  status(() => f.orderAction(pooled, 'delete'), 409)
  f.orderAction(pooled, 'cancel')

  const paid = f.order(customer.id, {
    payOnArrival: false, receivedAmount: 10000, paidAt: '2026-11-27', reward: 0
  })
  const completed = f.orderAction(paid, 'correct-status', { status: 'completed', leaderId: player.id })
  const archived = f.orderAction(completed, 'archive')
  assert.equal(f.studio.playerOrderDetail(player.id, archived.id).status, 'completed')
  assert.ok(f.mutate('admin', path).deletedAt)
  assert.equal(f.studio.players('admin').records.some((row) => row.id === player.id), false)
  assert.equal(f.studio.playerHistoryDetail('admin', player.id, completed.id).status, 'completed')
  status(() => f.mutate('admin', '/player-deposit-transactions', {
    userId: player.id, kind: 'deposit', amount: 50
  }), 409)
})

test('客户零余额有资金历史也不能删，归档禁止充值且能登记原订单退款', (t) => {
  const f = fixture(t)
  const customer = f.customer('有资金历史')
  const actionPath = `/customers/${customer.id}/action`
  f.mutate('admin', '/customer-transactions', { customerId: customer.id, kind: 'recharge', amount: 100 })
  f.mutate('admin', '/customer-transactions', { customerId: customer.id, kind: 'return', amount: 100 })
  status(() => f.mutate('admin', actionPath, { action: 'delete' }), 409)

  const paid = f.order(customer.id, { payOnArrival: false, receivedAmount: 10000, paidAt: '2026-11-27' })
  const closed = f.orderAction(paid, 'cancel')
  const archived = f.orderAction(closed, 'archive')
  assert.ok(f.mutate('admin', actionPath, { action: 'archive' }).archivedAt)
  status(() => f.mutate('admin', '/customer-transactions', {
    customerId: customer.id, kind: 'recharge', amount: 100
  }), 409)
  assert.equal(f.studio.customerTransactions('admin', customer.id).total, 2)
  const refund = f.mutate('admin', '/refunds', { orderId: archived.id, amount: 30, expectedRevision: archived.revision })
  assert.equal(refund.orderId, archived.id)
  assert.equal(f.studio.orderDetail('admin', archived.id).refunds.some((row) => row.id === refund.id), true)
})

test('删除 HTTP 请求必须与当前登录操作者一致', async (t) => {
  const app = createStudioServer({ dbPath: ':memory:', seed: false, password })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => new Promise((resolve) => app.close(resolve)))
  const { token } = app.service.login('admin', password)
  const customer = app.service.mutate('admin', '/customers', { name: 'HTTP 客户' })
  const endpoint = `http://127.0.0.1:${app.address().port}/api/studio/customers/${customer.id}/action`
  const body = JSON.stringify({ action: 'delete', requestId: randomUUID(), reason: 'HTTP 校验' })
  const response = (actorId) => fetch(endpoint, {
    method: 'POST', headers: {
      Cookie: `studio_session=${token}`, 'Content-Type': 'application/json',
      ...(actorId ? { 'X-Studio-Actor': actorId } : {})
    }, body
  })
  assert.equal((await response()).status, 409)
  assert.equal((await response('another-actor')).status, 409)
  const accepted = await response('admin')
  assert.equal(accepted.status, 200)
  assert.ok((await accepted.json()).deletedAt)
})
