import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OperatorSessions } from '../server/operator-sessions.mjs'
import { Problem } from '../server/errors.mjs'

const ip = '192.168.0.12'
const other = '192.168.0.13'
const minute = 60_000
const rejects = (run, code = 'PAIR_INVALID') =>
  assert.throws(run, (e) => e instanceof Problem && e.code === code)

test('仅接受八位数字字符串，换码和兑换均使旧码作废', () => {
  const sessions = new OperatorSessions(() => 300)
  const first = sessions.issue()
  const current = sessions.issue()
  assert.deepEqual(Object.keys(current).sort(), ['code', 'expiresAt'])
  assert.ok(/^\d{8}$/.test(current.code) && current.code !== first.code)
  assert.equal(current.expiresAt, 300 + 2 * minute)
  for (const code of [first.code, Number(current.code), ' ' + current.code, [current.code]])
    rejects(() => sessions.redeem(ip, code))
  const issued = sessions.redeem(ip, current.code)
  assert.deepEqual(Object.keys(issued).sort(), ['expiresAt', 'id', 'token'])
  assert.ok(/^[\w-]{43}$/.test(issued.token) && Buffer.from(issued.token, 'base64url').length === 32)
  assert.equal(issued.expiresAt, 300 + 480 * minute)
  rejects(() => sessions.redeem(other, current.code))
  assert.equal(JSON.stringify(sessions), '{}')
})

test('授权码在两分钟边界失效，查询和列表按绝对到期时间清除会话', () => {
  let now = 0
  const sessions = new OperatorSessions(() => now)
  const old = sessions.issue()
  now += 2 * minute
  rejects(() => sessions.redeem(ip, old.code))
  const fresh = sessions.issue()
  now += 2 * minute - 1
  const { token, id, expiresAt } = sessions.redeem(ip, fresh.code)
  now += 480 * minute - 1
  assert.deepEqual(sessions.lookup(ip, token), { id, ip, expiresAt })
  now++
  assert.equal(sessions.lookup(ip, token), null)
  assert.deepEqual(sessions.list(), [])
  assert.equal(sessions.revoke(id), false)
})

test('同 IP 设备独立授权，可单独撤销，外部修改快照不会变更权限', () => {
  const sessions = new OperatorSessions()
  const a = sessions.redeem(ip, sessions.issue().code)
  const b = sessions.redeem(ip, sessions.issue().code)
  assert.ok(a.id !== b.id && a.token !== b.token)
  const expected = [a, b].map(({ id, expiresAt }) => ({ id, ip, expiresAt }))
  assert.deepEqual(sessions.list(), expected)
  sessions.list()[0].ip = other
  sessions.lookup(ip, a.token).expiresAt = 0
  assert.deepEqual(sessions.lookup(ip, a.token), expected[0])
  assert.equal(sessions.lookup(other, a.token), null)
  for (const invalid of [null, a.id, [a.token], a.token + ' ', undefined])
    assert.equal(sessions.lookup(ip, invalid), null)
  assert.equal(sessions.revoke(a.id), true)
  assert.equal(sessions.revoke(a.id), false)
  assert.equal(sessions.lookup(ip, a.token), null)
  assert.deepEqual(sessions.lookup(ip, b.token), expected[1])
  assert.deepEqual(sessions.list(), [expected[1]])
  assert.equal(new OperatorSessions().lookup(ip, b.token), null)
})

test('单 IP 一分钟内最多尝试五次，换码不能重置，滚动过期后可重试', () => {
  let now = 0
  const sessions = new OperatorSessions(() => now)
  for (let i = 0; i < 5; i++) {
    rejects(() => sessions.redeem(ip, 'wrong'))
    now += 10_000
  }
  const { code } = sessions.issue()
  now = minute - 1
  rejects(() => sessions.redeem(ip, code), 'PAIR_RATE')
  now++
  sessions.redeem(ip, code)
  const next = sessions.issue()
  rejects(() => sessions.redeem(ip, next.code), 'PAIR_RATE')
  sessions.redeem(other, next.code)
})

test('同一码累计十次错误后失效，重新签发恢复兑换', () => {
  const sessions = new OperatorSessions(() => 0)
  const { code } = sessions.issue()
  const wrong = code === '00000000' ? '00000001' : '00000000'
  for (let i = 0; i < 10; i++) rejects(() => sessions.redeem(i < 5 ? ip : other, wrong))
  rejects(() => sessions.redeem('192.168.0.14', code))
  const fresh = sessions.issue()
  for (let i = 0; i < 9; i++) rejects(() => sessions.redeem(i < 5 ? '192.168.0.15' : '192.168.0.16', ''))
  sessions.redeem('192.168.0.14', fresh.code)
})

test('最多十二个活跃授权，不挤占原有会话，到期自动腾出名额', () => {
  let now = 0
  const sessions = new OperatorSessions(() => now)
  for (let i = 0; i < 12; i++) {
    sessions.redeem(ip, sessions.issue().code)
    now += minute
  }
  const active = sessions.list()
  assert.equal(active.length, 12)
  rejects(() => sessions.redeem(ip, sessions.issue().code), 'SESSION_LIMIT')
  assert.deepEqual(sessions.list(), active)
  now = 480 * minute
  sessions.redeem(ip, sessions.issue().code)
  assert.deepEqual(sessions.list().slice(0, -1), active.slice(1))
})
