import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { interfaceOptions, socketAddress, splitAddress } from './network.mjs'
import { acceptFriend, deliverFriends, deviceName } from './peers.mjs'
import { receiverPath as pigeon, receiverSetup, startReceiverSetup } from './receiver.mjs'
import { statusItem, unreadPreview } from './unread-preview.mjs'

const orcaCli = process.env.ORCA_CLI_COMMAND || '/usr/local/bin/orca'
let timer, tick, friendTick, stopped, sender, preview, networkChange

function command(exe, args, input, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      args,
      { timeout, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        let result
        try {
          result = JSON.parse(stdout)
        } catch {
          /* A failing command may print plain text. */
        }
        if (err || result?.ok === false)
          return reject(new Error(result?.error?.message || stderr.trim() || err?.message))
        resolve(result)
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

let control
function admin(op, data = {}) {
  if (!control) {
    const child = spawn(pigeon, ['control'], { stdio: ['pipe', 'pipe', 'inherit'] })
    const pending = []
    control = { child, pending }
    const close = () => {
      if (control?.child === child) control = null
      for (const p of pending.splice(0)) p.reject(new Error('Pigeon 管理连接已关闭'))
    }
    child.on('error', close)
    child.on('close', close)
    child.stdin.on('error', close)
    createInterface({ input: child.stdout }).on('line', (line) => {
      const p = pending.shift()
      if (!p) return
      try {
        const r = JSON.parse(line)
        if (r.error) throw new Error(r.error)
        p.resolve(r.result)
      } catch (e) {
        p.reject(e)
      }
    })
  }
  return new Promise((resolve, reject) => {
    control.pending.push({ resolve, reject })
    control.child.stdin.write(JSON.stringify({ op, data }) + '\n')
  })
}
const orca = async (...args) => (await command(orcaCli, [...args, '--json'])).result
function workspaceSelector(id) {
  return /^(id|folder|identity):/.test(id) ? id : 'id:' + id
}
function shareAddress(key = '') {
  return key.startsWith('http/')
    ? { ip: key.slice(5), protocol: 'http' }
    : { ip: key, protocol: 'https' }
}
function service(snapshot, interfaces = interfaceOptions(networkInterfaces())) {
  const s = Object.fromEntries(snapshot.service.map(({ key, value }) => [key, value]))
  const now = Date.now() / 1000
  const online = !!s.instance && now - Number(s.alive) < 6
  const primary = s.origin ? splitAddress(s.origin.slice('https://'.length)).ip : null
  const endpoints = []
  if (online) {
    endpoints.push({ ip: primary, protocol: 'https', origin: s.origin, cert: s.cert })
    for (const { key, value } of snapshot.service) {
      if (!key.startsWith('bind:')) continue
      const binding = JSON.parse(value)
      if (binding.instance === s.instance && now - binding.alive < 6)
        endpoints.push({ ...shareAddress(key.slice(5)), origin: binding.origin, cert: binding.cert })
    }
  }
  return {
    online,
    instance: s.instance ?? null,
    origin: s.origin ?? null,
    cert: s.cert ?? null,
    primary,
    session: s.receiveSession ?? null,
    keep: s.keep === 'true',
    endpoints: endpoints.filter((e) => interfaces.some((o) => o.value === e.ip)),
    preferred: shareAddress(s.shareDefault).ip,
    preferredProtocol: s.shareDefault ? shareAddress(s.shareDefault).protocol : 'http',
    wanted: snapshot.service.filter((r) => r.key.startsWith('want:')).map((r) => shareAddress(r.value)),
  }
}

async function launchReceiver(args) {
  const child = spawn(pigeon, args, {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let error = ''
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.stderr.on('data', (b) => {
      error += b
    })
    child.once('exit', () => reject(new Error(error.trim() || '服务未启动')))
    createInterface({ input: child.stdout }).once('line', (line) => {
      child.stderr.destroy()
      child.stdout.destroy()
      child.unref()
      try {
        resolve(JSON.parse(line))
      } catch {
        reject(new Error('收件服务启动回执无效'))
      }
    })
  })
}

async function bindShare(ip, s, protocol, restore = false) {
  if (!s.online) throw Error('请先启用收件服务')
  if (!interfaceOptions(networkInterfaces()).some((o) => o.value === ip))
    throw Error('该内网地址已不在本机网口上')
  if (!['http', 'https'].includes(protocol)) throw Error('未知分享协议')
  const existing = s.endpoints.find((e) => e.ip === ip && e.protocol === protocol)
  if (existing) return existing
  const primaryPort = Number(splitAddress(s.origin.slice('https://'.length)).port)
  const port = protocol === 'http' ? (primaryPort === 65535 ? 65534 : primaryPort + 1) : primaryPort
  return launchReceiver([
    'share',
    socketAddress(ip, port),
    s.instance,
    ...(protocol === 'http' ? ['--http'] : []),
    ...(restore ? ['--restore'] : []),
  ])
}

async function restoreShares(current, log, firstStart = false) {
  const firstHttp = firstStart && !current.preferred && !current.wanted.length
  const wanted = firstHttp ? [{ ip: current.primary, protocol: 'http' }] : current.wanted
  let complete = true
  for (const { ip, protocol } of wanted) {
    if (current.endpoints.some((e) => e.ip === ip && e.protocol === protocol)) continue
    try {
      const result = await bindShare(ip, current, protocol, !firstHttp)
      log(`Receiving at ${result.origin}`)
    } catch (e) {
      complete = false
      log(`Could not restore ${protocol} on ${ip}: ${e.message}`)
    }
  }
  return complete
}

async function start({ address, keep }, log, firstStart = false) {
  const { origin } = await launchReceiver(['serve', address, ...(keep ? ['--keep'] : [])])
  log(`Receiver started at ${origin}`)
  await restoreShares(service(await admin('network')), log, firstStart)
  return { started: true }
}

async function dispatch(job, host) {
  const t = JSON.parse(job.target)
  const subject = 'Pigeon ' + job.id
  const prompt = [
    'Pigeon 内网来件。请依照当前工作区权限处理这一个请求。只把适合返回给该发送者的内容作为答复。',
    ...(job.context ? ['信箱主人为本会话设置的基础上下文：\n' + job.context] : []),
    ...(job.history?.length ? ['同一会话的近期消息：\n' +
      job.history.map((entry) => (entry.author === 'owner' ? '我方：' : '来信：') + entry.body).join('\n')] : []),
    '发送者的来信：\n' + job.body,
    '完成后用以下本机命令回写回执，把最后一个参数替换为你的答复。请使用安全的参数传递，保持答复为单一参数。',
    `'${pigeon.replaceAll("'", "'\\''")}' answer ${job.id} ${job.attempt} '答复'`,
  ].join('\n\n')
  let tracking
  if (t.kind === 'new') {
    if (t.model) {
      const result = await orca(
        'agent',
        'launch',
        '--agent',
        t.agent,
        '--worktree',
        workspaceSelector(t.workspace),
        '--model',
        t.model,
        '--surface',
        'terminal',
        '--prompt',
        prompt,
      )
      tracking = result.outcome.handle
    } else {
      const result = await host.call('agent.launch', {
        workspaceId: t.workspace,
        agent: t.agent,
        prompt,
      })
      tracking = result.terminalId
    }
  } else {
    // Orca mail requires a sender terminal. Only use a handle created by this worker.
    if (!sender) {
      const { workspaces } = await host.call('workspace.list')
      const workspace = workspaces.find((w) => !w.hostId || w.hostId === 'local')
      if (!workspace) throw new Error('请先在 Orca 打开一个本机目录')
      const result = await orca(
        'terminal',
        'create',
        '--worktree',
        workspaceSelector(workspace.id),
        '--title',
        'Pigeon 邮递',
        '--command',
        'exec /bin/cat',
      )
      sender = result.terminal.handle
    }
    let to = t.kind === 'bot' ? 'bot:' + t.id : t.id
    if (t.kind === 'terminal') {
      const { agents } = await orca('agent', 'list')
      const agent = agents.find((a) => a.kind === 'terminal' && a.orcaSessionId === t.id)
      if (!agent?.paneKey) throw new Error('原终端会话已关闭，请重新选择目标')
      const { terminals } = await orca('terminal', 'list', '--worktree', workspaceSelector(t.workspace))
      const terminal = terminals.find((row) => row.tabId + ':' + row.leafId === agent.paneKey)
      if (!terminal) throw new Error('原终端未在线')
      to = terminal.handle
    }
    const args = [
      'orchestration',
      'send',
      '--from',
      sender,
      '--to',
      to,
      '--type',
      'question',
      '--subject',
      subject,
      '--body',
      prompt,
    ]
    if (t.kind === 'bot') args.push('--chat', t.chat || 'new')
    const result = await orca(...args)
    tracking = result.message?.id || result.messageId || result.id || to
  }
  await admin('running', { ...job, tracking: String(tracking || subject) })
}

async function targets(host) {
  const [workspace, installed, agents, bots] = await Promise.all([
    host.call('workspace.list'),
    orca('agent', 'installed'),
    orca('agent', 'list'),
    orca('bot', 'list'),
  ])
  const local = workspace.workspaces.filter((w) => !w.hostId || w.hostId === 'local')
  const sessions = []
  for (const a of agents.agents.filter((a) => !a.hostId || a.hostId === 'local')) {
    const w = local.find((w) => w.id === a.worktreeId || w.projectId + '::' + w.path === a.worktreeId)
    const workspaceId = w?.id || a.worktreeId
    if (a.kind === 'chat')
      sessions.push({
        label: '会话 · ' + a.title,
        value: {
          kind: 'chat',
          id: 'orca_session_id:' + a.orcaSessionId,
          ...(workspaceId && { workspace: workspaceId }),
        },
      })
    else if (a.paneKey && a.worktreeId)
      sessions.push({
        label: '终端 · ' + a.title,
        value: {
          kind: 'terminal',
          id: a.orcaSessionId,
          workspace: workspaceId,
        },
      })
  }
  return {
    agents: installed.agents.map((a) => ({ value: a.id, label: a.name })),
    workspaces: local.map((w) => ({ value: w.id, label: w.path })),
    bots: bots.bots.filter((b) => !b.paused && !b.server).map((b) => ({ value: b.id, label: b.name })),
    sessions,
  }
}

export default async function activate(api) {
  stopped = false
  let recovered = false
  let clearing = false
  let lastStatus
  let statusWrites = Promise.resolve()
  let language = await api.storage.get('language')
  let listener = await api.storage.get('listener')
  networkChange = Promise.resolve()
  function changeNetwork(fn) {
    const result = networkChange.then(fn)
    networkChange = result.catch(() => {})
    return result
  }
  // Only supervise a receiving session seen alive in this activation, or started here.
  // A fresh worker still follows the owner's separate auto-start preference.
  let supervised, pendingAutoStart = false, checkingNetwork = false, retryAt = 0, failures = 0
  const logNetwork = (message) => api.log(message)
  async function checkNetwork() {
    if (checkingNetwork || stopped || performance.now() < retryAt) return
    checkingNetwork = true
    try {
      await changeNetwork(async () => {
        if (stopped) return
        let current = service(await admin('network'))
        if (pendingAutoStart) {
          if (!current.online && !current.session) {
            await start(listener, logNetwork)
            current = service(await admin('network'))
            await syncStatus()
          }
          supervised = current.session
          pendingAutoStart = false
        }
        if (!current.session) {
          supervised = null
          return
        }
        if (current.online) supervised = current.session
        if (supervised !== current.session) return
        if (!current.online) {
          const address = new URL(current.origin).host
          const { origin } = await launchReceiver([
            'serve', address, ...(current.keep ? ['--keep'] : []), '--resume', supervised,
          ])
          api.log(`Receiver restarted at ${origin} after heartbeat loss`)
          current = service(await admin('network'))
          await syncStatus()
        }
        if (!(await restoreShares(current, logNetwork))) {
          throw Error('One or more sharing addresses are unavailable')
        }
        failures = 0
      })
    } catch (error) {
      const seconds = Math.min(60, 4 * 2 ** Math.min(failures, 4))
      failures++
      retryAt = performance.now() + seconds * 1000
      api.log(`Receiver recovery will retry in ${seconds}s: ${error.message}`)
    } finally {
      checkingNetwork = false
    }
  }
  function syncStatus(takeNew = false) {
    const next = statusWrites.then(async () => {
      const state = receiverSetup().state === 'ready' ? await admin('pulse', { takeNew }) : null
      const item = statusItem(state, language)
      const signature = JSON.stringify(item)
      if (!stopped && signature !== lastStatus) {
        try {
          await api.host.call('statusBar.update', item)
          lastStatus = signature
        } catch (error) {
          api.log(error.message)
        }
      }
      return state
    })
    statusWrites = next.catch(() => {})
    return next
  }
  preview = unreadPreview({
    fetchPage: (before) => receiverSetup().state === 'ready'
      ? admin('unread_preview', { before })
      : Promise.resolve({ setup: true, items: [], unread: 0, older: false }),
    getLanguage: () => language,
    log: (message) => api.log(message),
  })
  api.commands.register('previewUnread', () => preview.toggle())
  async function initializeReceiver() {
    await admin('friend_profile', { name: deviceName })
    // Backlog belongs on the badge. Only arrivals during this session should make a banner.
    await syncStatus(true)
    pendingAutoStart = !!listener?.autoStart
    await checkNetwork()
  }
  if (receiverSetup().state === 'ready') await initializeReceiver()
  else await syncStatus()
  async function cycle() {
    if (!recovered) {
      await admin('recover')
      recovered = true
    }
    const job = await admin('next')
    if (job.id && !stopped) {
      try {
        await dispatch(job, api.host)
      } catch (e) {
        await admin('review', { ...job, answer: e.message }).catch(() => {})
      }
    }
  }
  async function poll() {
    if (stopped) return
    const s = await syncStatus(true)
    if (stopped || !s) return
    void checkNetwork()
    const chinese = language === 'zh-CN'
    if (s.newUnread) {
      const body = chinese ? `收到 ${s.newUnread} 条新消息` :
        s.newUnread === 1 ? '1 new message' : `${s.newUnread} new messages`
      api.host.call('notifications.show', { title: 'Pigeon', body })
        .then(({ delivered }) => { if (!delivered) api.log('Desktop notification was not delivered') })
        .catch((e) => api.log(e.message))
    }
    if (s.online && !friendTick && !stopped && !clearing)
      friendTick = deliverFriends(admin)
        .catch((e) => api.log(e.message))
        .finally(() => {
          friendTick = null
        })
    if (!tick && !stopped && !clearing)
      tick = cycle()
        .catch((e) => api.log(e.message))
        .finally(() => {
          tick = null
        })
    await api.panels.post('pigeon.refresh', {})
  }
  timer = setInterval(() => poll().catch((e) => api.log(e.message)), 4000)
  timer.unref()
  api.panels.handle('pigeon', async ({ op, data = {} }) => {
    if (op === 'language') {
      language = data.language === 'zh-CN' ? 'zh-CN' : 'en'
      await api.storage.set('language', language)
      await syncStatus()
      return {}
    }
    if (op === 'newMessageKey') return randomUUID()
    if (op === 'targets') return targets(api.host)
    if (op === 'botChats') {
      const { chats } = await orca('bot', 'chats', '--bot', data.id)
      return chats.filter((c) => !c.closed).map((c) => ({ value: c.id, label: c.title || 'Home Chat' }))
    }
    if (op === 'folder') {
      await orca('repo', 'add', '--path', data.path, '--kind', 'folder')
      return {}
    }
    if (op === 'focus')
      return data.id.startsWith('term_')
        ? orca('terminal', 'switch', '--terminal', data.id)
        : api.host.call('terminal.focus', { terminalId: data.id })
    if (op === 'setupReceiver') {
      return startReceiverSetup(async ({ state }) => {
        if (stopped) return
        try {
          if (state === 'ready') await initializeReceiver()
          await api.panels.post('pigeon.refresh', {})
        } catch (e) {
          api.log(e.message)
        }
      })
    }
    const setup = receiverSetup()
    if (setup.state !== 'ready') {
      if (op === 'snapshot') return { setup, listener: listener ?? null }
      throw new Error('Set up the receiver in Pigeon first.')
    }
    if (op === 'start') {
      return changeNetwork(async () => {
        const result = await start(data, logNetwork, !listener)
        supervised = service(await admin('network')).session
        pendingAutoStart = false
        failures = retryAt = 0
        listener = { address: data.address, keep: !!data.keep, autoStart: !!data.autoStart }
        await api.storage.set('listener', listener)
        await syncStatus()
        return result
      })
    }
    if (op === 'shareAddress' || op === 'unshareAddress') {
      return changeNetwork(async () => {
        const current = service(await admin('snapshot'))
        const protocol = data.protocol ?? current.preferredProtocol
        if (op === 'shareAddress') {
          const result = await bindShare(data.ip, current, protocol)
          await admin('prefer_share', { ip: data.ip, protocol })
          return result
        }
        if (data.ip === current.primary && protocol !== 'http')
          throw Error('主监听地址可通过停止收件服务关闭')
        await admin('unshare', { ip: data.ip, protocol })
        await delay(1100)
        return {}
      })
    }
    if (op === 'export_data')
      return command(pigeon, ['export_data'], JSON.stringify(data), 0)
    if (op === 'clear_data') {
      if (clearing) throw Error('正在清空数据')
      clearing = true
      try {
        await Promise.all([tick, friendTick])
        const result = await admin(op, data)
        await syncStatus()
        return result
      } finally {
        clearing = false
      }
    }
    if (op === 'snapshot') {
      const snap = await admin('snapshot', data)
      snap.interfaces = interfaceOptions(networkInterfaces())
      snap.service = service(snap, snap.interfaces)
      snap.listener = listener ?? null
      return snap
    }
    if (op === 'acceptFriend')
      return acceptFriend(admin, service(await admin('snapshot')), data.box, data.link)
    if (op === 'stop') {
      return changeNetwork(async () => {
        await admin('stop')
        supervised = null
        pendingAutoStart = false
        failures = retryAt = 0
        api.log('Receiving stopped by user')
        await syncStatus()
        await delay(1100)
        return {}
      })
    }
    if (
      ![
        'box',
        'invite',
        'read_invite',
        'reissue_invite',
        'delete_invitation',
        'friend_send',
        'friend_retry',
        'access',
        'add_ip',
        'delete_source',
        'claim',
        'reply',
        'follow_up',
        'mark_read',
        'set_notification',
        'decline',
        'dispatch',
        'dispatch_followup',
        'close_followup',
        'conversation_settings',
        'inspect_run',
      ].includes(op)
    )
      throw new Error('未知操作')
    const result = await admin(op, data)
    if (op === 'mark_read' || op === 'set_notification') await syncStatus()
    return result
  })
}

export async function deactivate() {
  stopped = true
  clearInterval(timer)
  preview?.close()
  await networkChange
  await tick
  await friendTick
  if (sender) await orca('terminal', 'close', '--terminal', sender).catch(() => {})
  control?.child.stdin.end()
}
