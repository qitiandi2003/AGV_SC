import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { check, Problem } from './errors.mjs'

const codeLifetime = 120_000
const sessionLifetime = 8 * 60 * 60 * 1000
const digest = (token) => createHash('sha256').update(token).digest('hex')

// The HTTP layer supplies the socket address and restricts issuance to loopback.
export class OperatorSessions {
  #now
  #pending = null
  #attempts = new Map()
  #sessions = new Map()

  constructor(now = Date.now) {
    this.#now = now
  }

  issue() {
    let code
    do {
      code = String(randomInt(100_000_000)).padStart(8, '0')
    } while (code === this.#pending?.code)
    const expiresAt = this.#now() + codeLifetime
    this.#pending = { code, expiresAt, errors: 0 }
    return { code, expiresAt }
  }

  #attempt(ip, now) {
    check(typeof ip === 'string' && ip.length <= 64 && isIP(ip), '设备地址无效', 403, 'PAIR_ADDRESS')
    // One /24 is served. Keep a bounded sliding window across code rotations.
    for (const [address, times] of this.#attempts) {
      while (times.length && times[0] <= now - 60_000) times.shift()
      if (!times.length) this.#attempts.delete(address)
    }
    const times = this.#attempts.get(ip) || []
    check(
      times.length < 5 && (times.length || this.#attempts.size < 256),
      '尝试过于频繁，请稍后再试',
      429,
      'PAIR_RATE',
    )
    times.push(now)
    this.#attempts.set(ip, times)
  }

  #prune(now) {
    if (this.#pending && this.#pending.expiresAt <= now) this.#pending = null
    for (const [key, session] of this.#sessions) {
      if (session.expiresAt <= now) this.#sessions.delete(key)
    }
  }

  redeem(ip, code) {
    const now = this.#now()
    this.#prune(now)
    this.#attempt(ip, now)
    const pending = this.#pending
    if (
      !pending ||
      typeof code !== 'string' ||
      !/^\d{8}$/.test(code) ||
      !timingSafeEqual(Buffer.from(code), Buffer.from(pending.code))
    ) {
      if (pending && ++pending.errors >= 10) this.#pending = null
      throw new Problem(403, 'PAIR_INVALID', '授权码无效或已过期，请在中控本机重新获取')
    }
    check(this.#sessions.size < 12, '已达到 12 个授权设备上限，请先撤销已有授权', 409, 'SESSION_LIMIT')
    const token = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const expiresAt = now + sessionLifetime
    this.#pending = null
    this.#sessions.set(digest(token), { id, ip, expiresAt })
    return { token, id, expiresAt }
  }

  lookup(ip, token) {
    this.#prune(this.#now())
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) return null
    const session = this.#sessions.get(digest(token))
    return session && session.ip === ip ? { ...session } : null
  }

  list() {
    this.#prune(this.#now())
    return Array.from(this.#sessions.values(), (session) => ({ ...session }))
  }

  revoke(id) {
    this.#prune(this.#now())
    for (const [key, session] of this.#sessions) {
      if (session.id === id) return this.#sessions.delete(key)
    }
    return false
  }
}
