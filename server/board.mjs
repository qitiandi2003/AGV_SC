import ssh2 from 'ssh2'
import { createHash } from 'node:crypto'
import { validId } from './observer.mjs'

// Only a registered T280 runs this fixed Linux probe. All names below are
// constants or UUIDs read from the local maps directory, never browser input.
const t280Probe = String.raw`
import stat
from contextlib import contextmanager, ExitStack
from itertools import islice
map_uuid = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
device = ("device","four_wheel_steering","T280")
invalid = dict(kind="invalid", matches={})
cache = {}

@contextmanager
def directory(parent, *parts):
    with ExitStack() as stack:
        for name in parts:
            parent = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, parent)
        yield parent

def read_small(parent, name):
    info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 65536:
        raise ValueError()
    key = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    if key not in cache:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as src:
            opened = os.fstat(src.fileno())
            if not os.path.samestat(info, opened) or opened.st_size != info.st_size:
                raise ValueError()
            data = src.read(65537)
        if len(data) != info.st_size:
            raise ValueError()
        if len(cache) >= 64:
            cache.clear()
        cache[key] = data.decode("utf-8")
    return cache[key]

def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError()
    return obj

def number(text):
    # 0 and 0.0 represent the same JSON number, distinct from false.
    value = float(text)
    return int(value) if value.is_integer() else value

def config(parent, name):
    obj = json.loads(read_small(parent, name), object_pairs_hook=unique, parse_float=number)
    if not isinstance(obj, dict):
        raise ValueError()
    # Compare every key, including nested calibration values, ignoring key order.
    return obj, json.dumps(obj, sort_keys=True, allow_nan=False)

def compare_maps(root, expected):
    matches = {}
    with directory(root, "data", "maps") as maps:
        candidates = []
        with os.scandir(maps) as entries:
            for entry in islice(entries, 512):
                if not map_uuid.fullmatch(entry.name):
                    continue
                try:
                    item = entry.stat(follow_symlinks=False)
                    if stat.S_ISDIR(item.st_mode):
                        candidates.append((item.st_mtime_ns,entry.name))
                except OSError:
                    continue
        for _,name in sorted(candidates, reverse=True)[:24]:
            try:
                with directory(maps, name) as folder:
                    matches[name] = config(folder,"mapping.json")[1] == expected
            except (ValueError, OSError, RecursionError):
                continue
    return matches

def rig(root):
    try:
        try:
            with directory(root, "config", "local") as folder:
                obj, expected = config(folder, "t280_front.json")
        except FileNotFoundError:
            with directory(root, *device, "urdf") as folder:
                obj, expected = config(folder, "mapping.json")
    except FileNotFoundError:
        return None
    flag = obj.get("calibrated")
    floor = obj.get("calibration_source") == "static_floor"
    if (type(obj.get("version")) is not int or obj["version"] != 1 or
        obj.get("model_id") != "wheeltec_4ws" or obj.get("reference") != "base_footprint" or
        obj.get("frame") != "front_lidar_link" or type(flag) is not bool or (floor and flag)):
        return invalid
    kind = "static_floor" if floor else ("confirmed" if flag else "unconfirmed")
    try:
        matches = compare_maps(root, expected)
    except OSError:
        matches = {}
    return dict(kind=kind, matches=matches)

def t280():
    driver = None
    try:
        home = os.path.expanduser("~")
        if not home.startswith("/") or ".." in home.split("/"):
            return None, invalid
        with directory(None, "/", *home.strip("/").split("/"), "project", "industrial_agv") as root:
            try:
                with directory(root, *device) as folder:
                    entry = re.search(r"Module\s+describe\s*\(\s*\)\s*\{\s*return\s*\{\s*\{\s*\x22([a-zA-Z0-9_-]{1,96})\x22", read_small(folder,"vehicle.cpp"))
                    driver = entry.group(1) if entry else None
            except (OSError, ValueError):
                pass
            return driver, rig(root)
    except FileNotFoundError:
        return driver, None
    except Exception:
        # A diagnostic failure must never terminate the telemetry stream.
        return driver, invalid
`

// Fixed read-only command. No shell arguments or commands come from the browser.
const read = (checkDriver) => `python3 -B -u -c '
import os, json, socket, time, re
${checkDriver ? t280Probe : ''}
def value(path):
    try:
        with open(path, "rb") as source:
            raw = source.read(256).rstrip(b"\\0\\n")
        return raw.decode("ascii") if len(raw) <= 96 else None
    except (OSError, UnicodeError):
        return None
while True:
    driver, rig_info = ${checkDriver ? 't280()' : '(None, None)'}
    mem={k:int(v.strip().split()[0]) for k,v in (line.split(":",1) for line in open("/proc/meminfo")) if k in ("MemTotal","MemAvailable")}
    print(json.dumps(dict(
        t280=driver, t280Rig=rig_info, serial=value("/proc/device-tree/serial-number"),
        hostname=socket.gethostname(), can=value("/sys/class/net/can0/operstate"),
        temp=value("/sys/class/thermal/thermal_zone0/temp"), uptime=int(float(open("/proc/uptime").read().split()[0])),
        available=mem.get("MemAvailable"), total=mem.get("MemTotal")), separators=(",",":")))
    time.sleep(3)
'`

// SSH can deliver several heartbeats together after a network interruption.
export function splitSamples(buffer) {
  const lines = buffer.split('\n')
  if (lines.some((line) => line.length > 4096)) return null
  const pending = lines.pop()
  return { lines, pending }
}

const mapId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
function diagnostic(raw) {
  if (raw == null) return null
  const { kind, matches } = raw
  if (
    !['static_floor', 'confirmed', 'unconfirmed'].includes(kind) ||
    !matches ||
    typeof matches !== 'object' ||
    Array.isArray(matches) ||
    Object.keys(matches).length > 24 ||
    !Object.entries(matches).every(([id, same]) => mapId.test(id) && typeof same === 'boolean')
  )
    return { kind: 'invalid', matches: {} }
  return { kind, matches }
}

export class Board {
  constructor(config, changed) {
    this.config = config
    this.changed = changed
    this.reason = '等待主控连接'
    this.sample = null
  }
  start(password) {
    this.stop()
    this.password = password
    this.connect()
  }
  stop() {
    this.password = null
    clearTimeout(this.retry)
    clearTimeout(this.timer)
    const old = this.client
    this.client = null
    old?.destroy()
    this.sample = null
  }
  connect() {
    const client = (this.client = new ssh2.Client())
    this.reason = '正在读取主控信息'
    const fail = (msg, retry = true) => {
      if (this.client !== client) return
      const saved = this.password
      this.stop()
      this.reason = msg
      if (retry) {
        this.password = saved
        this.retry = setTimeout(() => this.connect(), 10000)
      }
      this.changed()
    }
    const arm = () => {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => fail('主控心跳超时'), 10000)
    }
    client.on('error', (e) =>
      e.level === 'client-authentication' ? fail('SSH 凭据未通过', false) : fail('SSH 连接失败，等待重连'),
    )
    client.on('close', () => fail('主控连接断开'))
    client.on('ready', () => {
      if (client !== this.client) return
      const command = read(this.config.expectedModel === 'wheeltec_4ws')
      client.exec(command, (err, stream) => {
        if (err) return fail('无法读取主控状态', false)
        let buffer = ''
        stream.on('error', () => fail('主控状态通道异常'))
        stream.on('close', () => fail('主控状态流已结束'))
        stream.on('data', (chunk) => {
          if (this.client !== client) return
          const batch = splitSamples(buffer + chunk.toString())
          if (!batch) return fail('主控状态超长', false)
          buffer = batch.pending
          for (const line of batch.lines) {
            try {
              const r = JSON.parse(line)
              if (!validId(r.serial)) return fail('未提供主控序列号', false)
              if (this.config.serial && r.serial !== this.config.serial)
                return fail('硬件序列号变化，已停止自动接入', false)
              this.sample = {
                serial: r.serial,
                t280Driver: validId(r.t280) ? r.t280 : null,
                t280Rig: this.config.expectedModel === 'wheeltec_4ws' ? diagnostic(r.t280Rig) : null,
                name: r.hostname,
                can: r.can,
                temperature: r.temp && Number.isFinite(+r.temp) ? +r.temp / 1000 : null,
                uptime: r.uptime,
                memory: r.total && r.available != null ? Math.round((1 - r.available / r.total) * 100) : null,
                at: Date.now(),
              }
              this.reason = ''
              arm()
              this.changed()
            } catch {
              return fail('主控状态无效', false)
            }
          }
        })
      })
    })
    const { host, sshUser, hostFingerprint } = this.config
    arm()
    client.connect({
      host,
      port: 22,
      username: sshUser,
      password: this.password,
      readyTimeout: 6000,
      algorithms: { serverHostKey: ['ssh-ed25519'] },
      hostVerifier: (buf) =>
        createHash('sha256').update(buf).digest('base64').replace(/=+$/, '') === hostFingerprint,
    })
  }
}
