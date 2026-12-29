import { networkInterfaces } from 'node:os'
import { createServer } from 'node:http'
import { privateIP } from './observer.mjs'

// Only the explicitly selected adapter and private /24 are eligible.
export function lanAddress(config, adapters = networkInterfaces()) {
  if (!config || !config.network?.endsWith('.0/24')) return null
  const prefix = config.network.slice(0, -4)
  return (
    adapters[config.interface]?.find(
      (a) =>
        !a.internal &&
        a.family === 'IPv4' &&
        a.netmask === '255.255.255.0' &&
        privateIP(a.address) &&
        a.address.startsWith(prefix),
    )?.address || null
  )
}
export function sameLan(local, remote) {
  return (
    privateIP(local) &&
    privateIP(remote) &&
    local.split('.').slice(0, 3).join('.') === remote.split('.').slice(0, 3).join('.')
  )
}
export function serveLan(config, port, handler, upgrade) {
  let active, address
  const sockets = new Set()
  function close() {
    const old = active
    active = address = null
    if (old) {
      old.close()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    }
  }
  function refresh() {
    const next = lanAddress(config)
    if (next && next === address) return
    close()
    if (!next) return
    address = next
    const server = (active = createServer(handler))
    if (upgrade) server.on('upgrade', upgrade)
    server.on('connection', (s) => {
      sockets.add(s)
      s.on('close', () => sockets.delete(s))
    })
    server.on('error', (e) => {
      if (server !== active) return
      console.error('局域网监听失败', e.code)
      close()
    })
    server.listen(port, next, () => console.log('局域网只读 http://' + next + ':' + port + '/'))
  }
  refresh()
  const timer = setInterval(refresh, 5000)
  timer.unref()
  return {
    url: () => (active?.listening ? 'http://' + address + ':' + port + '/' : null),
    stop() {
      clearInterval(timer)
      close()
    },
  }
}
