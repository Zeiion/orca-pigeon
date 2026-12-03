import {
  atom,
  read,
  set,
  update,
  Box,
  Stack,
  Row,
  Button,
  Text,
  Heading,
  List,
  ListItem,
  EmptyState,
  Textarea,
  Spinner,
} from 'orca'
import { LabeledInput, SmallTitle, UnreadBadge } from './fields'
import { dateTime, errorText, msg } from './i18n'
import { ChatMessage, previewText } from './chat-message'
import { ConversationSettings, closeConversationSettings } from './conversation-settings'

const page = atom(null)
const before = atom(null)
const topicPage = atom(0)
const body = atom('')
const title = atom('')
const sendKey = atom('')
const newTopicId = atom('')
const posting = atom(null)
const expanded = atom({})
const statusLabels = {
  pending: 'Awaiting claim',
  claimed: 'Claimed',
  queued: 'Queued',
  starting: 'Dispatching',
  running: 'Dispatched',
  done: 'Replied',
  declined: 'Declined',
  review: 'Needs review',
  sending: 'Sending',
  failed: 'Send failed',
}

export function currentFriendTopic() {
  return read(page)?.id || null
}

export function currentChatBefore() {
  return read(before)
}

function navigate(next) {
  closeConversationSettings()
  set(page, next)
  set(before, null)
  set(body, '')
  set(title, '')
  set(sendKey, '')
  set(newTopicId, '')
  set(expanded, {})
}

export function resetFriendTopic() {
  navigate(null)
  set(posting, null)
  set(topicPage, 0)
}

function topicName(topic) {
  return topic.id === 'general' ? msg('General') : topic.title
}

function MessagePart({ own, peer, body, created, part }) {
  return (
    <ChatMessage
      own={own}
      peer={peer}
      body={body}
      created={created}
      expanded={read(expanded)[part]}
      onToggle={() => update(expanded, (parts) => ({ ...parts, [part]: !parts[part] }))}
    />
  )
}

export function FriendTopics({ peer, s, box, back, permissions, act, request }) {
  const current = read(page)
  const active = current?.box === box && current.friend === peer.id ? current : null
  const blocked = !!peer.blocked || (peer.expires > 0 && peer.expires <= Date.now() / 1000)
  const busy = !!read(posting)
  const friendMatches = s.chatFriend === undefined || s.chatFriend === peer.id
  const topics = friendMatches ? s.topics || [] : []
  const open = (topic) => navigate({ box, friend: peer.id, id: topic.id, title: topic.title })
  if (!active) {
    const index = Math.min(read(topicPage), Math.max(0, Math.ceil(topics.length / 30) - 1))
    return (
      <Stack gap="md">
        <Row justify="between" align="center" wrap>
          <Heading level={3}>{peer.name}</Heading>
          <Button
            size="sm"
            variant="ghost"
            onPress={() => {
              resetFriendTopic()
              back()
            }}
          >
            {msg('Back to friends')}
          </Button>
        </Row>
        <Row justify="between" align="center" wrap>
          <SmallTitle>{msg('Topics')}</SmallTitle>
          <Button
            size="sm"
            icon="add"
            disabled={blocked}
            onPress={() => navigate({ box, friend: peer.id })}
          >
            {msg('New topic')}
          </Button>
        </Row>
        {topics.length ? (
          <List label={msg('Topics')}>
            {topics.slice(index * 30, (index + 1) * 30).map((topic) => (
              <ListItem
                key={topic.id}
                title={topicName(topic)}
                description={previewText(topic.last_body || '', 88)}
                onPress={() => act(() => open(topic))}
              >
                <Row gap="sm" wrap>
                  <UnreadBadge count={topic.unread} />
                  <Text size="xs" muted>
                    {topic.count === 1
                      ? msg('1 message')
                      : msg('{count} messages', { count: topic.count })}
                  </Text>
                  {topic.created != null && (
                    <Text size="xs" muted>
                      {dateTime(topic.created)}
                    </Text>
                  )}
                </Row>
              </ListItem>
            ))}
          </List>
        ) : (
          <EmptyState icon="book" title={msg('No topics yet')} />
        )}
        {topics.length > 30 && (
          <Row gap="sm">
            <Button
              size="sm"
              variant="ghost"
              disabled={!index}
              onPress={() => set(topicPage, index - 1)}
            >
              {msg('Previous page')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={(index + 1) * 30 >= topics.length}
              onPress={() => set(topicPage, index + 1)}
            >
              {msg('Next page')}
            </Button>
          </Row>
        )}
        <Button size="sm" variant="ghost" onPress={permissions}>
          {msg('Friend permissions')}
        </Button>
      </Stack>
    )
  }

  const composing = !active.id
  const topic = topics.find((item) => item.id === active.id) || active
  const heading = composing ? msg('New topic') : topicName(topic)
  const enteredTitle = read(title).trim()
  const invalidTitle =
    composing &&
    (/[\u0000-\u001F\u007F-\u009F]/.test(enteredTitle) ||
      new TextEncoder().encode(enteredTitle).length > 120)
  const loading =
    !composing && (!friendMatches || (s.chatTopic !== undefined && s.chatTopic !== active.id))
  const messages =
    composing || loading
      ? []
      : (s.chat || [])
          .filter((m) => (m.topic || 'general') === active.id)
          .slice()
          .reverse()
  const older =
    messages.length > 0 &&
    (s.chatHasOlder ?? (messages.length === 50 && (read(before) != null || topic.count > 50)))

  const send = () =>
    act(async () => {
      if (read(posting) || read(page) !== active) return
      set(posting, active)
      const message = read(body)
      const subject = composing ? enteredTitle : topic.title || ''
      try {
        const key = read(sendKey) || (await request('newMessageKey'))
        if (read(page) !== active) return
        set(sendKey, key)
        const id = active.id || read(newTopicId) || key.replaceAll('-', '')
        if (composing) set(newTopicId, id)
        await request('friend_send', {
          box,
          id: peer.id,
          topic: id,
          title: subject,
          body: message,
          key,
        })
        if (read(page) !== active) return
        if (composing) open({ id, title: subject })
        else {
          set(body, '')
          set(sendKey, '')
          set(before, null)
        }
      } finally {
        if (read(posting) === active) set(posting, null)
      }
    })

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <SmallTitle>{peer.name}</SmallTitle>
        <Button size="sm" variant="ghost" disabled={busy} onPress={() => act(() => navigate(null))}>
          {msg('Back to topics')}
        </Button>
      </Row>
      <Heading level={3}>{heading}</Heading>
      {!composing && !loading && (
        <ConversationSettings address={{ box, friend: peer.id, topic: active.id }} settings={s.topicSettings} act={act} />
      )}
      {composing && (
        <LabeledInput
          label={msg('Topic title')}
          value={read(title)}
          disabled={busy}
          onChange={(value) => {
            set(title, value)
            set(sendKey, '')
          }}
        />
      )}
      {invalidTitle && (
        <Text tone="danger">
          {msg('Use one line and at most 120 UTF-8 bytes for the topic title.')}
        </Text>
      )}
      {loading && <Spinner label={msg('Loading conversation…')} />}
      {!composing && !loading && (
        <Stack gap="md">
          {(older || read(before) != null) && (
            <Row gap="sm" wrap>
              {older && (
                <Button
                  size="sm"
                  variant="ghost"
                  onPress={() => act(() => set(before, messages[0].seq))}
                >
                  {msg('Older messages')}
                </Button>
              )}
              {read(before) != null && (
                <Button size="sm" variant="ghost" onPress={() => act(() => set(before, null))}>
                  {msg('Latest messages')}
                </Button>
              )}
            </Row>
          )}
          {messages.map((m) => (
            <Stack key={String(m.seq)} gap="sm">
              <MessagePart
                own={!m.incoming}
                peer={peer.name}
                body={m.body}
                created={m.created}
                part={m.seq + ':body'}
              />
              <Box align={m.incoming ? 'start' : 'end'} gap="xs">
                <Text size="xs" muted>
                  {m.error ? errorText(m.error) : msg(statusLabels[m.status] || m.status)}
                </Text>
                {!m.incoming && m.error && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={blocked || busy}
                    onPress={() =>
                      act(() => request('friend_retry', { box, id: peer.id, seq: m.seq }))
                    }
                  >
                    {msg('Retry message')}
                  </Button>
                )}
              </Box>
              {m.answer &&
                (m.status === 'review' ? (
                  <Text size="xs" muted>
                    {errorText(m.answer)}
                  </Text>
                ) : (
                  <MessagePart
                    own={!!m.incoming}
                    peer={peer.name}
                    body={m.answer}
                    created={m.answer_created}
                    part={m.seq + ':answer'}
                  />
                ))}
            </Stack>
          ))}
          {!messages.length && <Text muted>{msg('No messages yet.')}</Text>}
        </Stack>
      )}
      <Textarea
        label={msg('Message')}
        value={read(body)}
        rows={2}
        disabled={busy}
        onChange={(value) => {
          set(body, value)
          set(sendKey, '')
        }}
      />
      <Button
        disabled={
          busy ||
          blocked ||
          loading ||
          !read(body).trim() ||
          (composing && (!enteredTitle || invalidTitle))
        }
        onPress={send}
      >
        {msg(composing ? 'Start topic' : 'Send message')}
      </Button>
    </Stack>
  )
}
