import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createStudioService } from '../server/studio.mjs'
import { testMutate } from './helpers/current-intent.mjs'
import { withdrawalBody } from './player-test-helpers.mjs'

const PASSWORD = 'isolated-reward-freeze-password'
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII='
const START = Date.parse('2026-11-27T04:00:00.000Z')
const DAY = 86_400_000

function fixture(t) {
  let current = START
  const service = createStudioService({ dbPath: ':memory:', seed: false, password: PASSWORD, clock: () => current })
  t.after(() => service.close())
  const mutate = (path, body, actor = 'admin') => testMutate(service, actor, path, body)
  const level = (name, rewardFreezeDays) => mutate('/levels', { name, delaySeconds: 0, rewardFreezeDays })
  const staff = (role, name, levelId) =>
    mutate('/users', { username: name, name, role, levelId, status: 'active', password: PASSWORD, maxActiveOrders: 10, permissionOverrides: {} })
  const customer = mutate('/customers', { name: '冻结测试客户', platformId: 'hall', gameId: 'FREEZE' })
  const template = mutate('/templates', { name: '冻结测试项目', game: '测试', amount: 8800, reward: 7001, active: true })
  const photo = (actor) => service.upload(actor, { name: 'payment.png', mime: 'image/png', data: PNG })
  const receipt = photo('admin')
  const order = (fields = {}) => mutate('/orders', {
    templateId: template.id, customerId: customer.id, platformId: 'hall', roomCode: 'FREEZE',
    amount: 8800, reward: 7001, receivedAmount: 8800, paidAt: '2026-11-26T10:00:00+08:00', receipt, dispatchMode: 'pool', ...fields
  })
  const action = (record, body, actor = 'admin') => mutate(`/orders/${record.id}/action`, body, actor)
  const correct = (record, userId, status) =>
    action(record, { action: 'correct-status', status, leaderId: userId, reason: '验收冻结测试状态更正' })
  const submit = (record, leaderId, teammateId = null) => {
    mutate(`/player/orders/${record.id}/claim`, {}, leaderId)
    return mutate(`/player/orders/${record.id}/submit`, { screenshots: [photo(leaderId)], teammateId }, leaderId)
  }
  return { service, mutate, level, staff, photo, order, action, correct, submit, advance: (ms) => { current += ms } }
}

test('历史等级按精确名称设缺省值，新建等级使用 0，旧调用可修改其他字段', t => {
  const { service, mutate, level } = fixture(t)
  const internal = level('内部')
  const external = level('外部')
  const other = level('外部合作')
  assert.equal(internal.rewardFreezeDays, 0)
  const oldState = JSON.parse(service.db.prepare('SELECT json FROM studio_state WHERE id=1').get().json)
  for (const row of oldState.levels) delete row.rewardFreezeDays
  service.db.prepare('UPDATE studio_state SET json=? WHERE id=1').run(JSON.stringify(oldState))
  const rules = new Map(service.bootstrap('admin').levels.map(row => [row.id, row.rewardFreezeDays]))
  assert.deepEqual([rules.get(internal.id), rules.get(external.id), rules.get(other.id)], [1, 3, 0])
  assert.equal(mutate('/levels', { id: internal.id, name: '内部旧组', delaySeconds: 15 }).rewardFreezeDays, 1)
  assert.equal(mutate('/levels', { id: external.id, name: '外部', delaySeconds: 0, rewardFreezeDays: 2 }).rewardFreezeDays, 2)
  assert.throws(() => level('非法天数', 1.5), /冻结天数/)
  assert.throws(() => level('越界天数', 366), /冻结天数/)
})

test('首次验收按各打手等级冻结整笔份额，等级变更和验收幂等重试不调整解冻时间', t => {
  const f = fixture(t)
  const internal = f.level('内部', 1)
  const external = f.level('外部', 3)
  const leader = f.staff('player', 'freeze-leader', internal.id)
  const teammate = f.staff('player', 'freeze-team', external.id)
  const support = f.staff('support', 'freeze-support')
  const order = f.order()
  f.submit(order, leader.id, teammate.id)
  const initial = f.service.playerWallet(leader.id, { includeRecords: false })
  assert.deepEqual([initial.earned, initial.frozen, initial.nextUnfreezeAt, initial.serverTime], [0, 0, null, new Date(START).toISOString()])
  const preview = f.service.rewardFreezePreview('admin', order.id)
  assert.deepEqual(preview.rows, [
    { userId: leader.id, name: leader.name, amount: 3501, rewardFreezeDays: 1 },
    { userId: teammate.id, name: teammate.name, amount: 3500, rewardFreezeDays: 3 }
  ])
  assert.throws(() => f.service.rewardFreezePreview(support.id, order.id), { status: 403 })
  const pass = { action: 'review-pass', requestId: randomUUID() }
  f.action(order, pass)
  const snapshot = f.service.playerWallet(leader.id)
  assert.equal(snapshot.serverTime, preview.serverTime)
  assert.deepEqual([snapshot.earned, snapshot.frozen, snapshot.available, snapshot.nextUnfreezeAt], [3501, 3501, 0, '2026-11-28T04:00:00.000Z'])
  assert.equal(snapshot.ledger.find(row => row.kind === 'reward').frozenUntil, snapshot.nextUnfreezeAt)
  const team = f.service.playerWallet(teammate.id)
  assert.deepEqual([team.earned, team.frozen, team.available, team.nextUnfreezeAt], [3500, 3500, 0, '2026-11-30T04:00:00.000Z'])
  const firstVersion = f.service.playerChanges(leader.id).version
  f.advance(1000)
  f.mutate('/levels', { id: internal.id, name: '内部', delaySeconds: 0, rewardFreezeDays: 0 })
  f.action(order, pass)
  assert.equal(f.service.playerWallet(leader.id).nextUnfreezeAt, snapshot.nextUnfreezeAt)
  assert.equal(f.service.playerWallet(leader.id).earned, 3501)
  const request = withdrawalBody(f.service, leader.id, 3501)
  f.advance(DAY - 1001)
  assert.throws(() => f.mutate('/player/withdrawals', request, leader.id), { status: 409 })
  const beforeUnlock = f.service.playerChanges(leader.id).version
  assert.notEqual(beforeUnlock, firstVersion)
  f.advance(1)
  assert.notEqual(f.service.playerChanges(leader.id).version, beforeUnlock)
  const unlocked = f.service.playerWallet(leader.id)
  assert.deepEqual([unlocked.frozen, unlocked.nextUnfreezeAt, unlocked.serverTime], [0, null, snapshot.nextUnfreezeAt])
  assert.equal(f.service.playerWallet(teammate.id).frozen, 3500)
  assert.equal(f.mutate('/player/withdrawals', request, leader.id).status, 'pending')
  assert.equal(f.service.playerWallet(leader.id).occupied, 3501)
})

test('冻结期间状态冲正只解除被冲正订单的冻结并抵扣，恢复时重新使用同一个到期', t => {
  const f = fixture(t)
  const leader = f.staff('player', 'reverse-frozen', f.level('新增等级', 3).id)
  const order = f.order()
  const other = f.order()
  f.correct(order, leader.id, 'completed')
  f.correct(other, leader.id, 'completed')
  assert.equal(f.service.playerWallet(leader.id).frozen, 14002)
  f.advance(DAY)
  f.correct(order, leader.id, 'active')
  const after = f.service.playerWallet(leader.id)
  assert.deepEqual([after.earned, after.frozen, after.available], [7001, 7001, 0])
  assert.ok(after.ledger.some(row => row.kind === 'deduction' && row.amount === 7001 && row.manualAmount === 0))
  f.correct(order, leader.id, 'completed')
  const restored = f.service.playerWallet(leader.id)
  assert.deepEqual([restored.earned, restored.frozen, restored.available, restored.nextUnfreezeAt], [14002, 14002, 0, '2026-11-30T04:00:00.000Z'])
  const batchWallet = f.service.players('admin', { size: 20 }).records.find(row => row.id === leader.id).wallet
  assert.deepEqual([batchWallet.frozen, batchWallet.available, batchWallet.nextUnfreezeAt], [14002, 0, restored.nextUnfreezeAt])
})

test('金额更正减少可提现报酬时，不能用其他订单尚冻结的份额覆盖在途提现', t => {
  const f = fixture(t)
  const level = f.level('更正规则', 0)
  const leader = f.staff('player', 'adjust-frozen', level.id)
  const oldOrder = f.order()
  f.correct(oldOrder, leader.id, 'completed')
  f.mutate('/player/withdrawals', withdrawalBody(f.service, leader.id, 6000), leader.id)
  f.mutate('/levels', { id: level.id, name: level.name, delaySeconds: 0, rewardFreezeDays: 1 })
  const frozenOrder = f.order()
  f.correct(frozenOrder, leader.id, 'completed')
  assert.equal(f.service.playerWallet(leader.id).frozen, 7001)
  assert.throws(() => f.action(oldOrder, { action: 'adjust', amount: 8800, reward: 5000, reason: '核对旧报酬' }), { status: 409 })
  f.action(frozenOrder, { action: 'adjust', amount: 8800, reward: 5000, reason: '核对冻结报酬' })
  assert.deepEqual([f.service.playerWallet(leader.id).frozen, f.service.playerWallet(leader.id).available], [5000, 1001])
})

test('已验收后确认全额退款保留原报酬及冻结到期，人工补款立即可用', t => {
  const f = fixture(t)
  const leader = f.staff('player', 'refund-frozen', f.level('外部', 3).id)
  const record = f.order({ platformId: 'xianyu', shopId: 'jindun', externalOrderNo: randomUUID() })
  f.submit(record, leader.id)
  f.action(record, { action: 'review-pass' })
  const before = f.service.playerWallet(leader.id)
  assert.deepEqual([before.earned, before.frozen, before.available], [7001, 7001, 0])
  const refund = f.mutate('/refunds', {
    orderId: record.id, amount: 8800, reason: '客户实际退款', destination: 'cash', channel: 'wechat',
    actualRefundConfirmed: true
  })
  assert.equal(refund.status, 'paid')
  assert.deepEqual(f.service.playerWallet(leader.id), before)
  f.mutate('/player-adjustments', { userId: leader.id, kind: 'supplement', amount: 500, reason: '财务另外补款' })
  const deduction = f.mutate('/player-adjustments', {
    userId: leader.id, kind: 'deduction', amount: 501, reason: '应扣补款'
  })
  assert.deepEqual([deduction.appliedAmount, deduction.manualAmount, deduction.status], [500, 1, 'manual'])
  const wallet = f.service.playerWallet(leader.id)
  assert.deepEqual([wallet.earned, wallet.frozen, wallet.available, wallet.nextUnfreezeAt], [7001, 7001, 0, before.nextUnfreezeAt])
})

test('全额报酬冻结期间不能通过删除或改角色关闭打手账号', t => {
  const f = fixture(t)
  const leader = f.staff('player', 'protect-frozen', f.level('保护等级', 1).id)
  const order = f.order()
  f.correct(order, leader.id, 'completed')
  assert.equal(f.service.playerWallet(leader.id).available, 0)
  assert.throws(() => f.mutate(`/users/${leader.id}/delete-internal`, { reason: '不再接单', requestId: randomUUID() }),
    { status: 409, code: 'PLAYER_NOT_SETTLED' })
  assert.throws(() => f.mutate('/users', { ...leader, role: 'support' }), { status: 409 })
  assert.equal(f.service.playerWallet(leader.id).frozen, 7001)
})

test('曾冻结报酬解冻付出后冲正记人工差额，重新验收沿用原期限且保留其他订单冻结', t => {
  const f = fixture(t)
  const leader = f.staff('player', 'paid-and-frozen', f.level('付款等级', 1).id)
  const first = f.order()
  f.correct(first, leader.id, 'completed')
  const originalDeadline = f.service.playerWallet(leader.id).nextUnfreezeAt
  f.advance(DAY)
  const request = f.mutate('/player/withdrawals', withdrawalBody(f.service, leader.id, 7001), leader.id)
  f.mutate(`/withdrawals/${request.id}/action`, { action: 'approve' })
  f.mutate(`/withdrawals/${request.id}/action`, { action: 'pay', receipt: f.photo('admin') })
  const other = f.order()
  f.correct(other, leader.id, 'completed')
  f.correct(first, leader.id, 'review')
  const held = f.service.playerWallet(leader.id)
  assert.deepEqual([held.frozen, held.available, held.paid], [7001, 0, 7001])
  assert.ok(held.ledger.some(row => row.kind === 'deduction' && row.manualAmount === 7001 && row.status === 'manual'))
  const preview = f.service.rewardFreezePreview('admin', first.id)
  assert.equal(preview.rows[0].frozenUntil, originalDeadline)
  f.action(first, { action: 'review-pass' })
  const restored = f.service.playerWallet(leader.id)
  assert.deepEqual([restored.frozen, restored.available, restored.paid], [7001, 0, 7001])
  assert.equal(restored.nextUnfreezeAt, held.nextUnfreezeAt)
  assert.ok(restored.ledger.some(row => row.kind === 'deduction' && row.status === 'resolved'))
})

test('零报酬验收也记录两位打手的原等级和期限，调高报酬沿用各自期限', t => {
  const f = fixture(t)
  const internal = f.level('内部', 1)
  const exempt = f.level('立即发放', 0)
  const leader = f.staff('player', 'zero-reward-freeze', internal.id)
  const teammate = f.staff('player', 'zero-reward-exempt', exempt.id)
  const record = f.order({ reward: 0 })
  f.submit(record, leader.id, teammate.id)
  assert.deepEqual(f.service.rewardFreezePreview('admin', record.id).rows, [])
  f.action(record, { action: 'review-pass' })
  const accepted = f.service.playerWallet(leader.id)
  assert.deepEqual([accepted.earned, accepted.frozen, accepted.ledger.length], [0, 0, 0])
  const state = JSON.parse(f.service.db.prepare('SELECT json FROM studio_state WHERE id=1').get().json)
  assert.deepEqual(state.rewardCredits.filter(row => row.orderId === record.id)
    .map(row => [row.userId, row.amount, row.freezeLevelId, row.rewardFreezeDays, row.frozenUntil]), [
    [leader.id, 0, internal.id, 1, '2026-11-28T04:00:00.000Z'],
    [teammate.id, 0, exempt.id, 0, accepted.serverTime]
  ])
  f.advance(1000)
  f.mutate('/levels', { id: internal.id, name: internal.name, delaySeconds: 0, rewardFreezeDays: 0 })
  f.mutate('/levels', { id: exempt.id, name: exempt.name, delaySeconds: 0, rewardFreezeDays: 3 })
  f.action(record, { action: 'adjust', amount: 8800, reward: 7001, reason: '核对调高原订单报酬' })
  const leaderWallet = f.service.playerWallet(leader.id)
  const teammateWallet = f.service.playerWallet(teammate.id)
  assert.deepEqual([leaderWallet.earned, leaderWallet.frozen, leaderWallet.available, leaderWallet.nextUnfreezeAt],
    [3501, 3501, 0, '2026-11-28T04:00:00.000Z'])
  assert.deepEqual([teammateWallet.earned, teammateWallet.frozen, teammateWallet.available, teammateWallet.nextUnfreezeAt],
    [3500, 0, 3500, null])
  assert.equal(leaderWallet.ledger[0].frozenUntil, leaderWallet.nextUnfreezeAt)
  assert.equal(Object.hasOwn(teammateWallet.ledger[0], 'frozenUntil'), false)
  f.advance(-2000)
  assert.equal(f.service.playerWallet(teammate.id).available, 3500)
})
