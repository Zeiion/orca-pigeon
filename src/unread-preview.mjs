import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const dialog = fileURLToPath(new URL('./unread-dialog.js', import.meta.url))
const icon = fileURLToPath(new URL('../assets/pigeon.png', import.meta.url))

function countLabel(n, zh) {
  return zh ? `${n} 条未读` : `${n} unread`
}

export function statusItem(state, language) {
  const zh = language === 'zh-CN'
  const dot = !!state.unreadDot && state.unread > 0
  const count = countLabel(state.unread, zh)
  const receiving = state.online ? (zh ? '收件中' : 'Receiving') : zh ? '已停止' : 'Stopped'
  const action = zh ? '点击预览未读消息' : 'Click to preview unread messages'
  return {
    id: 'mail',
    text: `Pigeon ${dot ? '●' : '·'} ${count}`,
    icon: 'bell',
    tone: dot ? 'danger' : 'neutral',
    tooltip: `${action} · ${receiving}`,
  }
}

function snippet(text, limit) {
  const chars = Array.from((text || '').replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, ' ').trim())
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : chars.join('')
}

function showDialog(page, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', dialog],
      { signal },
      (error, result) => {
        if (error) reject(error)
        else resolve(result.trim())
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(page))
  })
}

// One native window at a time. Commands return immediately so Orca's command
// timeout does not limit how long someone can read an open page.
export function unreadPreview({ fetchPage, getLanguage, log, present = showDialog }) {
  let active
  async function browse(signal) {
    const cursors = [null]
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
      const buttons = [{ action: 'close', label: zh ? '关闭' : 'Close' }]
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
      const action = await present(
        {
          icon,
          title: page.setup ? 'Pigeon' : `Pigeon · ${countLabel(page.unread, zh)}`,
          empty,
          items,
          buttons,
        },
        signal,
      )
      if (action === 'older' && page.older) cursors.push(page.items.at(-1).cursor)
      else if (action === 'newer' && cursors.length > 1) cursors.pop()
      else return
    }
  }
  return {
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
