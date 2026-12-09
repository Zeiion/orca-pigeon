import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { statusItem, unreadPreview } from '../src/unread-preview.mjs'

test('the visible status always shows receiver state and keeps any unread count', () => {
  for (const [language, running, stopped] of [['en', 'Receiving', 'Stopped'], ['zh-CN', '收件中', '已停止']]) {
    for (const online of [true, false]) {
      const label = `Pigeon · ${online ? running : stopped}`
      const item = statusItem({ online, unread: 0, unreadDot: true }, language)
      assert.equal(item.text, label)
      assert.equal(item.tone, 'neutral')
      assert.equal(statusItem({ online, unread: 2, unreadDot: true }, language).text, `${label} • 2`)
      assert.equal(statusItem({ online, unread: 2, unreadDot: false }, language).text, `${label} (2)`)
    }
  }
  assert.equal(statusItem(null, 'en').text, 'Pigeon · Setup required')
  assert.equal(statusItem(null, 'zh-CN').text, 'Pigeon · 待设置')
})

test('repeated clicks share one window and browsing older and newer is read-only', async () => {
  const reads = [],
    pages = [],
    errors = []
  const actions = ['older', 'newer', 'close']
  const anchor = { x: -180, y: 70 }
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
      return { action: actions.shift(), anchor }
    },
  })
  const opening = preview.open()
  assert.equal(preview.open(), opening)
  await opening
  assert.deepEqual(errors, [])
  assert.deepEqual(reads, [null, 17, null])
  assert.deepEqual(
    pages.map((p) => p.buttons.map((b) => b.action)),
    [['older'], ['newer'], ['older']],
  )
  assert.deepEqual(
    pages.map((page) => page.anchor),
    [undefined, anchor, anchor],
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
      return { action: 'close' }
    },
  })
  const opening = preview.open()
  preview.toggle()
  await opening
  assert.equal(pages.length, 0)
  await preview.open()
  assert.equal(pages[0].title, 'Pigeon · 0 条未读')
  assert.match(pages[0].empty, /没有未读消息/)
})

test(
  'native status popover fits the clicked screen and routes pagination during menu tracking',
  { skip: process.platform !== 'darwin' },
  () => {
    const script = readFileSync(new URL('../src/unread-popover.js', import.meta.url), 'utf8')
    const clickOlder = `
    const original = makeMenu
    makeMenu = function(page, target) {
      const menu = original(page, target)
      if (Number(menu.itemAtIndex(2).view.subviews.count) !== 3) throw Error('Missing preview labels')
      const edge = menuOrigin({x:-1198,y:24}, {width:310,height:360}, $.NSMakeRect(-1200,0,1200,900))
      if (edge.x !== -1196 || edge.y !== 394) throw Error('Incorrect display anchor')
      const timer = $.NSTimer.timerWithTimeIntervalRepeatsBlock(0.2, false, () => {
        menu.performActionForItemAtIndex(Number(menu.numberOfItems)-1)
        menu.cancelTrackingWithoutAnimation
      })
      $.NSRunLoop.mainRunLoop.addTimerForMode(timer, $.NSEventTrackingRunLoopMode)
      return menu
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
          items: [{ sender: 'Alice', details: 'work · Design', body: 'Sample “message”' }],
          buttons: [{ label: 'Older messages', action: 'older' }],
        }),
      },
    )
    assert.equal(result.status, 0, result.error?.message || result.stderr)
    const response = JSON.parse(result.stdout)
    assert.equal(response.action, 'older')
    assert.ok(Number.isFinite(response.anchor.x) && Number.isFinite(response.anchor.y))
  },
)
