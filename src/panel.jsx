import {
  atom,
  read,
  set,
  update,
  plugin,
  Stack,
  Row,
  Box,
  Text,
  Heading,
  Image,
  Button,
  IconButton,
  Badge,
  Toolbar,
  Link,
  Textarea,
  Switch,
  Separator,
  List,
  ListItem,
  EmptyState,
  Callout,
  CodeView,
  Spinner,
} from 'orca'
import { errorText, language, languages, messageTime, msg } from './i18n'
import { ChatMessage, previewText } from './chat-message'
import { ConversationSettings, closeConversationSettings } from './conversation-settings'
import { LabeledInput as Input, LabeledSelect as Select, SmallTitle, UnreadBadge } from './fields'
import { request, prepareRoute, loadRoutes, checkedTarget, Choice, RoutePicker } from './routing'
import { socketAddress, splitAddress } from './network.mjs'
import {
  FriendTopics,
  currentFriendTopic,
  currentChatBefore,
  resetFriendTopic,
} from './friend-topics'

const snapshot = atom(null),
  tab = atom('mailboxView', 'friends', { persist: 'storage' }),
  mailbox = atom('inbox'),
  before = atom(null)
const error = atom(''),
  busy = atom(false)
const config = atom(null),
  listen = atom({ address: '127.0.0.1:9468', keep: false, autoStart: false })
const newName = atom(''),
  folder = atom(''),
  selected = atom(''),
  reply = atom(''),
  replyKey = atom(''),
  threadBefore = atom(null),
  expandedTurns = atom({}),
  override = atom(null)
const source = atom(null),
  share = atom(null),
  sourcePage = atom(0),
  findSource = atom(''),
  invitePage = atom(0),
  findInvite = atom(''),
  boxQuery = atom('')
const shareIp = atom(''),
  shareProtocol = atom(''),
  existingInvite = atom(null)
const sections = atom({})
const dataScope = atom('mailbox'),
  clearMode = atom(null),
  exportedPath = atom(''),
  cleared = atom(false)
const settingsOpen = atom(false),
  addingFriend = atom(false),
  friendId = atom(''),
  friendInvite = atom('')
const names = {
  pending: 'Awaiting claim',
  claimed: 'Claimed',
  queued: 'Queued',
  starting: 'Dispatching',
  running: 'Dispatched',
  done: 'Replied',
  declined: 'Declined',
  review: 'Needs review',
}
const patch = (a, fields) => update(a, (current) => ({ ...current, ...fields }))

function boxDraft(row) {
  return {
    guests: !!row.guests,
    guestQuota: String(row.guest_quota ?? -1),
    target: row.target ? JSON.parse(row.target) : null,
  }
}

let revision = 0
let panelVisible
async function refresh() {
  const seq = ++revision,
    box = read(mailbox)
  const s = await request('snapshot', {
    box,
    byActivity: true,
    activityBefore: read(before),
    thread: read(selected) || null,
    threadBefore: read(threadBefore),
    friend: read(friendId) || null,
    topic: currentFriendTopic(),
    chatBefore: currentChatBefore(),
  })
  if (seq !== revision) return
  if (s.setup) {
    set(snapshot, s)
    return
  }
  if (!read(snapshot)?.boxes && s.listener) set(listen, s.listener)
  const row = s.boxes.find((b) => b.name === box)
  if (!read(config) && row) set(config, boxDraft(row))
  set(snapshot, s)
  if (!panelVisible || !read(panelVisible) || read(settingsOpen) || read(mailbox) !== box) return
  let displayed = []
  if (read(tab) === 'mail' && read(selected) && read(selected) === s.thread?.message.id) {
    displayed = s.thread.entries
  } else if (
    read(tab) === 'friends' &&
    !read(source) &&
    !read(addingFriend) &&
    read(friendId) &&
    read(friendId) === s.chatFriend &&
    currentFriendTopic() &&
    currentFriendTopic() === s.chatTopic
  ) {
    displayed = s.chat || []
  }
  const tickets = displayed.map((entry) => entry.unread_ticket).filter(Boolean)
  if (tickets.length) {
    const result = await request('mark_read', { box, tickets })
    if (result.changed && seq === revision) await refresh()
  }
}

export function setup(ctx) {
  panelVisible = ctx.visible
  const reload = () => {
    if (read(ctx.visible)) return refresh().catch((e) => set(error, e.message))
  }
  ctx.subscriptions.push(plugin.on('pigeon.refresh', reload))
  void refresh().catch((e) => set(error, e.message))
  return () => {
    panelVisible = null
    revision++
  }
}

async function act(fn) {
  if (read(busy)) return
  set(busy, true)
  set(error, '')
  try {
    await fn()
    await refresh()
  } catch (e) {
    set(error, e.message)
  } finally {
    set(busy, false)
  }
}

function resetMailboxViews() {
  set(before, null)
  set(selected, '')
  set(reply, '')
  set(replyKey, '')
  set(threadBefore, null)
  set(expandedTurns, {})
  set(override, null)
  set(source, null)
  set(share, null)
  set(sourcePage, 0)
  set(invitePage, 0)
  set(findInvite, '')
  set(existingInvite, null)
  set(findSource, '')
  set(boxQuery, '')
  set(friendId, '')
  resetFriendTopic()
  set(addingFriend, false)
  set(friendInvite, '')
}

function chooseBox(name) {
  set(mailbox, name)
  set(config, null)
  set(dataScope, 'mailbox')
  set(clearMode, null)
  set(exportedPath, '')
  set(cleared, false)
  resetMailboxViews()
  const row = read(snapshot)?.boxes.find((b) => b.name === name)
  if (read(snapshot))
    patch(snapshot, { messages: [], grants: [], topics: [], chat: [], friends: [], thread: null })
  if (row) {
    const draft = boxDraft(row)
    set(config, draft)
    if (read(settingsOpen) && draft.target) void prepareRoute(draft.target)
  }
}

function changeTab(value) {
  set(tab, value)
  set(error, '')
}

function quotaValue(value) {
  if (
    !/^-?\d+$/.test(String(value).trim()) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < -1
  )
    throw Error('Enter a whole number for the limit. Use -1 for unlimited.')
  return Number(value)
}
function expiry(s) {
  if (!s.trim()) return 0
  const t = Date.parse(s + 'T23:59:59Z')
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(s) ||
    !Number.isFinite(t) ||
    new Date(t).toISOString().slice(0, 10) !== s
  )
    throw Error('Enter a valid date in YYYY-MM-DD format.')
  return Math.floor(t / 1000)
}

function Section({ title, defaultOpen = false, onCollapse, children }) {
  const open = read(sections)[title] ?? defaultOpen
  return (
    <Stack gap="sm">
      <List label={msg(title)}>
        <ListItem
          icon={open ? 'expand' : 'next'}
          onPress={() => {
            patch(sections, { [title]: !open })
            if (open) onCollapse?.()
          }}
        >
          <Row justify="between" align="center" gap="sm">
            <SmallTitle>{msg(title)}</SmallTitle>
            <Text size="xs" muted>
              {msg(open ? 'Expanded' : 'Collapsed')}
            </Text>
          </Row>
        </ListItem>
      </List>
      {open && children}
    </Stack>
  )
}

function MailboxData({ box }) {
  const scope = read(dataScope),
    mode = read(clearMode)
  const scopeLabel = scope === 'all' ? msg('All mailboxes') : msg('Mailbox “{box}”', { box })
  const data = { scope, box }
  return (
    <Section title="Data management" onCollapse={() => set(clearMode, null)}>
      <Stack gap="sm">
        <Select
          label={msg('Data scope')}
          value={scope}
          disabled={read(busy)}
          options={[
            { value: 'mailbox', label: msg('Mailbox “{box}”', { box }) },
            { value: 'all', label: msg('All mailboxes') },
          ]}
          onChange={(v) => {
            set(dataScope, v)
            set(clearMode, null)
            set(exportedPath, '')
            set(cleared, false)
          }}
        />
        <Button
          variant="outline"
          icon="download"
          disabled={read(busy)}
          onPress={() =>
            act(async () => {
              const result = await request('export_data', data, 120000)
              if (box === read(mailbox) && scope === read(dataScope)) set(exportedPath, result.path)
            })
          }
        >
          {msg('Export as JSON')}
        </Button>
        <Text muted size="xs">
          {msg(
            'Saves conversations, friends and access settings to Downloads. Invitation codes and credentials are excluded.',
          )}
        </Text>
        {!!read(exportedPath) && (
          <CodeView label={msg('Exported file')} code={read(exportedPath)} wrap />
        )}
        <Separator />
        {mode ? (
          <Callout tone="warning" title={msg('Clear data for {scope}?', { scope: scopeLabel })}>
            <Text>
              {msg(
                mode === 'history'
                  ? 'Delete messages, replies, topics, queued deliveries and receipts. Keep friends, invitations, permissions and used quotas.'
                  : 'Delete all messages, topics, friends, invitations and access sources. Existing credentials and receipts will stop working.',
              )}
            </Text>
            <Text muted size="xs">
              {msg(
                'Clearing is permanent on this device. Mailbox and receiving settings are kept. Agents already launched in Orca may continue.',
              )}
            </Text>
            <Row wrap gap="sm">
              <Button
                tone="danger"
                disabled={read(busy)}
                onPress={() =>
                  act(async () => {
                    await request('clear_data', { ...data, mode }, 120000)
                    if (box !== read(mailbox) || scope !== read(dataScope)) return
                    resetMailboxViews()
                    set(clearMode, null)
                    set(cleared, true)
                  })
                }
              >
                {msg('Confirm clearing')}
              </Button>
              <Button variant="ghost" disabled={read(busy)} onPress={() => set(clearMode, null)}>
                {msg('Cancel')}
              </Button>
            </Row>
          </Callout>
        ) : (
          <Stack gap="xs">
            <Row wrap gap="sm">
              <Button
                variant="outline"
                disabled={read(busy)}
                onPress={() => {
                  set(cleared, false)
                  set(clearMode, 'history')
                }}
              >
                {msg('Clear history (keep friends)')}
              </Button>
              <Button
                variant="outline"
                tone="danger"
                disabled={read(busy)}
                onPress={() => {
                  set(cleared, false)
                  set(clearMode, 'everything')
                }}
              >
                {msg('Clear all data (including friends)')}
              </Button>
            </Row>
            {read(cleared) && (
              <Text muted size="xs">
                {msg('Cleared data for {scope}.', { scope: scopeLabel })}
              </Text>
            )}
          </Stack>
        )}
      </Stack>
    </Section>
  )
}

function Settings({ s }) {
  const c = read(config),
    l = read(listen),
    box = read(mailbox),
    online = s.service.online
  if (!c) return <Spinner label={msg('Loading mailbox settings')} />
  return (
    <Stack gap="md">
      <SmallTitle>{msg('Guest requests')}</SmallTitle>
      <Select
        label={msg('Requests without a credential')}
        value={c.guests ? 'allow' : 'deny'}
        options={[
          { value: 'allow', label: msg('Allow up to the per-IP limit') },
          { value: 'deny', label: msg('Require a credential') },
        ]}
        onChange={(v) => patch(config, { guests: v === 'allow' })}
      />
      {c.guests && (
        <Stack gap="xs">
          <Input
            label={msg('Lifetime limit per IP (-1 for unlimited)')}
            value={c.guestQuota}
            onChange={(guestQuota) => patch(config, { guestQuota })}
          />
          <Text size="xs" muted>
            {msg(
              'Each mailbox counts requests separately. You can claim requests from untrusted senders.',
            )}
          </Text>
        </Stack>
      )}
      <Separator />
      <SmallTitle>{msg('Default routing')}</SmallTitle>
      <RoutePicker value={c.target} change={(target) => patch(config, { target })} />
      <Button
        disabled={read(busy)}
        onPress={() =>
          act(async () => {
            await request('box', {
              box,
              guests: c.guests,
              ...(c.guests && { guestQuota: quotaValue(c.guestQuota) }),
              target: checkedTarget(c.target),
            })
            set(config, null)
          })
        }
      >
        {msg('Save mailbox settings')}
      </Button>
      <Separator />
      <Section title="Receiving service" defaultOpen={!online}>
        <Stack gap="sm">
          <Select
            label={msg('Network interface')}
            value={splitAddress(l.address).ip}
            options={interfaceLabels(s.interfaces)}
            disabled={online}
            onChange={(ip) =>
              patch(listen, { address: socketAddress(ip, splitAddress(l.address).port || '9468') })
            }
          />
          <Input
            label={msg('Listen address and port')}
            value={l.address}
            disabled={online}
            onChange={(address) => patch(listen, { address })}
          />
          <Switch
            label={msg('Keep receiving after Orca exits')}
            checked={l.keep}
            disabled={online}
            onChange={(keep) => patch(listen, { keep })}
          />
          <Switch
            label={msg('Start receiving when the plugin is enabled')}
            checked={l.autoStart}
            disabled={online}
            onChange={(autoStart) => patch(listen, { autoStart })}
          />
          {online && (
            <Text muted size="xs">
              {s.service.cert}
            </Text>
          )}
        </Stack>
      </Section>
      <Section title="Add a workspace">
        <Stack gap="sm">
          <Input
            label={msg('Local folder')}
            placeholder={msg('Absolute path')}
            value={read(folder)}
            onChange={(v) => set(folder, v)}
          />
          <Button
            variant="outline"
            disabled={!read(folder).trim() || read(busy)}
            onPress={() =>
              act(async () => {
                await request('folder', { path: read(folder).trim() })
                await loadRoutes(true)
                set(folder, '')
              })
            }
          >
            {msg('Add to Orca')}
          </Button>
        </Stack>
      </Section>
      <Section title="New mailbox">
        <Stack gap="sm">
          <Input
            label={msg('Mailbox name')}
            placeholder={msg('e.g. design-review')}
            value={read(newName)}
            onChange={(v) => set(newName, v)}
          />
          <Button
            variant="outline"
            disabled={!read(newName).trim() || read(busy)}
            onPress={() =>
              act(async () => {
                const name = read(newName).trim()
                if (s.boxes.some((b) => b.name === name))
                  throw Error('A mailbox with this name already exists.')
                await request('box', { box: name, guests: true, target: null })
                chooseBox(name)
                set(newName, '')
              })
            }
          >
            {msg('Create mailbox')}
          </Button>
        </Stack>
      </Section>
      <MailboxData box={box} />
    </Stack>
  )
}

function mailStatus(message) {
  return msg(
    message.status === 'done' && message.last_author === 'sender'
      ? 'Awaiting your reply'
      : names[message.status],
  )
}

function senderName(message) {
  return message.note || message.sender.replace(/^ip:/, '')
}

function Mail({ s }) {
  const rows = s.messages,
    thread = s.thread?.message.id === read(selected) ? s.thread : null,
    m = thread?.message
  if (read(selected) && !thread) return <Spinner label={msg('Loading conversation…')} />
  if (m) {
    const peer = senderName(m)
    const ownerActions = ['pending', 'claimed', 'review'].includes(m.status)
    const followup = thread.followupJob
    const dispatch = followup || m
    const latest = thread.entries.at(-1)
    const canDelegateTurn =
      m.status === 'done' &&
      read(threadBefore) === null &&
      latest?.author === 'sender' &&
      latest.seq > 0 &&
      (followup?.turn !== latest.seq || followup.status === 'review')
    const action = (op, fields = {}) =>
      act(async () => {
        await request(op, { id: m.id, ...fields })
      })
    const send = () =>
      act(async () => {
        const body = read(reply)
        if (m.status === 'done') {
          const key = read(replyKey) || (await request('newMessageKey'))
          if (read(selected) !== m.id || read(reply) !== body) return
          set(replyKey, key)
          await request('follow_up', { box: m.box, id: m.id, body, key })
        } else {
          await request('reply', { id: m.id, answer: body })
        }
        if (read(selected) === m.id) {
          if (read(reply) === body) set(reply, '')
          set(replyKey, '')
          set(threadBefore, null)
        }
      })
    return (
      <Stack gap="md">
        <Button
          variant="ghost"
          onPress={() => {
            closeConversationSettings()
            set(selected, '')
          }}
        >
          {msg('Back to inbox')}
        </Button>
        <Row justify="between">
          <Heading level={3}>{m.topic_title || peer}</Heading>
          <Badge>{mailStatus(m)}</Badge>
        </Row>
        <Text muted size="xs">
          {msg(
            m.sender.startsWith('ip:')
              ? 'Received by IP without a credential'
              : 'Received with an invitation credential',
          )}
        </Text>
        <ConversationSettings
          address={{ box: m.box, thread: m.id }}
          settings={thread.settings}
          dispatched={dispatch.target && {
            target: JSON.parse(dispatch.target),
            context: followup ? followup.context : thread.dispatchedContext,
          }}
          act={act}
        />
        {(thread.hasOlder || read(threadBefore) !== null) && (
          <Row wrap gap="sm">
            {thread.hasOlder && (
              <Button
                size="sm"
                variant="ghost"
                onPress={() => act(() => set(threadBefore, thread.entries[0].seq))}
              >
                {msg('Older messages')}
              </Button>
            )}
            {read(threadBefore) !== null && (
              <Button size="sm" variant="ghost" onPress={() => act(() => set(threadBefore, null))}>
                {msg('Latest messages')}
              </Button>
            )}
          </Row>
        )}
        {thread.entries.map((entry) => (
          <ChatMessage
            key={String(entry.seq)}
            own={entry.author === 'owner'}
            peer={peer}
            body={entry.body}
            created={entry.created}
            expanded={read(expandedTurns)[entry.seq]}
            onToggle={() => patch(expandedTurns, { [entry.seq]: !read(expandedTurns)[entry.seq] })}
          />
        ))}
        {m.status === 'review' && m.answer && <Text muted>{errorText(m.answer)}</Text>}
        {followup && followup.status !== 'done' && <Text muted>{msg(names[followup.status])}</Text>}
        {followup?.error && <Text muted>{errorText(followup.error)}</Text>}
        {followup?.status === 'review' && (
          <Button variant="ghost" size="sm" onPress={() => action('close_followup', { id: followup.id })}>
            {msg('Close this attempt')}
          </Button>
        )}
        {dispatch.tracking && (
          <Text size="xs" muted>
            {'Orca · ' + dispatch.tracking}
          </Text>
        )}
        {dispatch.tracking && JSON.parse(dispatch.target)?.kind === 'new' && (
          <Button variant="outline" onPress={() => action('focus', { id: dispatch.tracking })}>
            {msg('Open agent terminal')}
          </Button>
        )}
        {dispatch.status === 'running' && (
          <Button variant="outline" onPress={() => action('inspect_run', { id: dispatch.id })}>
            {msg('Review the result')}
          </Button>
        )}
        {(ownerActions || m.status === 'done') && (
          <Stack gap="sm">
            <Separator />
            <Textarea
              label={msg(m.status === 'done' ? 'Continue the conversation' : 'Your reply')}
              rows={3}
              value={read(reply)}
              onChange={(v) => {
                set(reply, v)
                set(replyKey, '')
              }}
            />
            <Row wrap>
              <Button disabled={read(busy) || !read(reply).trim()} onPress={send}>
                {msg(m.status === 'done' ? 'Send message' : 'Reply')}
              </Button>
              {m.status === 'pending' && (
                <Button variant="outline" onPress={() => action('claim')}>
                  {msg('Claim')}
                </Button>
              )}
              {ownerActions && (
                <Button variant="ghost" onPress={() => action('decline', { answer: read(reply) })}>
                  {msg('Decline')}
                </Button>
              )}
            </Row>
            {(ownerActions || canDelegateTurn) && (
              <Section title="Send to Orca">
                <Stack gap="sm">
                  <RoutePicker
                    value={read(override)}
                    change={(v) => set(override, v)}
                    fallback="Use conversation responder"
                  />
                  <Button
                    variant="outline"
                    onPress={() =>
                      act(async () => {
                        const target = checkedTarget(read(override))
                        if (canDelegateTurn) {
                          await request('dispatch_followup', { box: m.box, thread: m.id, turn: latest.seq, target })
                        } else {
                          await request('dispatch', { id: m.id, target })
                        }
                        set(override, null)
                      })
                    }
                  >
                    {msg('Dispatch request')}
                  </Button>
                </Stack>
              </Section>
            )}
          </Stack>
        )}
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {!rows.length ? (
        <EmptyState
          icon="book"
          title={read(before) ? msg('No older requests') : msg('No requests yet')}
          description={
            s.service.online
              ? msg('Incoming requests will appear here.')
              : msg('Start receiving to accept requests.')
          }
        />
      ) : (
        <List label={msg('Incoming requests')}>
          {rows.map((m) => (
            <ListItem
              key={m.id}
              icon="file-text"
              title={[senderName(m), m.topic_title].filter(Boolean).join(' · ').slice(0, 160)}
              description={
                (m.last_author === 'owner' ? msg('Me') + ' · ' : '') +
                previewText(m.preview ?? m.body, 88)
              }
              onPress={() =>
                act(() => {
                  set(selected, m.id)
                  set(reply, '')
                  set(replyKey, '')
                  set(threadBefore, null)
                  set(expandedTurns, {})
                  set(override, null)
                  closeConversationSettings()
                })
              }
            >
              <Row gap="sm">
                <UnreadBadge count={m.unread} />
                <Text muted size="xs">
                  {mailStatus(m)}
                </Text>
                <Text muted size="xs">
                  {m.turn_count > 1
                    ? msg('{count} messages', { count: m.turn_count })
                    : msg('1 message')}
                </Text>
                {m.last_time !== null && (m.last_time ?? m.created) != null && (
                  <Text muted size="xs">
                    {messageTime(m.last_time ?? m.created)}
                  </Text>
                )}
              </Row>
            </ListItem>
          ))}
        </List>
      )}
      <Row>
        {read(before) && (
          <Button variant="ghost" onPress={() => act(() => set(before, null))}>
            {msg('Latest requests')}
          </Button>
        )}
        {rows.length === 20 && (
          <Button
            variant="ghost"
            onPress={() =>
              act(() => {
                const last = rows[rows.length - 1]
                set(before, { time: last.last_time ?? last.created, seq: last.seq })
              })
            }
          >
            {msg('Older requests')}
          </Button>
        )}
      </Row>
    </Stack>
  )
}

function AccessFields({ form, change, inherit = false }) {
  return (
    <Stack gap="sm">
      <Input label={msg('Private note')} value={form.note} onChange={(note) => change({ note })} />
      {inherit && (
        <Switch
          label={msg('Use the mailbox per-IP limit')}
          checked={form.inheritQuota}
          onChange={(inheritQuota) => change({ inheritQuota })}
        />
      )}
      {!form.inheritQuota && (
        <Input
          label={msg('Request limit (-1 for unlimited)')}
          value={form.quota}
          onChange={(quota) => change({ quota })}
        />
      )}
      <Input
        label={msg('Expiration date')}
        placeholder={msg('YYYY-MM-DD, or leave blank for no expiration')}
        value={form.expires}
        onChange={(expires) => change({ expires })}
      />
    </Stack>
  )
}

function selectedIp(service) {
  return read(shareIp) || service.preferred || service.primary
}

function interfaceLabels(options) {
  return options.map((option) => ({
    ...option,
    label: option.label.replace(/（仅本机）$/, () => msg(' (this device only)')),
  }))
}

function selectedEndpoint(service) {
  const protocol = selectedProtocol(service)
  return service.endpoints?.find(
    (e) => e.ip === selectedIp(service) && (e.protocol || 'https') === protocol,
  )
}

function selectedProtocol(service) {
  return read(shareProtocol) || service.preferredProtocol || 'http'
}

function ShareNetwork({ s, showLinks = true }) {
  const { service } = s
  if (!service.online)
    return (
      <Text muted size="xs">
        {msg('Start receiving to choose a sharing interface.')}
      </Text>
    )
  const ip = selectedIp(service),
    protocol = selectedProtocol(service),
    active = selectedEndpoint(service),
    secure = service.endpoints?.find((e) => e.ip === ip && e.origin.startsWith('https://'))
  const choose = (ip, protocol) => {
    set(shareIp, ip)
    set(shareProtocol, protocol)
    if (service.endpoints.some((e) => e.ip === ip && (e.protocol || 'https') === protocol))
      void act(() => request('shareAddress', { ip, protocol }))
  }
  return (
    <Stack gap="sm">
      <Select
        label={msg('Sharing interface')}
        value={ip}
        options={interfaceLabels(s.interfaces)}
        onChange={(value) => choose(value, protocol)}
      />
      <Select
        label={msg('Sharing protocol')}
        value={protocol}
        options={[
          { value: 'http', label: msg('LAN HTTP (no certificate)') },
          { value: 'https', label: 'HTTPS' },
        ]}
        onChange={(v) => choose(ip, v)}
      />
      {protocol === 'http' && (
        <Text muted size="xs">
          {msg('HTTP sends credentials and messages in plain text. Use it on a trusted LAN.')}
        </Text>
      )}
      {!active ? (
        <Button
          variant="outline"
          disabled={read(busy) || !s.interfaces.some((o) => o.value === ip)}
          onPress={() => act(() => request('shareAddress', { ip, protocol }))}
        >
          {msg('Receive at this address')}
        </Button>
      ) : (
        <Stack gap="sm">
          {(ip === '::1' || ip.startsWith('127.')) && (
            <Text muted size="xs">
              {msg(
                'Only this device can reach this address. Choose a LAN address to share with a colleague.',
              )}
            </Text>
          )}
          {showLinks && (
            <Stack gap="sm">
              <CodeView
                label={msg('User guide URL')}
                code={active.origin + '/i/' + read(mailbox)}
                wrap
              />
              <CodeView
                label={msg('Request URL (POST)')}
                code={active.origin + '/v1/inboxes/' + read(mailbox) + '/requests'}
                wrap
              />
              <CodeView
                label={msg('OpenAPI specification')}
                code={active.origin + '/openapi.json'}
                wrap
              />
              {(s.a2aOrigin || secure) && (
                <CodeView
                  label={msg('A2A Agent Card URL')}
                  code={
                    (s.a2aOrigin || secure.origin) + '/a2a/' + read(mailbox) + '/agent-card.json'
                  }
                  wrap
                />
              )}
            </Stack>
          )}
          {showLinks && active.cert && (
            <Section title="HTTPS certificate for this address">
              <CodeView code={active.cert} label={msg('Certificate file')} wrap />
            </Section>
          )}
          {showLinks && (ip !== service.primary || protocol === 'http') && (
            <Button
              variant="ghost"
              disabled={read(busy)}
              onPress={() =>
                act(async () => {
                  await request('unshareAddress', { ip, protocol })
                  set(shareIp, '')
                  set(shareProtocol, '')
                })
              }
            >
              {msg('Stop receiving at this address')}
            </Button>
          )}
        </Stack>
      )}
    </Stack>
  )
}

function savedMailboxTarget() {
  const box = read(snapshot)?.boxes?.find((b) => b.name === read(mailbox))
  return box?.target ? JSON.parse(box.target) : null
}

function newSource(kind) {
  const mailboxTarget = savedMailboxTarget()
  if (mailboxTarget) void prepareRoute(mailboxTarget)
  set(source, {
    kind,
    ip: '',
    note: '',
    quota: '-1',
    expires: '',
    trusted: kind === 'invite',
    route: kind === 'invite' ? { kind: 'inherit' } : null,
    blocked: false,
    inheritQuota: kind === 'ip',
  })
}

function editSource(row, invitation = false) {
  const custom = row.route_target ? JSON.parse(row.route_target) : null
  const mailboxTarget = savedMailboxTarget()
  if (mailboxTarget) void prepareRoute(mailboxTarget)
  if (custom) void prepareRoute(custom)
  set(source, {
    ...row,
    invitation,
    kind: row.id.startsWith('ip:') ? 'ip' : 'invite',
    quota: String(row.quota),
    expires: row.expires ? new Date(row.expires * 1000).toISOString().slice(0, 10) : '',
    trusted: !!row.trusted,
    route: row.trusted && row.auto ? custom || { kind: 'inherit' } : null,
    blocked: !!row.blocked,
    inheritQuota: !!row.inherits_quota,
  })
}

function sourceStatus(r) {
  if (r.blocked) return msg('Disabled')
  if (r.expires && r.expires <= Date.now() / 1000) return msg('Expired')
  if (r.redeemed && r.invite_tag) return msg('Replacement invite pending')
  if (!r.id.startsWith('ip:') && !r.redeemed) return msg('Invitation pending')
  if (r.unpaired_invitation && r.redeemed) return msg('Credential redeemed')
  return r.trusted ? msg('Trusted') : msg('Guest')
}

function canIssueInvite(row) {
  return row && !row.blocked && (!row.expires || row.expires > Date.now() / 1000)
}

function InviteLink({ s, endpoint, sourceId }) {
  const shown = read(share)
  const origin = shown?.origin || endpoint?.origin
  if (!origin || !shown || shown.box !== read(mailbox) || (sourceId && sourceId !== shown.id))
    return null
  if (shown.id) {
    const row = s.grants.find((r) => r.id === shown.id)
    if (!canIssueInvite(row) || !row.invite_tag || row.invite_tag !== shown.invite_tag) return null
  }
  return (
    <Stack gap="xs">
      <CodeView
        label={msg('One-time invitation link')}
        code={origin + '/i/' + shown.box + (shown.query || '') + '#invite=' + shown.code}
        wrap
      />
      <Text muted size="xs">
        {msg('Keep this address open while your colleague opens the link or accepts the invitation.')}
      </Text>
    </Stack>
  )
}

function Sources({ s, endpoint, invitationsOnly = false }) {
  const form = read(source),
    box = read(mailbox)
  const search = invitationsOnly ? findInvite : findSource
  const pageNumber = invitationsOnly ? invitePage : sourcePage
  if (form) {
    const sharingHint = s.service.online
      ? 'Choose a LAN address your colleague can reach, then click Receive at this address.'
      : 'Click Start receiving on this device so your colleague can open the invitation.'
    const editing = !!form.id,
      isIp = form.kind === 'ip',
      current = editing && !isIp ? s.grants.find((r) => r.id === form.id) : null
    const save = () =>
      act(async () => {
        const data = {
          box,
          note: form.note.trim(),
          ...(form.inheritQuota ? {} : { quota: quotaValue(form.quota) }),
          expires: expiry(form.expires),
          trusted: form.trusted,
          auto: !!form.route,
          target: form.route?.kind === 'inherit' ? null : checkedTarget(form.route),
          blocked: form.blocked,
          inheritQuota: form.inheritQuota,
        }
        if (editing) await request('access', { ...data, id: form.id })
        else if (isIp) await request('add_ip', { ...data, ip: form.ip.trim() })
        else {
          const grant = await request('invite', { ...data, origin: endpoint.origin })
          set(share, { ...grant, box })
        }
        set(source, null)
        if (!editing) set(search, '')
        set(pageNumber, 0)
      })
    return (
      <Stack gap="sm">
        <Row justify="between" align="center">
          <SmallTitle>
            {editing
              ? msg(form.invitation ? 'Manage invitation' : 'Edit source')
              : isIp
                ? msg('Add source')
                : msg('Create invitation')}
          </SmallTitle>
          <Button size="sm" variant="ghost" onPress={() => set(source, null)}>
            {msg('Back to list')}
          </Button>
        </Row>
        {editing ? (
          <Stack gap="xs">
            <Text>{isIp ? form.id.slice(3) : msg('Invitation credential') + ' · ' + form.id}</Text>
            <Text muted size="xs">
              {[
                form.invitation && current && sourceStatus(current),
                msg('Requests sent: {count}', { count: current?.used ?? form.used }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </Stack>
        ) : (
          !invitationsOnly && (
            <Select
              label={msg('Source type')}
              value={form.kind}
              options={[
                { value: 'ip', label: msg('IP address') },
                { value: 'invite', label: msg('Invitation credential') },
              ]}
              onChange={newSource}
            />
          )
        )}
        {editing && !isIp && (
          <Stack gap="xs">
            {current?.link_saved &&
              canIssueInvite(current) &&
              (current.link_origin || endpoint) && (
                <Button
                  variant="outline"
                  icon="link"
                  disabled={read(busy)}
                  onPress={() =>
                    act(async () => {
                      const grant = await request('read_invite', { box, id: form.id })
                      if (read(mailbox) === box) set(share, { ...grant, box })
                    })
                  }
                >
                  {msg('Show invitation link')}
                </Button>
              )}
            <InviteLink s={s} endpoint={endpoint} sourceId={form.id} />
            <Button
              variant="outline"
              icon="refresh"
              disabled={read(busy) || !endpoint || !canIssueInvite(current)}
              onPress={() =>
                act(async () => {
                  const grant = await request('reissue_invite', {
                    box,
                    id: form.id,
                    origin: endpoint.origin,
                  })
                  if (read(source)?.id === form.id) patch(source, { invite_tag: grant.invite_tag })
                  set(share, { ...grant, box })
                })
              }
            >
              {msg('Regenerate invitation link')}
            </Button>
            <Text muted size="xs">
              {!canIssueInvite(current)
                ? msg('Enable this source and save a valid expiration date.')
                : !endpoint
                  ? msg(sharingHint)
                  : msg(
                      'The old link expires immediately. Existing credentials work until your colleague redeems the new link.',
                    )}
            </Text>
            {current?.invite_tag && !current.link_saved && canIssueInvite(current) && (
              <Text muted size="xs">
                {msg('This older invitation still works. Regenerate it if you need a copy.')}
              </Text>
            )}
          </Stack>
        )}
        {isIp && !editing && (
          <Input
            label={msg('IP address')}
            placeholder={msg('IPv4 or IPv6')}
            value={form.ip}
            onChange={(ip) => patch(source, { ip })}
          />
        )}
        <AccessFields form={form} change={(f) => patch(source, f)} inherit={isIp} />
        {(editing || isIp) && (
          <Switch
            label={msg('Trust this source')}
            checked={form.trusted}
            onChange={(trusted) => patch(source, { trusted, route: null })}
          />
        )}
        <RoutePicker
          value={form.route}
          mailboxTarget={savedMailboxTarget()}
          disabled={!form.trusted}
          change={(route) => patch(source, { route })}
        />
        {!isIp && (
          <Text muted size="xs">
            {msg(
              'This route applies when the sender accepts the invite in Pigeon or sends its bearer token.',
            )}
          </Text>
        )}
        {(editing || isIp) && (
          <Switch
            label={msg('Disable access')}
            checked={form.blocked}
            onChange={(blocked) => patch(source, { blocked })}
          />
        )}
        {!editing && !isIp && (
          <Text muted size="xs">
            {endpoint ? msg('Invitation address') + ' · ' + endpoint.origin : msg(sharingHint)}
          </Text>
        )}
        <Row gap="md" align="center" wrap>
          <Button
            disabled={read(busy) || (!editing && (isIp ? !form.ip.trim() : !endpoint))}
            onPress={save}
          >
            {editing
              ? msg(form.invitation ? 'Save invitation' : 'Save source permissions')
              : isIp
                ? msg('Add IP source')
                : msg('Generate invitation link')}
          </Button>
          {editing && !form.confirming && (
            <Button
              tone="danger"
              variant="ghost"
              onPress={() => patch(source, { confirming: true })}
            >
              {msg(form.invitation ? 'Delete invitation' : 'Delete source')}
            </Button>
          )}
        </Row>
        {editing && form.confirming && (
          <Callout
            tone="warning"
            title={msg(form.invitation ? 'Delete this invitation?' : 'Delete this source?')}
          >
            <Text>
              {isIp
                ? msg(
                    'This removes the permissions for this IP. Future requests follow the guest policy and count toward the existing limit.',
                  )
                : msg(
                    'The invitation and its credentials will stop working immediately. Earlier requests will stay in the inbox.',
                  )}
            </Text>
            <Row gap="md" align="center" wrap>
              <Button
                tone="danger"
                disabled={read(busy)}
                onPress={() =>
                  act(async () => {
                    if (form.invitation) {
                      await request('delete_invitation', {
                        id: form.id,
                        box,
                        invite_tag: form.invite_tag ?? null,
                      })
                    } else {
                      await request('delete_source', { id: form.id, box })
                    }
                    const shown = read(share)
                    if (shown && (!shown.id || shown.id === form.id)) set(share, null)
                    set(source, null)
                  })
                }
              >
                {msg('Confirm deletion')}
              </Button>
              <Button variant="ghost" onPress={() => patch(source, { confirming: false })}>
                {msg('Cancel deletion')}
              </Button>
            </Row>
          </Callout>
        )}
      </Stack>
    )
  }
  const all = invitationsOnly ? s.grants.filter((r) => r.unpaired_invitation) : s.grants
  const query = read(search).trim().toLowerCase()
  const rows = all.filter((r) => !query || (r.note + ' ' + r.id).toLowerCase().includes(query))
  const page = Math.min(read(pageNumber), Math.max(0, Math.ceil(rows.length / 20) - 1))
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <SmallTitle>
          {invitationsOnly
            ? msg('Sent invitations ({count})', { count: all.length })
            : msg('Access sources')}
        </SmallTitle>
        {!invitationsOnly && (
          <Button size="sm" variant="outline" onPress={() => newSource('ip')}>
            {msg('Add source')}
          </Button>
        )}
      </Row>
      {(invitationsOnly ? all.length > 8 || query : all.length > 0) ? (
        <Input
          label={msg(invitationsOnly ? 'Search invitations' : 'Search sources')}
          placeholder={msg('Note, IP address, or source ID')}
          value={read(search)}
          onChange={(v) => {
            set(search, v)
            set(pageNumber, 0)
          }}
        />
      ) : null}
      {rows.length ? (
        <List label={msg(invitationsOnly ? 'Sent invitations' : 'Source list')}>
          {rows.slice(page * 20, (page + 1) * 20).map((r) => {
            const ip = r.id.startsWith('ip:') ? r.id.slice(3) : null
            const label = r.note || ip || msg('Invite ') + r.id.slice(0, 8)
            return (
              <ListItem
                key={r.id}
                title={label.slice(0, 120)}
                description={[
                  !invitationsOnly &&
                    (ip && r.note ? ip : ip ? msg('IP address') : msg('Invitation credential')),
                  sourceStatus(r),
                  r.used + '/' + (r.quota < 0 ? msg('unlimited') : r.quota),
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => editSource(r, invitationsOnly)}
              />
            )
          })}
        </List>
      ) : (
        <EmptyState
          icon="link"
          title={
            invitationsOnly
              ? msg('No matching invitations')
              : all.length
                ? msg('No matching sources')
                : msg('No access sources yet')
          }
        />
      )}
      {rows.length > 20 && (
        <Row gap="sm">
          <Button variant="ghost" disabled={page === 0} onPress={() => set(pageNumber, page - 1)}>
            {msg('Previous page')}
          </Button>
          <Text muted size="xs">
            {page + 1 + ' / ' + Math.ceil(rows.length / 20)}
          </Text>
          <Button
            variant="ghost"
            disabled={(page + 1) * 20 >= rows.length}
            onPress={() => set(pageNumber, page + 1)}
          >
            {msg('Next page')}
          </Button>
        </Row>
      )}
    </Stack>
  )
}

function Access({ s, invitationsOnly = false }) {
  const box = read(mailbox),
    endpoint = selectedEndpoint(s.service),
    form = read(source),
    link = read(existingInvite)
  if (form)
    return (
      <Stack gap="md">
        <Sources s={s} endpoint={endpoint} invitationsOnly={invitationsOnly} />
        {form.kind === 'invite' && !endpoint && s.service.online && (
          <Stack gap="sm">
            <Separator />
            <SmallTitle>{msg('Sharing address')}</SmallTitle>
            <ShareNetwork s={s} showLinks={false} />
          </Stack>
        )}
      </Stack>
    )
  if (link !== null)
    return (
      <Stack gap="sm">
        <Row justify="between" align="center">
          <SmallTitle>{msg('Change the address on an invitation')}</SmallTitle>
          <Button size="sm" variant="ghost" onPress={() => set(existingInvite, null)}>
            {msg('Back to list')}
          </Button>
        </Row>
        <Input
          label={msg('Existing invitation link')}
          value={link}
          onChange={(v) => set(existingInvite, v)}
        />
        <ShareNetwork s={s} showLinks={false} />
        <Button
          disabled={!endpoint || !link.trim() || read(busy)}
          onPress={() =>
            act(() => {
              const m =
                /^https?:\/\/[^/?#]+\/i\/([A-Za-z0-9_-]+)(\?lang=(?:en|zh|zh-CN))?#invite=([0-9a-f]{32})$/.exec(
                  link.trim(),
                )
              if (!m || m[1] !== box)
                throw Error('Paste the full invitation link for this mailbox.')
              set(share, { query: m[2], code: m[3], box })
              set(existingInvite, null)
            })
          }
        >
          {msg('Use selected interface')}
        </Button>
      </Stack>
    )
  return (
    <Stack gap="md">
      <Stack gap="sm">
        <Row justify="between" align="center">
          <SmallTitle>{msg('Share an invitation')}</SmallTitle>
          <Button size="sm" variant="outline" icon="link" onPress={() => newSource('invite')}>
            {msg('Create invitation')}
          </Button>
        </Row>
        <InviteLink s={s} endpoint={endpoint} />
        <Button size="sm" variant="ghost" onPress={() => set(existingInvite, '')}>
          {msg('Change the address on an invitation')}
        </Button>
      </Stack>
      <Separator />
      <Sources s={s} endpoint={endpoint} />
      <Separator />
      <Section title="Sharing address" defaultOpen>
        <ShareNetwork s={s} />
      </Section>
    </Stack>
  )
}

function Friends({ s }) {
  const box = read(mailbox),
    id = read(friendId)
  const friends = s.friends || [],
    peer = friends.find((p) => p.id === id)
  const displayNames = new Set()
  const sharedNames = new Set()
  for (const friend of friends) {
    if (displayNames.has(friend.name)) sharedNames.add(friend.name)
    displayNames.add(friend.name)
  }
  const openChat = (id) => {
    set(friendId, id)
    resetFriendTopic()
    patch(snapshot, { topics: [], chat: [], chatTopic: null, chatFriend: null })
  }
  if (read(source)) return <Access s={s} invitationsOnly />
  if (read(addingFriend))
    return (
      <Stack gap="sm">
        <Row justify="between" align="center">
          <Heading level={3}>{msg('Add friend')}</Heading>
          <Button variant="ghost" onPress={() => set(addingFriend, false)}>
            {msg('Back to friends')}
          </Button>
        </Row>
        <Input
          label={msg('Colleague’s invitation link')}
          value={read(friendInvite)}
          placeholder={msg('Paste the full URL, including #invite=')}
          onChange={(v) => set(friendInvite, v)}
        />
        <Text muted size="xs">
          {msg(
            'Accepting adds you both as friends. Messages from this friend use this mailbox’s default per-IP limit and wait for you to claim them.',
          )}
        </Text>
        <Text muted size="xs">
          {msg(
            s.service.online
              ? 'Your receiver is running. Share a LAN address the inviter can reach and ask them to keep their receiver running while you accept.'
              : 'To accept, click Start receiving on this device. The inviter also needs to keep their receiver running.',
          )}
        </Text>
        <Button
          icon="link"
          disabled={read(busy) || !s.service.online || !read(friendInvite).trim()}
          onPress={() =>
            act(async () => {
              const p = await request('acceptFriend', { box, link: read(friendInvite) })
              if (read(mailbox) !== box) return
              set(friendInvite, '')
              set(addingFriend, false)
              openChat(p.id)
            })
          }
        >
          {msg('Accept and start chat')}
        </Button>
        {s.service.online && (
          <Section title="Sharing interface">
            <ShareNetwork s={s} showLinks={false} />
          </Section>
        )}
      </Stack>
    )
  if (peer)
    return (
      <FriendTopics
        peer={peer}
        s={s}
        box={box}
        act={act}
        request={request}
        back={() => openChat('')}
        permissions={() => {
          const row = s.grants.find((r) => r.id === id)
          if (row) editSource(row)
        }}
      />
    )
  const hasInvitations = s.grants.some((r) => r.unpaired_invitation)
  return (
    <Stack gap="md">
      <Row gap="sm" wrap>
        <Button size="sm" icon="add" onPress={() => set(addingFriend, true)}>
          {msg('Add friend')}
        </Button>
        <Button size="sm" variant="outline" icon="link" onPress={() => newSource('invite')}>
          {msg('Create invitation')}
        </Button>
      </Row>
      <InviteLink s={s} endpoint={selectedEndpoint(s.service)} />
      {friends.length ? (
        <List label={msg('Friends list')}>
          {friends.map((p) => (
            <ListItem
              key={p.id}
              title={sharedNames.has(p.name) ? p.name + ' · ' + p.id.slice(0, 8) : p.name}
              description={
                p.blocked
                  ? msg('Disabled')
                  : (p.last_body || msg('Start a conversation')).slice(0, 100)
              }
              onPress={() => act(() => openChat(p.id))}
            >
              <UnreadBadge count={p.unread} />
            </ListItem>
          ))}
        </List>
      ) : (
        !hasInvitations && (
          <EmptyState
            icon="link"
            title={msg('No friends yet')}
            description={msg(
              'Invite a colleague or accept their invitation to start a conversation.',
            )}
          />
        )
      )}
      {hasInvitations && <Sources s={s} endpoint={selectedEndpoint(s.service)} invitationsOnly />}
    </Stack>
  )
}

function MailboxNavigation({ view }) {
  return (
    <Toolbar label={msg('Mailbox navigation')} gap="none">
      <Box columns={2} width="100%" border radius="md" padding="xs" gap="none">
        {[
          ['friends', 'Friends'],
          ['mail', 'Inbox'],
        ].map(([value, label]) => (
          <Box
            key={value}
            align="stretch"
            radius="sm"
            background={view === value ? 'muted' : 'none'}
          >
            <Button
              variant="ghost"
              size="sm"
              tooltip={
                view === value ? msg('Current view: {name}', { name: msg(label) }) : undefined
              }
              onPress={() => changeTab(value)}
            >
              {msg(label)}
            </Button>
          </Box>
        ))}
      </Box>
    </Toolbar>
  )
}

function ReceiverSetup({ setup }) {
  const building = setup.state === 'building'
  const downloading = setup.state === 'downloading'
  const failed = setup.state === 'error'
  return (
    <Stack gap="sm">
      <Heading level={3}>{msg('Receiver setup')}</Heading>
      <Text>
        {msg(setup.prebuilt
          ? 'Download the Apple Silicon receiver from the Pigeon GitHub release. Pigeon verifies it and saves it on this Mac for offline use.'
          : 'Pigeon builds its receiver on this Mac. You need Rust with Cargo and Apple’s Command Line Tools. The first build downloads the dependency versions pinned in Cargo.lock.')}
      </Text>
      {!setup.prebuilt && <Link href="https://rustup.rs">{msg('Install Rust and Cargo')}</Link>}
      {failed && (
        <Callout tone="danger" title={msg('Receiver setup failed')}>
          {setup.detail && <Text>{errorText(setup.detail)}</Text>}
        </Callout>
      )}
      {building || downloading ? (
        <Spinner label={msg(downloading ? 'Downloading the receiver…' : 'Building the receiver…')} />
      ) : (
        <Button disabled={read(busy)} onPress={() => act(() => request('setupReceiver'))}>
          {msg(failed ? 'Retry setup' : setup.prebuilt ? 'Download receiver' : 'Set up receiver')}
        </Button>
      )}
    </Stack>
  )
}

export default function Panel() {
  const data = read(snapshot),
    s = data?.setup ? null : data,
    view = read(tab),
    box = read(mailbox)
  return (
    <Box padding="md" gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center">
          <Row gap="xs" align="center">
            <Image src="assets/pigeon.png" alt="" size="xs" fit="contain" />
            <Heading level={2}>{msg('Pigeon mailbox')}</Heading>
            <UnreadBadge count={s?.unread} />
          </Row>
          <Row gap="xs" align="center">
            {s && (
              <Button
                size="sm"
                variant={s.service.online ? 'outline' : 'solid'}
                icon={s.service.online ? 'stop' : 'play'}
                disabled={read(busy)}
                onPress={() =>
                  act(() => (s.service.online ? request('stop') : request('start', read(listen))))
                }
              >
                {s.service.online ? msg('Stop receiving') : msg('Start receiving')}
              </Button>
            )}
            <IconButton
              size="sm"
              variant="ghost"
              icon={read(settingsOpen) ? 'close' : 'settings'}
              label={read(settingsOpen) ? msg('Close settings') : msg('Mailbox settings')}
              onPress={() => {
                set(settingsOpen, !read(settingsOpen))
                set(dataScope, 'mailbox')
                set(exportedPath, '')
                set(cleared, false)
                set(clearMode, null)
                if (s) set(error, '')
                if (read(settingsOpen) && read(config)?.target)
                  void prepareRoute(read(config).target)
              }}
            />
          </Row>
        </Row>
        {s && (
          <Row gap="xs" align="center">
            <Text muted size="xs">
              {s.service.online ? msg('Receiving') : msg('Stopped')}
            </Text>
            {s.boxes.length === 1 && (
              <Text muted size="xs">
                {'· ' + box}
              </Text>
            )}
          </Row>
        )}
      </Stack>
      {read(settingsOpen) && (
        <Stack gap="sm">
          <SmallTitle>{msg('Mailbox settings')}</SmallTitle>
          <Select
            label={msg('Language')}
            value={read(language)}
            options={languages}
            onChange={(value) => {
              set(language, value)
              return request('language', { language: value }).catch((e) => set(error, e.message))
            }}
          />
        </Stack>
      )}
      {read(error) && (
        <Callout tone="danger" title={msg('Couldn’t complete this action')}>
          <Text>{errorText(read(error))}</Text>
          <Button variant="ghost" onPress={() => act(refresh)}>
            {msg('Reload')}
          </Button>
        </Callout>
      )}
      {data?.setup ? (
        <ReceiverSetup setup={data.setup} />
      ) : !s ? (
        !read(error) && <Spinner label={msg('Loading mailbox')} />
      ) : (
        <Stack gap="md">
          {s.boxes.length > 100 && (
            <Input
              label={msg('Filter mailboxes')}
              value={read(boxQuery)}
              onChange={(v) => set(boxQuery, v)}
            />
          )}
          {s.boxes.length > 1 && (
            <Choice
              label={msg('Current mailbox')}
              value={box}
              query={read(boxQuery)}
              options={s.boxes.map((b) => ({ value: b.name, label: b.name }))}
              onChange={(name) => act(() => chooseBox(name))}
            />
          )}
          {read(settingsOpen) ? (
            <Stack gap="md">
              <Section title="Notifications">
                <Switch
                  label={msg('Show unread dot in status bar')}
                  checked={s.notifications?.unreadDot ?? true}
                  disabled={read(busy)}
                  onChange={(enabled) =>
                    act(() => request('set_notification', { key: 'unreadDot', enabled }))
                  }
                />
                <Switch
                  label={msg('Show desktop notifications for new messages')}
                  checked={s.notifications?.desktop ?? true}
                  disabled={read(busy)}
                  onChange={(enabled) =>
                    act(() => request('set_notification', { key: 'desktop', enabled }))
                  }
                />
                <Text muted size="xs">
                  {msg(
                    'Applies to all mailboxes on this device. Your system controls where banners appear.',
                  )}
                </Text>
              </Section>
              <Section title="Invitations and access">
                <Access s={s} />
              </Section>
              <Settings s={s} />
            </Stack>
          ) : (
            <Stack gap="md">
              <MailboxNavigation view={view} />
              {view === 'mail' ? <Mail s={s} /> : <Friends s={s} />}
            </Stack>
          )}
          {s.service.online && !read(settingsOpen) && view === 'mail' && (
            <Section title="Share the user guide">
              <ShareNetwork s={s} />
            </Section>
          )}
        </Stack>
      )}
    </Box>
  )
}
