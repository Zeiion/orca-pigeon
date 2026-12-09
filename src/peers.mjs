import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { hostname } from 'node:os'
import { interfaceOptions } from './network.mjs'

const deviceName = hostname().slice(0, 100) || 'Pigeon'
const idPattern = /^[a-f0-9]{32}$/

function address(raw) {
  const url = new URL(raw)
  const ip = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(ip)
  if (
    !family ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !interfaceOptions({ peer: [{ address: ip, family: 'IPv' + family }] }).length
  )
    throw Error('请使用 Pigeon 生成的内网 IP 地址')
  return { url, ip, family }
}

function remote(origin, path, { body, headers = {}, localAddress } = {}) {
  const { url } = address(origin)
  const bytes = body && Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const req = transport.request(
      new URL(path, url.origin),
      {
        method: bytes ? 'POST' : 'GET',
        localAddress,
        headers: bytes
          ? { ...headers, 'Content-Type': 'application/json', 'Content-Length': bytes.length }
          : headers,
      },
      (res) => {
        let size = 0
        const parts = []
        res.on('error', reject)
        res.on('data', (part) => {
          size += part.length
          if (size > 65536) res.destroy(new Error('对方响应过大'))
          else parts.push(part)
        })
        res.on('end', () => {
          let data
          try {
            data = JSON.parse(Buffer.concat(parts).toString())
          } catch {}
          if (res.statusCode < 200 || res.statusCode >= 300 || !data) {
            const err = new Error(
              typeof data?.error === 'string' ? data.error : '对方服务返回 HTTP ' + res.statusCode,
            )
            err.status = res.statusCode
            reject(err)
          } else resolve(data)
        })
      },
    )
    const deadline = setTimeout(() => req.destroy(new Error('连接对方超时')), 6000)
    req.on('close', () => clearTimeout(deadline))
    req.on('error', reject)
    req.end(bytes || undefined)
  })
}

const loopback = (ip) => ip === '::1' || ip.startsWith('127.')

export async function acceptFriend(admin, service, box, link) {
  const { url, ip, family } = address(link.trim())
  const path = /^\/i\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname)
  const code = new URLSearchParams(url.hash.slice(1)).get('invite')
  if (!path || !idPattern.test(code || '') || (url.search && !/^\?lang=(en|zh|zh-CN)$/.test(url.search)))
    throw Error('请粘贴含一次性邀请码的完整链接')
  if (!service.online)
    throw Error('To accept, click Start receiving on this device. The inviter also needs to keep their receiver running.')
  if (service.endpoints.some((e) => e.origin === url.origin)) throw Error('这是自己的邀请链接')
  const usable = service.endpoints.filter(
    (e) => isIP(e.ip) === family && loopback(e.ip) === loopback(ip),
  )
  const local =
    usable.find((e) => e.ip === service.preferred && e.protocol === service.preferredProtocol) ||
    usable.find((e) => e.protocol === 'http') ||
    usable[0]
  if (!local)
    throw Error('Your receiver is running. Open a sharing address on this device that the inviter can reach using the same IP version as the invitation (IPv4 or IPv6).')
  const peerBox = path[1]
  const base = '/v1/inboxes/' + peerBox + '/friends/'
  const options = { localAddress: local.ip }
  async function contactInviter(action, body) {
    try {
      return await remote(url.origin, base + action, { ...options, body })
    } catch (error) {
      if (
        ['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(error.code) ||
        error.message === '连接对方超时'
      )
        throw Error('Could not reach the inviter. Ask them to check that their receiver is running and that the address in the link is reachable from your device.')
      throw error
    }
  }
  const resolved = await contactInviter('resolve', { code })
  if (!idPattern.test(resolved.id) || typeof resolved.name !== 'string')
    throw Error('对方返回了无效的好友信息')
  const pending = await admin('friend_prepare', {
    box,
    origin: url.origin,
    peer_box: peerBox,
    peer_id: resolved.id,
    name: resolved.name.slice(0, 128) || ip,
    code,
  })
  if (!pending.ready) {
    const response = await contactInviter('accept', {
      code,
      origin: local.origin,
      peer_box: box,
      peer_id: pending.id,
      name: deviceName,
      token: pending.token,
      back_token: pending.back_token,
    })
    if (response.id !== resolved.id) throw Error('对方确认的邀请与链接不符')
    await admin('friend_finish', { box, id: pending.id, code })
  }
  return { id: pending.id }
}

export async function deliverFriends(admin) {
  const jobs = await admin('friend_due')
  await Promise.all(
    jobs.map(async (job) => {
      const headers = { Authorization: 'Bearer ' + job.out_token }
      let update
      try {
        const res = job.request_id
          ? await remote(job.origin, '/v1/requests/' + job.request_id, { headers })
          : await remote(job.origin, '/v1/inboxes/' + job.peer_box + '/requests', {
              headers: {
                ...headers,
                'Idempotency-Key': job.msg_key,
                ...(job.topic && job.topic !== 'general' && {
                  'X-Pigeon-Topic': job.topic,
                  ...(job.title && { 'X-Pigeon-Subject': encodeURIComponent(job.title) }),
                }),
              },
              body: { body: job.body },
            })
        if (!idPattern.test(res.id) || typeof res.status !== 'string')
          throw Error('对方返回了无效的消息回执')
        // A duplicate submit can already be terminal; fetch its receipt once to get the answer.
        const done = job.request_id && ['done', 'declined'].includes(res.status)
        update = {
          status: res.status,
          request_id: res.id,
          answer: res.answer,
          answer_created: res.answeredAt,
          delay: done ? -1 : 4,
        }
      } catch (err) {
        const retry = !err.status || err.status >= 500 || err.message === 'inbox_full'
        update = {
          status: retry ? (job.request_id ? 'pending' : 'sending') : 'failed',
          error: err.message,
          delay: retry ? 15 : -1,
        }
      }
      await admin('friend_result', { box: job.box, friend: job.friend, msg_key: job.msg_key, seq: job.seq, ...update })
    }),
  )
}

export { deviceName }
