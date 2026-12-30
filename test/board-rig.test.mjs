import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import ssh2 from 'ssh2'
import { Board } from '../server/board.mjs'

const uuid = '11111111-2222-3333-4444-555555555555'
function setup(t, model = 'wheeltec_4ws') {
  const stream = new EventEmitter()
  const samples = []
  let command
  t.mock.method(ssh2.Client.prototype, 'connect', function () {
    this.emit('ready')
  })
  t.mock.method(ssh2.Client.prototype, 'exec', (script, callback) => {
    command = script
    callback(null, stream)
  })
  t.mock.method(ssh2.Client.prototype, 'destroy', () => {})
  const board = new Board({ expectedModel: model, serial: 'hw1' }, () => samples.push(board.sample))
  t.after(() => board.stop())
  board.start('unused')
  const match = /^python3 -B -u -c '([^']+)'$/.exec(command)
  assert.ok(match, 'single fixed shell argument')
  const receive = (data) => stream.emit('data', Buffer.from(data + '\n'))
  return { receive, script: match[1], samples }
}

test('T280 标定诊断只保留级别及 UUID 对比，异常字段不影响主控采集', (t) => {
  const { receive, samples } = setup(t)
  const sample = { serial: 'hw1', can: 'up', t280: 'wheeltec_4ws' }
  const rig = { kind: 'confirmed', matches: { [uuid]: true } }
  for (const t280Rig of [
    undefined,
    { ...rig, extra: 'private' },
    { kind: 'unexpected' },
    { ...rig, matches: { [uuid]: 1 } },
    { ...rig, matches: { '../bad': true } },
  ]) {
    receive(JSON.stringify({ ...sample, t280Rig }))
  }
  assert.deepEqual(
    samples.map((s) => s.t280Rig),
    [null, rig, ...Array(3).fill({ kind: 'invalid', matches: {} })],
  )
  assert.ok(samples.every((s) => s.can === 'up' && s.t280Driver === 'wheeltec_4ws'))
})
test('松灵不会执行或采用 T280 诊断', (t) => {
  const { script, receive, samples } = setup(t, 'agilex_tracer_2')
  assert.doesNotMatch(script, /t280_front|mapping\.json|vehicle\.cpp/)
  receive(JSON.stringify({ serial: 'hw1', t280Rig: { kind: 'confirmed', matches: {} } }))
  assert.equal(samples[0].t280Rig, null)
})

// Run the exact Python heartbeat with a small in-memory POSIX file model, even
// on Windows. No local project data, SSH endpoint or real /proc files are used.
const python = process.env.AGV_TEST_PYTHON || (process.platform === 'win32' ? 'py' : 'python3')
const available = spawnSync(python, ['-I', '-S', '-B', '--version'], { windowsHide: true }).status === 0
const fakeLinux = String.raw`
import os, json, socket, time, re, io, sys, stat
from types import SimpleNamespace
from contextlib import nullcontext

root="/test/project/industrial_agv"
driver_folder=root+"/device/four_wheel_steering/T280"
local=root+"/config/local/t280_front.json"
default=driver_folder+"/urdf/mapping.json"
maps=root+"/data/maps"
good=dict(model_id="wheeltec_4ws",version=1,reference="base_footprint",frame="front_lidar_link",
          calibrated=False,calibration_source="static_floor", offset=[1,2,0])
confirmed=dict(good,calibrated=True,calibration_source="field")
ids=["11111111-2222-3333-4444-%012d"%i for i in range(27)]
files={driver_folder+"/vehicle.cpp":'Module describe() { return {{"wheeltec_4ws", "T280"}}; }'}
reads=[]
def info(path):
    if path in files:
        text=files[path]
        if text is False:
            raise PermissionError()
        mode = stat.S_IFLNK if text is None else stat.S_IFREG
        size = len(text.encode()) if text else 0
    elif path.startswith(maps+"/"):
        mode=stat.S_IFDIR
        size=0
    else:
        raise FileNotFoundError()
    return SimpleNamespace(st_mode=mode,st_ino=path,st_dev=1,st_ctime_ns=0,st_size=size,
                           st_mtime_ns=files.get(path,path))
class File(io.BytesIO):
    def __init__(self,path):
        reads.append(path)
        self.path = path
        super().__init__(files[path].encode())
    def fileno(self): return self.path
class Linux:
    O_RDONLY=0
    O_DIRECTORY=1
    O_NOFOLLOW=2
    O_NONBLOCK=4
    path=SimpleNamespace(expanduser=lambda p:"/test",samestat=os.path.samestat)
    def open(self,name,flags,dir_fd=None):
        assert flags & self.O_NOFOLLOW
        assert name=="/" or "/" not in name
        if dir_fd is None: return ""
        return dir_fd+"/"+name
    def stat(self,name,dir_fd=None,follow_symlinks=True):
        assert not follow_symlinks
        path=dir_fd+"/"+name
        if path not in files: raise FileNotFoundError()
        return info(path)
    def close(self,fd): pass
    def fdopen(self,fd,mode):
        assert mode=="rb"
        return File(fd)
    def fstat(self,fd): return info(fd)
    def scandir(self,path):
        assert path==maps
        return nullcontext([SimpleNamespace(name=i,stat=lambda follow_symlinks,i=i:info(maps+"/"+i))
                            for i in ids+["not-a-uuid"]])
def open(path, mode="r"):
    if path=="/proc/meminfo": return io.StringIO("MemTotal: 4096 kB\nMemAvailable: 3072 kB\n")
    if path=="/proc/uptime": return io.StringIO("357 347")
    return io.BytesIO({"/proc/device-tree/serial-number":b"hw1","/sys/class/net/can0/operstate":b"up",
        "/sys/class/thermal/thermal_zone0/temp":b"35000"}[path])

def scenarios():
    yield
    files[default]=json.dumps(confirmed)
    yield
    files[local]=json.dumps(dict(good,calibration_source="unknown"))
    yield
    for value in ["{", False, None, " "*65537, json.dumps(dict(good,calibrated=True)),
                  json.dumps(dict(good,calibrated=1)),json.dumps(dict(good,frame="other")),
                  json.dumps(dict(good,model_id="unknown")),json.dumps(dict(good,version=True)),
                  json.dumps(dict(good,reference="unknown"))]:
        files[local]=value
        yield
    files[local]=json.dumps(dict(good,version=1.0,offset=[1,2,0.0]), indent=2)
    for i in ids:
        files[maps+"/"+i+"/mapping.json"]=json.dumps(good,sort_keys=True)
    files[maps+"/"+ids[-1]+"/mapping.json"]=json.dumps(dict(good,offset=[1,2,4]))
    yield
    local_reads=reads.count(local)
    files[maps+"/"+ids[-2]+"/mapping.json"]=None
    files[maps+"/"+ids[-3]+"/mapping.json"]="{"
    yield
    assert all(i not in path for path in reads for i in ids[:3]+["not-a-uuid"])
    assert reads.count(driver_folder+"/vehicle.cpp")==1
    assert reads.count(local)==local_reads
cases=scenarios()
next(cases)
def advance(_):
    try: next(cases)
    except StopIteration: sys.exit(0)
os=Linux()
time.sleep=advance
socket.gethostname=lambda:"offline"
`
test(
  '固定只读心跳核对 T280 配置、整份地图快照、降级顺序与读取上限',
  { skip: available ? false : '设置 AGV_TEST_PYTHON 为本机 Python 3 路径可运行此项' },
  (t) => {
    const { receive, script, samples } = setup(t)
    const source = script.replace('import os, json, socket, time, re', () => fakeLinux)
    const r = spawnSync(python, ['-I', '-S', '-B', '-'], {
      input: source,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    assert.equal(r.status, 0, r.stderr)
    for (const row of r.stdout.trim().split(/\r?\n/)) {
      assert.ok(Buffer.byteLength(row) < 4096)
      assert.doesNotMatch(row, /offset|calibration_source|front_lidar_link/)
      receive(row)
    }
    assert.equal(samples.length, 15)
    assert.ok(
      samples.every(
        (s) =>
          s.can === 'up' &&
          s.uptime === 357 &&
          s.memory === 25 &&
          s.temperature === 35 &&
          s.t280Driver === 'wheeltec_4ws',
      ),
    )
    assert.deepEqual(
      samples.slice(0, -2).map((s) => s.t280Rig?.kind ?? null),
      [null, 'confirmed', 'unconfirmed', ...Array(10).fill('invalid')],
    )
    const { kind, matches } = samples.at(-2).t280Rig
    assert.equal(kind, 'static_floor')
    assert.equal(Object.keys(matches).length, 24)
    assert.equal(Object.values(matches).filter(Boolean).length, 23)
    assert.equal(matches['11111111-2222-3333-4444-000000000026'], false)
    assert.equal(Object.keys(samples.at(-1).t280Rig.matches).length, 22)
  },
)
