import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const popover = fileURLToPath(new URL('./unread-popover.js', import.meta.url))

function countLabel(n, zh) {
  return zh ? `${n} 条未读` : `${n} unread`
}

export function statusItem(state, language) {
  const zh = language === 'zh-CN'
  let receiving = zh ? '待设置' : 'Setup required'
  if (state) receiving = state.online ? (zh ? '收件中' : 'Receiving') : zh ? '已停止' : 'Stopped'
  let text = `Pigeon · ${receiving}`
  if (state?.unread > 0) text += state.unreadDot ? ` • ${state.unread}` : ` (${state.unread})`
  const action = zh ? '点击预览未读消息' : 'Click to preview unread messages'
  return {
    id: 'mail',
    text,
    icon: 'bell',
    tone: 'neutral',
    tooltip: state ? `${countLabel(state.unread, zh)} · ${receiving} · ${action}` : receiving,
  }
}

function snippet(text, limit) {
  const chars = Array.from((text || '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim())
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : chars.join('')
}

function showPopover(page, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', popover],
      { signal },
      (error, result) => {
        if (error) return reject(error)
        try {
          resolve(JSON.parse(result))
        } catch (error) {
          reject(error)
        }
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(page))
  })
}

export function unreadPreview({ fetchPage, getLanguage, log, present = showPopover }) {
  let active
  async function browse(signal) {
    const cursors = [null]
    let anchor
    while (!signal.aborted) {
      const page = await fetchPage(cursors.at(-1))
      if (signal.aborted) return
      const zh = getLanguage() === 'zh-CN'
      const format = new Intl.DateTimeFormat(zh ? 'zh-CN' : 'en', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
      const buttons = []
      if (page.older) buttons.push({ action: 'older', label: zh ? '较早消息' : 'Older messages' })
      if (cursors.length > 1 && page.unread)
        buttons.push({ action: 'newer', label: zh ? '较新消息' : 'Newer messages' })
      const items = page.items.map((row) => ({
        sender: snippet(row.sender, 44),
        details: [
          snippet(row.box, 30),
          snippet(row.topic, 34),
          row.created != null && format.format(new Date(row.created * 1000)),
        ]
          .filter(Boolean)
          .join(' · '),
        body: snippet(row.body, 140),
      }))
      let empty = ''
      if (page.setup)
        empty = zh
          ? '请先在 Pigeon 面板中准备收件服务。'
          : 'Set up the receiver in the Pigeon panel first.'
      else if (!items.length)
        empty = page.unread
          ? zh
            ? '这一页的消息已读。'
            : 'The messages on this page have been read.'
          : zh
            ? '各信箱都没有未读消息。'
            : 'All your mailboxes are caught up.'
      const result = await present(
        {
          anchor,
          title: page.setup ? 'Pigeon' : `Pigeon · ${countLabel(page.unread, zh)}`,
          empty,
          items,
          buttons,
        },
        signal,
      )
      anchor = result.anchor
      const action = result.action
      if (action === 'older' && page.older) cursors.push(page.items.at(-1).cursor)
      else if (action === 'newer' && cursors.length > 1) cursors.pop()
      else return
    }
  }
  return {
    toggle() {
      if (active) active.controller.abort()
      else void this.open()
    },
    open() {
      if (active) return active.done
      const controller = new AbortController()
      const done = browse(controller.signal)
        .catch((error) => {
          if (!controller.signal.aborted) log(error.message)
        })
        .finally(() => {
          if (active?.controller === controller) active = null
        })
      active = { controller, done }
      return done
    },
    close() {
      active?.controller.abort()
    },
  }
}
