import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Jobs } from '../server/jobs.mjs'

const a = { name: '取货', x: 2, y: 3, yaw: 0 }
const b = { name: '送达', x: 4, y: 5, yaw: 1 }
function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(
    `CREATE TABLE orders(id INTEGER PRIMARY KEY,src TEXT,dst TEXT,model TEXT,target TEXT,rev INTEGER,cancelled INTEGER)`,
  )
  const jobs = new Jobs(db)
  const add = (model = '', target = '') =>
    db
      .prepare("INSERT INTO orders(src,dst,model,target,rev,cancelled) VALUES('取货','送达',?,?,1,0)")
      .run(model, target).lastInsertRowid
  const rev = (id) => db.prepare('SELECT rev FROM orders WHERE id=?').get(id).rev
  const cancel = (id, version) =>
    jobs.transaction(() => {
      jobs.cancel(id)
      assert.equal(
        db
          .prepare('UPDATE orders SET cancelled=1,rev=rev+1 WHERE id=? AND rev=? AND cancelled=0')
          .run(id, version).changes,
        1,
      )
    })
  return { jobs, db, add, rev, cancel }
}
test('工位按车机和地图隔离，重复写入不能覆盖已有坐标', (t) => {
  const { jobs: j, add } = setup(t)
  const id = add()
  j.save('car', 'map', a)
  j.save('car', 'map', a)
  assert.throws(() => j.save('car', 'map', { ...a, y: 6 }), { status: 409 })
  assert.throws(() => j.save('car', 'map', { ...b, x: Infinity }))
  assert.throws(() => j.save('car', 'map', { ...b, yaw: null }))
  assert.throws(() => j.save('car', 'map', { ...b, name: '  ' }))
  j.save('other', 'map', b)
  j.save('car', 'map2', b)
  assert.deepEqual(j.stations('car', 'map'), [a])
  assert.throws(() => j.begin('car', 'map', id, 1))
  assert.equal(j.active('car'), null)
  assert.equal(j.get(id), null)
  j.remove('car', 'map', a.name)
  assert.deepEqual(j.stations('car', 'map'), [])
})
test('目标预览不占车，执行时锁定同图双站与车机，每段仅消费一次终态', (t) => {
  const { jobs: j, add, rev, cancel } = setup(t)
  const id = add(),
    id2 = add()
  for (const point of [a, b]) {
    j.save('car', 'map', point)
    j.save('other', 'map', point)
    j.save('car', 'map2', point)
  }
  const pickup = { ...a, leg: 'pickup' }
  assert.deepEqual(j.target('car', 'map', id, 1), pickup)
  assert.equal(j.active('car'), null)
  assert.equal(rev(id), 1)
  assert.deepEqual(j.begin('car', 'map', id, 1), pickup)
  assert.equal(rev(id), 2)
  assert.equal(j.active('car'), id)
  assert.throws(() => j.begin('car', 'map', id, 1), { status: 409 })
  assert.throws(() => j.begin('car', 'map', id, 2), { status: 409 })
  assert.throws(() => j.begin('other', 'map', id, 2), { status: 409 })
  assert.throws(() => j.begin('car', 'map', id2, 1), { status: 409 })
  assert.throws(() => cancel(id, 2), { status: 409 })
  assert.throws(() => j.remove('car', 'map', b.name), { status: 409 })
  assert.equal(j.finish('other', true), false)
  assert.equal(j.finish('car', true), true)
  assert.equal(j.finish('car', true), false)
  assert.equal(rev(id), 3)
  assert.equal(j.get(id).state, 'pickup_done')
  assert.equal(j.active('car'), id)
  assert.throws(() => j.remove('car', 'map', a.name), { status: 409 })
  assert.throws(() => j.begin('other', 'map', id, 3), { status: 409 })
  assert.throws(() => j.begin('car', 'map2', id, 3), { status: 409 })
  assert.deepEqual(j.begin('car', 'map', id, 3), { ...b, leg: 'drop' })
  assert.equal(j.finish('car', true, { id, rev: 2 }), false)
  assert.equal(j.get(id).state, 'running')
  assert.equal(j.finish('car', true, { id, rev: 4 }), true)
  assert.equal(j.get(id).state, 'done')
  assert.equal(rev(id), 5)
  assert.equal(j.active('car'), null)
  assert.throws(() => cancel(id, 5), { status: 409 })
  assert.throws(() => j.begin('car', 'map', id, 5), { status: 409 })
  j.remove('car', 'map', a.name)
})
test('进程恢复与失败保留原车、地图、当前段，复核与撤销检查版本号', (t) => {
  const { jobs, db, add, rev, cancel } = setup(t)
  const id = add('wheeltec_4ws', 'car')
  for (const p of [a, b]) jobs.save('car', 'map', p)
  jobs.begin('car', 'map', id, 1)
  const j = new Jobs(db)
  assert.equal(rev(id), 3)
  assert.equal(j.active('car'), id)
  assert.equal(j.get(id).state, 'review')
  assert.equal(j.finish('car', true), false)
  assert.throws(() => cancel(id, 3), { status: 409 })
  assert.throws(() => j.review('other', id, 3), { status: 409 })
  assert.throws(() => j.review('car', id, 2), { status: 409 })
  assert.throws(() => j.begin('car', 'map', id, 3), { status: 409 })
  j.review('car', id, 3)
  assert.equal(j.get(id).state, 'ready')
  assert.equal(j.begin('car', 'map', id, 4).leg, 'pickup')
  j.finish('car', true)
  j.begin('car', 'map', id, 6)
  j.finish('car', false)
  assert.equal(j.get(id).state, 'review')
  assert.equal(j.get(id).leg, 'drop')
  j.review('car', id, 8)
  assert.deepEqual(j.target('car', 'map', id, 9), { ...b, leg: 'drop' })
  assert.throws(() => cancel(id, 8))
  assert.equal(j.active('car'), id)
  cancel(id, 9)
  assert.equal(rev(id), 10)
  assert.equal(j.get(id), null)
  assert.equal(j.active('car'), null)
  assert.throws(() => j.begin('car', 'map', id, 10), { status: 409 })
})
test('拒绝其他车型或已指定其他车机的工单', (t) => {
  const { jobs: j, add } = setup(t)
  for (const p of [a, b]) j.save('car', 'map', p)
  assert.throws(() => j.begin('car', 'map', add('agilex_tracer_2'), 1), { status: 409 })
  assert.throws(() => j.begin('car', 'map', add('wheeltec_4ws', 'other'), 1), { status: 409 })
  assert.equal(j.active('car'), null)
})
test('松灵与轮趣分别匹配自身车型，预览和两段执行都复核实际绑定', (t) => {
  const { jobs, add, rev } = setup(t)
  const tracer = 'agilex_tracer_2'
  const wheeltec = 'wheeltec_4ws'
  const pickup = { ...a, x: 15 }
  for (const p of [a, b]) jobs.save('wheel', 'map', p)
  for (const p of [pickup, b]) jobs.save('tracer', 'map', p)
  const id = add(tracer)
  const wheelId = add(wheeltec)
  assert.throws(() => jobs.target('wheel', 'map', id, 1, wheeltec), { status: 409 })
  assert.throws(() => jobs.begin('tracer', 'map', wheelId, 1, tracer), { status: 409 })
  assert.throws(() => jobs.target('tracer', 'map', add(tracer, 'other'), 1, tracer), { status: 409 })
  assert.deepEqual(jobs.target('tracer', 'map', id, 1, tracer), { ...pickup, leg: 'pickup' })
  assert.deepEqual(jobs.begin('tracer', 'map', id, 1, tracer), { ...pickup, leg: 'pickup' })
  assert.deepEqual(jobs.begin('wheel', 'map', wheelId, 1), { ...a, leg: 'pickup' })
  assert.equal(jobs.active('wheel'), wheelId)
  assert.equal(jobs.active('tracer'), id)
  assert.equal(jobs.finish('tracer', true, { id, rev: 2 }), true)
  assert.throws(() => jobs.begin('tracer', 'map', id, 3, wheeltec), { status: 409 })
  assert.equal(rev(id), 3)
  assert.equal(jobs.get(id).state, 'pickup_done')
  assert.deepEqual(jobs.begin('tracer', 'map', id, 3, tracer), { ...b, leg: 'drop' })
  assert.equal(jobs.finish('tracer', true, { id, rev: 4 }), true)
  assert.equal(jobs.active('tracer'), null)
  assert.equal(jobs.active('wheel'), wheelId)
})
test('不限车型也仅允许已适配车型接单，未知车型不能通过同名工单绕过校验', (t) => {
  const { jobs, add, rev } = setup(t)
  for (const p of [a, b]) jobs.save('car', 'map', p)
  const id = add()
  for (const model of ['other', '', null]) {
    assert.throws(() => jobs.target('car', 'map', id, 1, model), { status: 409 })
    assert.throws(() => jobs.begin('car', 'map', id, 1, model), { status: 409 })
  }
  assert.throws(() => jobs.begin('car', 'map', add('other'), 1, 'other'), { status: 409 })
  assert.equal(jobs.active('car'), null)
  assert.equal(rev(id), 1)
  assert.equal(jobs.begin('car', 'map', id, 1, 'agilex_tracer_2').leg, 'pickup')
})
