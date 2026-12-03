import { atom, Button, read, set, Stack, Text } from 'orca'
import { assert, mount, test } from 'orca/testing'
import {
  currentChatBefore,
  currentFriendTopic,
  FriendTopics,
  resetFriendTopic,
} from './friend-topics'
import { dateTime } from './i18n'

const firstPeer = { id: 'friend-a', name: 'Studio' }
const secondPeer = { id: 'friend-b', name: 'Studio' }
const firstKey = '3ef98580-749e-4c6a-9789-40f0199b9851'
const nextKey = 'e09fa6c9-a0bc-47f8-84d0-3b0a99fbb391'

function makePanel(snapshot, request) {
  const friend = atom(firstPeer)
  const version = atom(0)
  const error = atom('')
  const act = async (fn) => {
    set(error, '')
    try {
      await fn()
    } catch (e) {
      set(error, e.message)
    }
    set(version, read(version) + 1)
  }
  return () => {
    read(version)
    const peer = read(friend)
    const s = snapshot(peer.id, currentFriendTopic(), currentChatBefore())
    return (
      <Stack>
        <FriendTopics
          peer={peer}
          box="inbox"
          s={s}
          act={act}
          request={request}
          back={() => {}}
          permissions={() => {}}
        />
        <Button
          onPress={() => {
            resetFriendTopic()
            set(friend, secondPeer)
          }}
        >
          Switch test peer
        </Button>
        {read(error) && <Text>{read(error)}</Text>}
      </Stack>
    )
  }
}

test('open legacy General history, expand long messages and replies, and page by sequence', async () => {
  const body = 'A long note. '.repeat(34)
  const answer = 'First line.\nSecond line.\nThird line.\nFourth line.\nLast line.'
  const stamp = 1730000000
  const row = (seq) => ({
    seq,
    incoming: true,
    body: 'Note ' + seq,
    status: 'pending',
    created: stamp + seq,
  })
  const history = Array.from({ length: 50 }, (_, i) => row(56 - i))
  Object.assign(history[0], { body, answer, answer_created: null, status: 'done' })
  const calls = []
  const panel = makePanel((peer, topic, before) => {
    calls.push({ peer, topic, before })
    return {
      chatFriend: peer,
      chatTopic: topic,
      chatHasOlder: before == null,
      topics: [{ id: 'general', title: '', count: 56, created: stamp, last_body: body }],
      chat: before ? [row(6)] : history,
    }
  })
  const view = await mount(panel)
  try {
    const general = view.find({ type: 'ListItem', label: 'General' })
    assert.ok(general.props.description.endsWith('…'))
    await view.press({ label: 'General' })
    assert.ok(!view.find({ text: body }))
    const expand = view.findAll({ type: 'Button', text: 'Show full message' })
    assert.equal(expand.length, 2)
    await view.press(expand[0])
    assert.ok(view.find({ text: body }))
    await view.press({ text: 'Show full message' })
    assert.ok(view.find({ text: answer }))
    assert.ok(view.find({ text: 'Me', type: 'Text' }))
    assert.ok(!view.find({ text: 'Time not recorded' }))
    await view.press({ text: 'Older messages' })
    assert.equal(calls.at(-1).before, 7)
    assert.ok(view.find({ text: 'Note 6' }))
    assert.ok(!view.find({ text: 'Older messages' }))
    await view.press({ text: 'Latest messages' })
    assert.equal(calls.at(-1).before, null)
    await view.press({ text: 'Back to topics' })
    assert.equal(calls.at(-1).topic, null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('a new titled topic is created by its first message and a retry reuses the original key', async () => {
  const submissions = []
  const topics = []
  const messages = []
  const keys = [firstKey, nextKey]
  const panel = makePanel(
    (peer, topic) => ({
      chatFriend: peer,
      chatTopic: topic,
      topics,
      chat: messages.filter((m) => m.topic === topic).toReversed(),
    }),
    async (op, data) => {
      if (op === 'newMessageKey') return keys.shift()
      assert.equal(op, 'friend_send')
      submissions.push(data)
      if (submissions.length === 1) throw Error('Please retry')
      if (!topics.length)
        topics.push({ id: data.topic, title: data.title, last_body: data.body, count: 1 })
      messages.push({
        seq: submissions.length,
        topic: data.topic,
        body: data.body,
        created: 1730000000,
        incoming: false,
        status: 'done',
        answer: 'Received',
        answer_created: 1730000060,
      })
    },
  )
  const view = await mount(panel)
  try {
    await view.press({ text: 'New topic' })
    await view.type({ label: 'Topic title' }, '鸽'.repeat(41))
    await view.type({ label: 'Message' }, 'First draft')
    assert.ok(view.find({ text: 'Start topic' }).disabled)
    await view.type({ label: 'Topic title' }, 'Postcard proof', { replace: true })
    await view.press({ text: 'Start topic' })
    assert.ok(view.find({ text: 'Please retry' }))
    assert.equal(view.find({ label: 'Message' }).props.value, 'First draft')
    assert.equal(topics.length, 0)
    await view.press({ text: 'Start topic' })
    const id = firstKey.replaceAll('-', '')
    assert.deepEqual(
      submissions,
      [0, 1].map(() => ({
        box: 'inbox',
        id: firstPeer.id,
        topic: id,
        title: 'Postcard proof',
        body: 'First draft',
        key: firstKey,
      })),
    )
    assert.equal(topics.length, 1)
    assert.ok(view.find({ type: 'Heading', text: 'Postcard proof' }))
    assert.ok(view.find({ text: dateTime(1730000060) }))
    assert.equal(view.find({ label: 'Message' }).props.value, '')
    await view.type({ label: 'Message' }, 'Next turn')
    await view.press({ text: 'Send message' })
    assert.deepEqual(submissions[2], {
      box: 'inbox',
      id: firstPeer.id,
      topic: id,
      title: 'Postcard proof',
      body: 'Next turn',
      key: nextKey,
    })
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('same-name friends keep separate topics and drafts', async () => {
  const panel = makePanel((id, topic) => ({
    chatFriend: id,
    chatTopic: topic,
    topics: [{ id: 'general', title: '', count: 1, last_body: id }],
    chat: [
      { seq: 1, incoming: true, body: 'Message for ' + id, status: 'pending', created: 1730000000 },
    ],
  }))
  const view = await mount(panel)
  try {
    await view.press({ label: 'General' })
    await view.type({ label: 'Message' }, 'Only for the first studio')
    assert.ok(view.find({ text: 'Message for friend-a' }))
    await view.press({ text: 'Switch test peer' })
    assert.ok(view.find({ type: 'List', label: 'Topics' }))
    await view.press({ label: 'General' })
    assert.ok(view.find({ text: 'Message for friend-b' }))
    assert.ok(!view.find({ text: 'Message for friend-a' }))
    assert.equal(view.find({ label: 'Message' }).props.value, '')
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})
