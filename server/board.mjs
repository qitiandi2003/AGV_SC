import ssh2 from 'ssh2'
import { createHash } from 'node:crypto'
import { validId } from './observer.mjs'

// Fixed read-only command. No shell arguments or commands come from the browser.
const read = (checkDriver) => `python3 -B -u -c '
import os, json, socket, time, re
def t280_driver():
    path=os.path.expanduser("~/project/industrial_agv/device/four_wheel_steering/T280/vehicle.cpp")
    try:
        with open(path, encoding="utf-8") as src:
            entry=re.search(r"Module\\s+describe\\s*\\(\\s*\\)\\s*\\{\\s*return\\s*\\{\\s*\\{\\s*\\x22([a-zA-Z0-9_-]+)\\x22",src.read(65536))
            return entry.group(1) if entry else None
    except (OSError, UnicodeError):
        return None
def value(path):
    try:
        return open(path, "rb").read(256).rstrip(b"\\0\\n").decode("ascii")
    except (OSError, UnicodeError):
        return None
while True:
    mem={k:int(v.strip().split()[0]) for k,v in (line.split(":",1) for line in open("/proc/meminfo")) if k in ("MemTotal","MemAvailable")}
    print(json.dumps(dict(
        t280=t280_driver() if ${checkDriver ? 'True' : 'False'} else None, serial=value("/proc/device-tree/serial-number"),
        hostname=socket.gethostname(), can=value("/sys/class/net/can0/operstate"),
        temp=value("/sys/class/thermal/thermal_zone0/temp"), uptime=int(float(open("/proc/uptime").read().split()[0])),
        available=mem.get("MemAvailable"), total=mem.get("MemTotal"))))
    time.sleep(3)
'`

// SSH can deliver several heartbeats together after a network interruption.
export function splitSamples(buffer) {
  const lines = buffer.split('\n')
  if (lines.some((line) => line.length > 4096)) return null
  const pending = lines.pop()
  return { lines, pending }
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
