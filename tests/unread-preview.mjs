import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { statusItem, unreadPreview } from '../src/unread-preview.mjs'

test('turning off the red dot leaves the count visible', () => {
  for (const online of [true, false]) {
    const item = statusItem({ unread: 2, unreadDot: false, online }, 'zh-CN')
    assert.equal(item.text, 'Pigeon · 2 条未读')
    assert.equal(item.tone, 'neutral')
    assert.match(item.tooltip, /点击预览/)
    assert.equal(statusItem({ unread: 0, unreadDot: true, online }, 'en').text, 'Pigeon · 0 unread')
  }
})

test('repeated clicks share one window and browsing older and newer is read-only', async () => {
  const reads = [],
    pages = [],
    errors = []
  const actions = ['older', 'newer', 'close']
  const row = {
    cursor: 17,
    sender: 'Alice',
    box: 'work',
    topic: 'Design',
    created: 1710000000,
    body: 'Sample\n\nmessage',
  }
  const preview = unreadPreview({
    fetchPage: async (before) => {
      reads.push(before)
      return { unread: 6, items: [row], older: before === null }
    },
    getLanguage: () => 'en',
    log: (e) => errors.push(e),
    present: async (page) => {
      pages.push(page)
      return actions.shift()
    },
  })
  const opening = preview.open()
  assert.equal(preview.open(), opening)
  await opening
  assert.deepEqual(errors, [])
  assert.deepEqual(reads, [null, 17, null])
  assert.deepEqual(
    pages.map((p) => p.buttons.map((b) => b.action)),
    [
      ['close', 'older'],
      ['close', 'newer'],
      ['close', 'older'],
    ],
  )
  assert.equal(pages[0].items[0].body, 'Sample message')
  assert.match(pages[0].items[0].details, /work · Design · /)
})

test('empty preview and shutdown during a read', async () => {
  const pages = []
  const preview = unreadPreview({
    fetchPage: async () => ({ unread: 0, items: [], older: false }),
    getLanguage: () => 'zh-CN',
    log: assert.fail,
    present: async (page) => {
      pages.push(page)
      return 'close'
    },
  })
  const opening = preview.open()
  preview.close()
  await opening
  assert.equal(pages.length, 0)
  await preview.open()
  assert.equal(pages[0].title, 'Pigeon · 0 条未读')
  assert.match(pages[0].empty, /没有未读消息/)
})

test(
  'native macOS preview renders messages and returns the clicked button',
  { skip: process.platform !== 'darwin' },
  () => {
    const script = readFileSync(new URL('../src/unread-dialog.js', import.meta.url), 'utf8')
    // Click our fixture window's own button on its modal event loop.
    const clickOlder = `
    const original = makeAlert
    makeAlert = function(page) {
      const alert = original(page)
      if (Number(alert.accessoryView.subviews.count) !== page.items.length * 3) throw Error('Missing labels')
      const timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(0.1, false, () => alert.buttons.objectAtIndex(1).performClick(null))
      $.NSRunLoop.mainRunLoop.addTimerForMode(timer, $.NSModalPanelRunLoopMode)
      return alert
    }`
    const result = spawnSync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', script + clickOlder],
      {
        encoding: 'utf8',
        timeout: 8000,
        input: JSON.stringify({
          title: 'Pigeon · 6 unread',
          empty: '',
          icon: fileURLToPath(new URL('../assets/pigeon.png', import.meta.url)),
          items: [{ sender: 'Alice', details: 'work · Design', body: 'Sample “message”' }],
          buttons: [
            { label: 'Close', action: 'close' },
            { label: 'Older messages', action: 'older' },
          ],
        }),
      },
    )
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    assert.equal(result.stdout.trim(), 'older')
  },
)
