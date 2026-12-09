import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { interfaceOptions, socketAddress, splitAddress } from './network.mjs'

test('download the published receiver on Apple Silicon', async () => {
  let state = 'missing'
  const host = mockHost({ requests: { pigeon({ op }) {
    if (op === 'setupReceiver') state = 'downloading'
    return { setup: { state, prebuilt: true, detail: '' } }
  } } })
  const view = await mount(panel, { host })
  try {
    assert.ok(!view.find({ text: 'Install Rust and Cargo' }))
    await view.press({ text: 'Download receiver' })
    assert.ok(view.find({ type: 'Spinner', label: 'Downloading the receiver…' }))
  } finally {
    await view.unmount()
  }
})

test('prepare the receiver, retry in Chinese, and open the mailbox when the worker is ready', async () => {
  let state = 'missing'
  let attempts = 0
  const host = mockHost({
    requests: {
      pigeon({ op }) {
        if (op === 'language') return {}
        if (op === 'setupReceiver') {
          attempts++
          state = 'building'
          return {}
        }
        assert.equal(op, 'snapshot')
        return state === 'ready'
          ? {
              boxes: [{ name: 'inbox', guests: 1 }],
              grants: [],
              messages: [],
              interfaces: [],
              friends: [],
              service: { online: false },
              listener: { address: '127.0.0.1:9468' },
            }
          : {
              setup: {
                state,
                detail: state === 'error' ? 'Cargo was not found in PATH or ~/.cargo/bin.' : '',
              },
              listener: null,
            }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    assert.equal(view.find({ type: 'Link' }).props.href, 'https://rustup.rs')
    assert.ok(!view.find({ text: 'Start receiving' }))
    await view.press({ text: 'Set up receiver' })
    assert.ok(view.find({ type: 'Spinner', label: 'Building the receiver…' }))
    assert.ok(!view.find({ text: 'Set up receiver' }))
    await view.press({ label: 'Mailbox settings' })
    await view.select({ label: 'Language' }, 'zh-CN')
    await view.press({ label: '关闭设置' })
    state = 'error'
    await view.post('pigeon.refresh', {})
    assert.ok(view.find({ text: '在 PATH 或 ~/.cargo/bin 中找不到 Cargo。' }))
    await view.press({ text: '重新准备' })
    assert.ok(view.find({ type: 'Spinner', label: '正在编译收件服务…' }))
    state = 'ready'
    await view.post('pigeon.refresh', {})
    assert.ok(view.find({ text: '启用收件服务' }))
    assert.ok(view.find({ type: 'Toolbar', label: '信箱导航' }))
    assert.equal(attempts, 2)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('segments fill equal columns and remember the active view across themes and panel reloads', async () => {
  const host = mockHost({
    requests: {
      pigeon() {
        return {
          boxes: [{ name: 'inbox', guests: 1 }],
          grants: [],
          messages: [],
          interfaces: [],
          friends: [],
          service: { online: false },
        }
      },
    },
  })
  for (const theme of ['light', 'dark']) {
    const view = await mount(panel, { host, theme })
    try {
      const walk = (node) =>
        typeof node === 'string' ? [] : [node, ...(node.children || []).flatMap(walk)]
      const group = () =>
        walk(view.tree()).find((node) => node.type === 'Box' && node.props.columns === 2)
      assert.deepEqual(
        [group().props.width, group().props.border, group().props.radius],
        ['100%', true, 'md'],
      )
      const selected = () =>
        group().children.find((node) => node.props.background === 'muted').children[0].children[0]
      assert.equal(selected(), theme === 'light' ? 'Friends' : 'Inbox')
      await view.press({ text: theme === 'light' ? 'Inbox' : 'Friends' })
      assert.equal(selected(), theme === 'light' ? 'Inbox' : 'Friends')
      assert.deepEqual(view.errors, [])
      assert.deepEqual(view.warnings, [])
    } finally {
      await view.unmount()
    }
  }
})

test('default to English, persist the selected language, and chat without translating user content', async () => {
  const peer = { id: 'peer-1', name: '访问来源', last_body: '你好' }
  const chat = [
    { seq: 1, incoming: 1, created: 1700000000, body: '你好', status: 'done', answer: '开始对话' },
  ]
  const changes = []
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'language') {
          changes.push(data.language)
          return {}
        }
        if (op === 'friend_send') {
          assert.equal(data.box, 'inbox')
          assert.equal(data.id, peer.id)
          assert.equal(data.topic, 'general')
          assert.equal(data.body, '保存来源权限')
          chat.unshift({
            seq: 2,
            incoming: 0,
            created: 1700000100,
            body: data.body,
            status: 'sending',
          })
          return {}
        }
        if (op === 'newMessageKey') return '8ab4248f-6666-4ed1-a0ca-75e1f2717f92'
        assert.equal(op, 'snapshot')
        return {
          boxes: [{ name: 'inbox', guests: 1 }],
          messages: [],
          grants: [],
          friends: [peer],
          topics:
            data.friend === peer.id
              ? [{ id: 'general', title: '', count: 1, last_body: '你好', created: 1700000000 }]
              : [],
          chatTopic: data.topic ?? null,
          chatFriend: data.friend ?? null,
          chat: data.topic === 'general' ? chat : [],
          service: { online: false },
          interfaces: [],
        }
      },
    },
  })
  let view = await mount(panel, { host, locale: 'zh-CN' })
  try {
    assert.ok(view.find({ type: 'Toolbar', label: 'Mailbox navigation' }))
    assert.equal(
      view.find({ type: 'Button', text: 'Friends' }).props.tooltip,
      'Current view: Friends',
    )
    assert.ok(view.find({ label: peer.name }))
    await view.press({ label: peer.name })
    await view.press({ label: 'General' })
    assert.ok(view.find({ text: '开始对话' }))
    await view.type({ label: 'Message' }, '保存来源权限')
    await view.press({ label: 'Mailbox settings' })
    assert.equal(view.find({ label: 'Language' }).props.value, 'en')
    await view.select({ label: 'Language' }, 'zh-CN')
    assert.equal(view.persisted.storage.language, 'zh-CN')
    await view.press({ label: '关闭设置' })
    assert.equal(view.find({ label: '消息' }).props.value, '保存来源权限')
    await view.press({ text: '发送消息' })
    assert.ok(view.find({ text: '待发送' }))
    assert.ok(view.find({ text: '保存来源权限' }))
    assert.ok(view.find({ text: '开始对话' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    await view.unmount()
    view = await mount(panel, { host, locale: 'en' })
    assert.ok(view.find({ label: '信箱导航' }))
    await view.press({ label: '信箱设置' })
    await view.select({ label: '语言' }, 'en')
    await view.press({ label: 'Close settings' })
    await view.press({ text: 'Inbox' })
    assert.equal(view.persisted.storage.mailboxView, 'mail')
    assert.ok(view.find({ type: 'EmptyState' }).props.title === 'No requests yet')
    assert.deepEqual(changes, ['zh-CN', 'en'])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('read and continue an answered inbox conversation, including older undated replies', async () => {
  const message = {
    id: 'letter',
    box: 'inbox',
    sender: 'ip:10.0.0.8',
    body: 'Hello',
    created: Math.floor(Date.now() / 1000),
    status: 'done',
    turn_count: 3,
    preview: 'Latest answer',
    last_author: 'owner',
  }
  const lengthy = 'More information about the request. '.repeat(15)
  const entries = [
    { seq: 0, author: 'sender', body: 'Hello', created: message.created },
    { seq: 1, author: 'owner', body: lengthy, created: null },
    { seq: 4, author: 'owner', body: 'Latest answer', created: 1700000030 },
  ]
  const key = 'a0ceab02-99af-4d57-8bfa-1812eb00de55'
  const settings = { scope: 'request', context: '', automatic: false, responder: null, inherited: null }
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'targets') return { agents: [{ value: 'codex', label: 'Codex' }], workspaces: [{ value: 'studio', label: 'Studio' }], bots: [], sessions: [] }
        if (op === 'conversation_settings') {
          assert.deepEqual(data, { box: 'inbox', thread: message.id, context: 'Design background', responder: {kind:'new',agent:'codex',workspace:'studio',model:'review'} })
          Object.assign(settings, { context: data.context, responder: data.responder })
          return {}
        }
        if (op === 'newMessageKey') return key
        if (op === 'follow_up') {
          assert.deepEqual(data, { box: 'inbox', id: message.id, body: 'One more thing', key })
          entries.push({ seq: 5, author: 'owner', body: data.body, created: 1700000100 })
          return {}
        }
        assert.equal(op, 'snapshot')
        return {
          boxes: [{ name: 'inbox', guests: 1 }],
          messages: [message],
          friends: [],
          grants: [],
          interfaces: [],
          service: { online: true },
          thread: data.thread === message.id ? { message, entries, hasOlder: false, settings } : null,
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ text: 'Inbox' })
    await view.press({ label: '10.0.0.8' })
    const editor = { type: 'ListItem', label: 'Conversation settings' }
    await view.press(editor)
    await view.type({ label: 'Base context' }, 'Design background')
    await view.select({ label: 'Conversation responder' }, 'new')
    await view.select({ label: 'Agent' }, 'codex')
    await view.select({ label: 'Workspace' }, 'studio')
    await view.type({ label: 'Model' }, 'review')
    await view.press({ text: 'Save conversation settings' })
    await view.press(editor)
    assert.equal(view.find({ label: 'Base context' }).props.value, 'Design background')
    assert.equal(view.find({ label: 'Model' }).props.value, 'review')
    assert.ok(view.find({ text: 'This source requires manual dispatch.' }))
    await view.press({ text: 'Cancel' })
    assert.ok(view.find({ type: 'Text', text: '10.0.0.8' }))
    assert.ok(view.find({ type: 'Text', text: 'Me' }))
    assert.equal(view.find({ type: 'Box', text: 'Hello' }).props.background, 'card')
    assert.equal(view.find({ type: 'Box', text: 'Latest answer' }).props.background, 'muted')
    const time = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' })
    assert.ok(view.find({ text: time.format(new Date(message.created * 1000)) }))
    assert.ok(!view.find({ text: 'Time not recorded' }))
    assert.ok(!view.find({ text: lengthy }))
    await view.press({ text: 'Show full message' })
    assert.ok(view.find({ text: lengthy }))
    await view.press({ text: 'Show less' })
    assert.ok(!view.find({ text: lengthy }))
    await view.type({ label: 'Continue the conversation' }, 'One more thing')
    await view.press({ text: 'Send message' })
    assert.ok(view.find({ text: 'One more thing' }))
    assert.ok(view.find({ text: 'Latest answer' }))
    assert.equal(view.find({ label: 'Continue the conversation' }).props.value, '')
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('opening a visible conversation clears only its displayed unread messages', async () => {
  const message = {
    id: 'letter',
    sender: 'Visitor',
    body: 'Hello',
    created: 1700000000,
    status: 'pending',
  }
  const entry = {
    seq: 0,
    author: 'sender',
    created: message.created,
    body: message.body,
    unread_ticket: 'first',
  }
  const seen = []
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'mark_read') {
          assert.deepEqual(data, { box: 'inbox', tickets: [entry.unread_ticket] })
          seen.push(...data.tickets)
          entry.unread_ticket = null
          return { changed: 1 }
        }
        assert.equal(op, 'snapshot')
        return {
          boxes: [{ name: 'inbox' }],
          friends: [],
          grants: [],
          interfaces: [],
          service: { online: true },
          unread: entry.unread_ticket ? 1 : 0,
          messages: [message],
          thread: data.thread ? { message, entries: [entry], hasOlder: false } : null,
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ text: 'Inbox' })
    const unread = view.find({ type: 'Text', text: '1 unread' })
    assert.equal(unread.props.size, 'xs')
    assert.equal(unread.props.muted, true)
    assert.deepEqual(seen, [])
    await view.press({ label: 'Visitor' })
    assert.deepEqual(seen, ['first'])
    assert.ok(!view.find({ text: '1 unread' }))
    await view.setVisible(false)
    entry.unread_ticket = 'second'
    await view.post('pigeon.refresh', {})
    assert.deepEqual(seen, ['first'])
    await view.setVisible(true)
    await view.press({ label: 'Mailbox settings' })
    await view.post('pigeon.refresh', {})
    assert.deepEqual(seen, ['first'])
    await view.press({ label: 'Close settings' })
    await view.post('pigeon.refresh', {})
    assert.deepEqual(seen, ['first', 'second'])
  } finally {
    await view.unmount()
  }
})

test('accept a friend invitation and show remote diagnostics in English', async () => {
  const link = 'http://10.0.0.3/i/inbox#invite=' + 'a'.repeat(32)
  let online = false
  let peer
  let attempts = 0
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'acceptFriend') {
          assert.deepEqual(data, { box: 'inbox', link })
          if (attempts++ === 0) throw Error('invalid_or_redeemed_invite')
          peer = { id: 'joined', name: 'Jules' }
          return peer
        }
        assert.equal(op, 'snapshot')
        return {
          boxes: [{ name: 'inbox', guests: 1 }],
          grants: [],
          messages: [],
          friends: peer ? [peer] : [],
          chat: [],
          service: { online, primary: '10.0.0.4', endpoints: [] },
          interfaces: [],
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ text: 'Add friend' })
    await view.type({ label: 'Colleague’s invitation link' }, link)
    assert.ok(view.find({ text: /To accept, click Start receiving on this device/ }))
    assert.ok(view.find({ text: 'Accept and start chat' }).disabled)
    online = true
    await view.post('pigeon.refresh', {})
    assert.ok(view.find({ text: /Your receiver is running/ }))
    await view.press({ text: 'Accept and start chat' })
    assert.ok(view.find({ text: 'The invitation is invalid or has already been used.' }))
    await view.press({ text: 'Accept and start chat' })
    assert.ok(view.find({ text: 'Jules' }))
    assert.ok(view.find({ text: 'New topic' }))
    await view.press({ text: 'Back to friends' })
    assert.ok(view.find({ label: 'Friends list' }))
    assert.ok(view.find({ label: 'Jules' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('switch an HTTPS invitation to certificate-free HTTP over IPv6', async () => {
  const v6 = 'fd00::32'
  const options = interfaceOptions({
    lo0: [{ family: 'IPv4', address: '127.0.0.1' }],
    en5: [
      { family: 'IPv6', address: v6 },
      { family: 'IPv6', address: 'fe80::4' },
    ],
  })
  assert.deepEqual(
    options.map((o) => o.value),
    ['127.0.0.1', v6],
  )
  assert.deepEqual(splitAddress(socketAddress(v6, 9468)), { ip: v6, port: '9468' })
  const endpoints = [{ ip: '127.0.0.1', origin: 'https://127.0.0.1:9468', cert: 'cert.pem' }]
  const grants = []
  const host = mockHost({
    storage: { language: 'zh-CN' },
    requests: {
      pigeon({ op, data }) {
        if (op === 'invite') {
          assert.equal(data.note, '设计组')
          assert.equal(data.quota, -1)
          assert.equal(data.auto, true)
          assert.equal(data.target, null)
          grants.push({ ...data, id: 'test-invite', used: 0, invite_tag: 'first' })
          return { id: 'test-invite', code: 'b'.repeat(32), invite_tag: 'first' }
        }
        if (op === 'reissue_invite') {
          assert.deepEqual(data, {
            box: 'inbox',
            id: 'test-invite',
            origin: 'http://[fd00::32]:9469',
          })
          grants[0].invite_tag = 'second'
          return { id: 'test-invite', code: 'c'.repeat(32), invite_tag: 'second' }
        }
        if (op === 'shareAddress') {
          assert.equal(data.ip, v6)
          assert.equal(data.protocol, 'http')
          endpoints.push({ ip: v6, protocol: 'http', origin: 'http://[fd00::32]:9469', cert: null })
          return {}
        }
        assert.equal(op, 'snapshot')
        return {
          boxes: [{ name: 'inbox', guests: 1 }],
          messages: [],
          grants,
          interfaces: options,
          service: { online: true, primary: '127.0.0.1', endpoints },
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: '信箱设置' })
    const accessHeader = (state) => ({
      type: 'ListItem',
      text: new RegExp('邀请与访问来源\\s*' + state),
    })
    assert.equal(view.find(accessHeader('已收起')).props.icon, 'next')
    for (const title of [
      '信箱设置',
      '语言',
      '访客投递',
      '未持凭证的请求',
      '默认接待',
      '接待方式',
    ]) {
      assert.equal(view.find({ type: 'Text', text: title }).props.size, 'xs')
    }
    await view.press(accessHeader('已收起'))
    assert.equal(view.find(accessHeader('已展开')).props.icon, 'expand')
    await view.select({ label: '分享网口' }, v6)
    assert.equal(view.find({ label: '分享协议' }).props.value, 'http')
    await view.press({ text: '创建邀请' })
    const route = view.find({ label: '此来源的接待方式' })
    assert.equal(route.props.value, 'inherit')
    assert.ok(route.props.options.some((o) => o.label === '跟随信箱（人工认领）'))
    assert.ok(view.find({ text: '生成邀请链接' }).disabled)
    await view.press({ text: '在此地址开放收件' })
    assert.ok(!view.find({ text: '生成邀请链接' }).disabled)
    await view.type({ label: '私人备注' }, '设计组')
    await view.press({ text: '生成邀请链接' })
    assert.equal(
      view.find({ label: '一次性邀请链接' }).props.code,
      'http://[fd00::32]:9469/i/inbox#invite=' + 'b'.repeat(32),
    )
    await view.press({ type: 'ListItem', text: /分享地址\s*已展开/ })
    assert.ok(!view.find({ label: '分享网口' }))
    await view.press({ type: 'ListItem', text: /分享地址\s*已收起/ })
    assert.equal(
      view.find({ label: '投递地址（POST）' }).props.code,
      'http://[fd00::32]:9469/v1/inboxes/inbox/requests',
    )
    assert.equal(
      view.find({ label: 'OpenAPI 接口定义' }).props.code,
      'http://[fd00::32]:9469/openapi.json',
    )
    assert.ok(!view.find({ label: 'A2A 名片地址' }))
    endpoints.push({ ip: v6, protocol: 'https', origin: 'https://[fd00::32]:9468' })
    await view.post('pigeon.refresh', {})
    assert.equal(
      view.find({ label: 'A2A 名片地址' }).props.code,
      'https://[fd00::32]:9468/a2a/inbox/agent-card.json',
    )
    await view.press({ text: '给已有邀请换地址' })
    const suffix = '/i/inbox?lang=zh-CN#invite=' + 'a'.repeat(32)
    await view.type({ label: '已有邀请链接' }, 'https://127.0.0.1:9468' + suffix)
    await view.press({ text: '使用所选网口' })
    assert.equal(
      view.find({ label: '一次性邀请链接' }).props.code,
      'http://[fd00::32]:9469' + suffix,
    )
    await view.press({ label: '设计组' })
    await view.press({ text: '重新生成邀请链接' })
    const reissued = 'http://[fd00::32]:9469/i/inbox#invite=' + 'c'.repeat(32)
    assert.equal(view.find({ label: '一次性邀请链接' }).props.code, reissued)
    await view.press({ text: '返回列表' })
    assert.equal(view.find({ label: '一次性邀请链接' }).props.code, reissued)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('save the unread dot and desktop notification switches independently', async () => {
  const notifications = { unreadDot: true, desktop: true }
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'set_notification') {
          notifications[data.key] = data.enabled
          return {}
        }
        assert.equal(op, 'snapshot')
        return {
          boxes: [{ name: 'inbox' }],
          friends: [],
          grants: [],
          messages: [],
          interfaces: [],
          notifications: { ...notifications },
          service: { online: false },
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: 'Mailbox settings' })
    await view.press({ type: 'ListItem', text: /Notifications\s*Collapsed/ })
    const dot = { label: 'Show unread dot in status bar' }
    const desktop = { label: 'Show desktop notifications for new messages' }
    assert.equal(view.find(dot).props.checked, true)
    await view.toggle(desktop)
    assert.deepEqual(notifications, { unreadDot: true, desktop: false })
    await view.toggle(dot)
    await view.toggle(desktop)
    assert.equal(view.find(dot).props.checked, false)
    assert.equal(view.find(desktop).props.checked, true)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('export data and confirm the intended scope before clearing history or friends', async () => {
  const calls = []
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'snapshot')
          return {
            boxes: [{ name: 'inbox' }, { name: 'work' }],
            grants: [],
            friends: [],
            messages: [],
            interfaces: [],
            service: { online: false },
          }
        calls.push({ op, ...data })
        if (op === 'export_data') return { path: '/tmp/Downloads/Pigeon.json' }
        assert.equal(op, 'clear_data')
        return {}
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: 'Mailbox settings' })
    await view.press({ type: 'ListItem', text: /Data management\s*Collapsed/ })
    await view.press({ text: 'Export as JSON' })
    assert.equal(calls[0]?.op, 'export_data')
    assert.equal(view.find({ label: 'Exported file' }).props.code, '/tmp/Downloads/Pigeon.json')
    await view.press({ text: 'Clear all data (including friends)' })
    await view.press({ text: 'Cancel' })
    assert.equal(calls.length, 1)
    await view.press({ text: 'Clear history (keep friends)' })
    await view.press({ text: 'Confirm clearing' })
    await view.select({ label: 'Data scope' }, 'all')
    await view.press({ text: 'Clear all data (including friends)' })
    assert.ok(view.find({ type: 'Callout' }).props.title.includes('All mailboxes'))
    await view.press({ text: 'Confirm clearing' })
    assert.deepEqual(calls, [
      { op: 'export_data', scope: 'mailbox', box: 'inbox' },
      { op: 'clear_data', scope: 'mailbox', box: 'inbox', mode: 'history' },
      { op: 'clear_data', scope: 'all', box: 'inbox', mode: 'everything' },
    ])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('manage sent invitations from Friends after reopening the panel', async () => {
  const endpoint = { ip: '10.0.0.4', origin: 'http://10.0.0.4:9469', protocol: 'http' }
  const grants = [
    { id: 'ip:10.0.0.5', note: 'IP visitor' },
    { id: 'paired', note: 'Jules' },
  ]
  let code = 'a'.repeat(32)
  let online = true
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        const grant = grants.find((r) => r.id === 'issued')
        const link = () => ({
          id: 'issued',
          code,
          invite_tag: grant.invite_tag,
          origin: grant.link_origin,
        })
        switch (op) {
          case 'snapshot':
            return {
              boxes: [{ name: 'inbox' }],
              grants,
              messages: [],
              friends: [{ id: 'paired', name: 'Jules' }],
              interfaces: [],
              service: {
                online,
                primary: endpoint.ip,
                preferredProtocol: 'http',
                endpoints: online ? [endpoint] : [],
              },
            }
          case 'invite':
            grants.push({
              ...data,
              id: 'issued',
              used: 0,
              unpaired_invitation: 1,
              link_saved: 1,
              link_origin: data.origin,
              invite_tag: 'first',
            })
            return { id: 'issued', code, invite_tag: 'first' }
          case 'read_invite':
            return link()
          case 'access':
            Object.assign(grant, data)
            return {}
          case 'reissue_invite':
            code = 'b'.repeat(32)
            grant.invite_tag = 'replacement'
            return link()
          case 'delete_invitation':
            assert.deepEqual(data, { box: 'inbox', id: 'issued', invite_tag: 'replacement' })
            grants.splice(grants.indexOf(grant), 1)
            return {}
          default:
            throw Error(op)
        }
      },
    },
  })
  let view = await mount(panel, { host })
  try {
    await view.press({ text: 'Create invitation' })
    await view.type({ label: 'Private note' }, 'Design')
    await view.press({ text: 'Generate invitation link' })
    assert.ok(view.find({ label: 'Sent invitations' }))
    assert.ok(view.find({ label: 'Design' }))
    assert.ok(!view.find({ label: 'IP visitor' }))
  } finally {
    await view.unmount()
  }
  online = false
  view = await mount(panel, { host })
  try {
    await view.press({ label: 'Design' })
    await view.press({ text: 'Show invitation link' })
    const url = () => view.find({ label: 'One-time invitation link' }).props.code
    assert.equal(url(), endpoint.origin + '/i/inbox#invite=' + code)
    assert.ok(view.find({ text: 'Regenerate invitation link' }).disabled)
    online = true
    await view.type({ label: 'Private note' }, 'Design team', { replace: true })
    await view.press({ text: 'Save invitation' })
    await view.press({ label: 'Design team' })
    await view.press({ text: 'Regenerate invitation link' })
    assert.equal(url(), endpoint.origin + '/i/inbox#invite=' + 'b'.repeat(32))
    await view.press({ text: 'Delete invitation' })
    await view.press({ text: 'Cancel deletion' })
    assert.equal(grants.length, 3)
    await view.press({ text: 'Delete invitation' })
    await view.press({ text: 'Confirm deletion' })
    assert.ok(!view.find({ label: 'Design team' }))
    assert.ok(view.find({ label: 'Jules' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('set a dedicated destination in friend permissions and switch back to the named mailbox default', async () => {
  const grant = { id: 'jules', note: 'Jules', trusted: 1, auto: 1, quota: 10, used: 0 }
  const box = { name: 'inbox', target: JSON.stringify({ kind: 'bot', id: 'atlas' }) }
  const host = mockHost({
    requests: {
      pigeon({ op, data }) {
        if (op === 'targets')
          return {
            agents: [{ value: 'codex', label: 'Codex' }],
            workspaces: [{ value: 'docs', label: 'Docs' }],
            bots: [{ value: 'atlas', label: 'Atlas' }],
            sessions: [],
          }
        if (op === 'botChats') return []
        if (op === 'access') {
          assert.equal(data.id, grant.id)
          grant.auto = Number(data.auto)
          grant.route_target = data.target && JSON.stringify(data.target)
          return {}
        }
        assert.equal(op, 'snapshot')
        return {
          boxes: [box],
          grants: [grant],
          messages: [],
          friends: [{ id: grant.id, name: 'Jules' }],
          topics: [],
          chat: [],
          service: { online: false },
          interfaces: [],
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: 'Jules' })
    await view.press({ text: 'Friend permissions' })
    const picker = { label: 'Handling for this sender' }
    assert.equal(view.find(picker).props.value, 'inherit')
    assert.ok(
      view.find(picker).props.options.some((o) => o.label === 'Follow mailbox (Orca Bot · Atlas)'),
    )
    await view.select(picker, 'new')
    await view.select({ label: 'Agent' }, 'codex')
    await view.select({ label: 'Workspace' }, 'docs')
    await view.press({ text: 'Save source permissions' })
    assert.deepEqual(JSON.parse(grant.route_target), {
      kind: 'new',
      agent: 'codex',
      workspace: 'docs',
    })
    await view.press({ text: 'Friend permissions' })
    assert.equal(view.find(picker).props.value, 'new')
    assert.equal(view.find({ label: 'Workspace' }).props.value, 'docs')
    await view.select(picker, 'inherit')
    await view.press({ text: 'Save source permissions' })
    assert.equal(grant.auto, 1)
    assert.equal(grant.route_target, null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('manage a source from the list, including search and cancelling a deletion', async () => {
  let rows = []
  const calls = []
  const host = mockHost({
    storage: { language: 'zh-CN' },
    requests: {
      pigeon({ op, data }) {
        if (op === 'snapshot')
          return {
            boxes: [{ name: 'inbox', guests: 1 }],
            service: { online: false },
            grants: rows,
            messages: [],
            interfaces: [],
          }
        calls.push(op)
        assert.equal(data.box, 'inbox')
        switch (op) {
          case 'add_ip':
            rows = [{ ...data, id: 'ip:' + data.ip, used: 0, inherits_quota: 1 }]
            break
          case 'access':
            assert.equal(data.id, rows[0].id)
            rows = [{ ...rows[0], ...data }]
            break
          case 'delete_source':
            assert.equal(data.id, rows[0].id)
            rows = []
            break
          default:
            throw Error(op)
        }
        return {}
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: '信箱设置' })
    await view.press({ type: 'ListItem', text: /邀请与访问来源\s*已收起/ })
    await view.press({ text: '新增来源' })
    assert.ok(view.find({ label: '此来源的接待方式' }).disabled)
    await view.type({ label: 'IP 地址' }, '10.0.0.12')
    await view.type({ label: '私人备注' }, '测试来源')
    await view.press({ text: '添加 IP 来源' })
    await view.type({ label: '搜索来源' }, '0.0.12')
    await view.press({ label: '测试来源' })
    await view.type({ label: '私人备注' }, '已编辑', { replace: true })
    await view.toggle({ label: '信任此来源' })
    await view.press({ text: '保存来源权限' })
    assert.ok(rows[0].trusted)
    await view.press({ label: '已编辑' })
    const actions = view.find({ type: 'Row', text: /保存来源权限\s*删除来源/ })
    assert.ok(actions?.props.wrap)
    await view.press({ text: '删除来源' })
    await view.press({ text: '取消删除' })
    assert.equal(rows.length, 1)
    await view.press({ text: '删除来源' })
    await view.press({ text: '确认删除' })
    assert.deepEqual(calls, ['add_ip', 'access', 'delete_source'])
    assert.equal(rows.length, 0)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('start receiving from the inbox and stop from any tab', async () => {
  const listener = { address: '127.0.0.1:9469', keep: true, autoStart: false }
  const calls = []
  let online = false
  const host = mockHost({
    storage: { language: 'zh-CN' },
    requests: {
      pigeon({ op, data }) {
        if (op === 'snapshot') {
          return {
            boxes: [{ name: 'inbox', guests: 1 }],
            messages: [],
            grants: [],
            service: {
              online,
              primary: '127.0.0.1',
              endpoints: online
                ? [{ ip: '127.0.0.1', origin: 'https://127.0.0.1:9469', cert: '/tmp/cert.pem' }]
                : [],
            },
            interfaces: [{ value: '127.0.0.1', label: 'lo0 · IPv4 · 127.0.0.1' }],
            listener,
          }
        }
        calls.push({ op, data })
        online = op === 'start'
        return {}
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ text: '好友' })
    assert.ok(view.find({ text: '启用收件服务' }))
    await view.press({ text: '收件' })
    await view.press({ text: '启用收件服务' })
    assert.deepEqual(calls, [{ op: 'start', data: listener }])
    assert.ok(view.find({ text: '收件中' }))
    await view.press({ text: '好友' })
    await view.press({ text: '停止收件服务' })
    assert.deepEqual(calls[1], { op: 'stop', data: {} })
    assert.ok(view.find({ text: '启用收件服务' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('save visitor limits and route to a model or Bot from the mailbox settings', async () => {
  const box = { name: 'inbox', guests: 1, guest_quota: 2, target: null }
  const saved = []
  const host = mockHost({
    storage: { language: 'zh-CN' },
    requests: {
      pigeon({ op, data }) {
        switch (op) {
          case 'snapshot':
            return {
              boxes: [box],
              messages: [],
              grants: [],
              service: { online: false },
              interfaces: [{ value: '127.0.0.1', label: 'lo0 · IPv4 · 127.0.0.1' }],
            }
          case 'targets':
            return {
              agents: [{ value: 'codex', label: 'Codex' }],
              workspaces: [{ value: 'demo', label: '/tmp/demo' }],
              bots: [{ value: 'atlas', label: 'Atlas' }],
              sessions: [],
            }
          case 'botChats':
            assert.equal(data.id, 'atlas')
            return [{ value: 'support', label: 'Support' }]
          case 'box':
            saved.push(data)
            Object.assign(box, {
              guests: Number(data.guests),
              guest_quota: data.guestQuota ?? box.guest_quota,
              target: JSON.stringify(data.target),
            })
            return {}
          default:
            throw new Error(op)
        }
      },
    },
  })
  const view = await mount(panel, { host })
  try {
    await view.press({ label: '信箱设置' })
    const limit = { label: '每个 IP 的累计额度（-1 为不限）' }
    await view.type(limit, '7', { replace: true })
    await view.select({ label: '接待方式' }, 'new')
    await view.select({ label: 'Agent' }, 'codex')
    await view.select({ label: '工作目录' }, 'demo')
    await view.type({ label: '接待模型' }, 'model-a')
    await view.press({ text: '保存信箱设置' })
    assert.deepEqual(saved[0], {
      box: 'inbox',
      guests: true,
      guestQuota: 7,
      target: { kind: 'new', agent: 'codex', workspace: 'demo', model: 'model-a' },
    })
    await view.select({ label: '未持凭证的请求' }, 'deny')
    await view.select({ label: '接待方式' }, 'bot')
    await view.select({ label: '接待 Bot' }, 'atlas')
    await view.select({ label: 'Bot 对话' }, 'support')
    await view.press({ text: '保存信箱设置' })
    assert.deepEqual(saved[1], {
      box: 'inbox',
      guests: false,
      target: { kind: 'bot', id: 'atlas', chat: 'support' },
    })
    await view.select({ label: '未持凭证的请求' }, 'allow')
    await view.select({ label: '接待方式' }, 'manual')
    await view.press({ text: '保存信箱设置' })
    assert.deepEqual(saved[2], { box: 'inbox', guests: true, guestQuota: 7, target: null })
    await view.type(limit, '-1', { replace: true })
    await view.press({ text: '保存信箱设置' })
    assert.equal(saved[3].guestQuota, -1)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})
