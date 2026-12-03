import { atom, read, set, plugin, Stack, Row, Text, IconButton, Spinner } from 'orca'
import { LabeledInput as Input, LabeledSelect as Select } from './fields'
import { errorText, msg } from './i18n'

export const request = (op, data = {}, timeoutMs = 60000) =>
  plugin.request('pigeon', { op, data }, { timeoutMs })
const directory = atom(null)
const conversations = atom({})
const search = atom('')
const issue = atom('')
let loading

export async function loadRoutes(force = false) {
  if (!force && read(directory)) return
  if (loading) return loading
  set(issue, '')
  loading = request('targets')
    .then((data) => set(directory, data))
    .catch((e) => set(issue, e.message))
    .finally(() => {
      loading = null
    })
  return loading
}

async function loadChats(id) {
  if (!id) return
  try {
    const rows = await request('botChats', { id })
    set(conversations, { ...read(conversations), [id]: rows })
  } catch (e) {
    set(issue, e.message)
  }
}

export function prepareRoute(target) {
  set(search, '')
  if (target?.kind === 'bot') void loadChats(target.id)
  return loadRoutes()
}

export function checkedTarget(t) {
  if (!t) return null
  if (t.kind === 'new') {
    if (!t.agent || !t.workspace) throw Error('Select an agent and a workspace.')
    const model = t.model?.trim()
    return { kind: 'new', agent: t.agent, workspace: t.workspace, ...(model && { model }) }
  }
  if (!t.id) throw Error(t.kind === 'bot' ? 'Select a bot.' : 'Select a session.')
  return t
}

function sessionLabel(session) {
  const prefix = session.value.kind === 'chat' ? 'Session' : 'Terminal'
  return msg(prefix) + ' · ' + session.label.replace(/^(会话|终端|Session|Terminal) · /, '')
}

export function routeLabel(target, data = read(directory)) {
  if (!target || target.kind === 'manual') return msg('Claim manually')
  const label = (options, value) => options?.find((o) => o.value === value)?.label || value
  if (target.kind === 'bot') {
    return [
      'Orca Bot',
      label(data?.bots, target.id),
      target.chat && label(read(conversations)[target.id], target.chat),
    ]
      .filter(Boolean)
      .join(' · ')
  }
  if (target.kind === 'new') {
    return [
      label(data?.agents, target.agent),
      label(data?.workspaces, target.workspace),
      target.model,
    ]
      .filter(Boolean)
      .join(' · ')
  }
  const session = data?.sessions.find(
    (s) => s.value.kind === target.kind && s.value.id === target.id,
  )
  return session
    ? sessionLabel(session)
    : msg(target.kind === 'chat' ? 'Session' : 'Terminal') + ' · ' + target.id
}

// Orca limits the number of options per Select. Search the full list before rendering a page.
export function Choice({ label, value, options, onChange, query = '' }) {
  const needle = query.trim().toLowerCase()
  const page = options.filter((o) => o.label.toLowerCase().includes(needle)).slice(0, 100)
  if (value && !page.some((o) => o.value === value))
    page.unshift(options.find((o) => o.value === value) || { value, label: value })
  return (
    <Select
      label={label}
      value={value || undefined}
      placeholder={msg('Select ') + label}
      options={page}
      onChange={onChange}
    />
  )
}

export function RoutePicker({
  value: t,
  change,
  fallback = 'Claim manually',
  mailboxTarget,
  conversation = false,
  disabled = false,
}) {
  const data = read(directory)
  const kind = t?.kind === 'chat' || t?.kind === 'terminal' ? 'session' : t?.kind || 'manual'
  const update = (fields) => change({ ...t, ...fields })
  const sessions = data?.sessions || []
  const chats = read(conversations)[t?.id] || []
  const searchableCounts = {
    new: data?.workspaces.length,
    session: sessions.length,
    bot: Math.max(data?.bots.length || 0, chats.length),
  }
  const searchable = searchableCounts[kind] > 100
  const query = searchable ? read(search) : ''
  const senderPolicy = mailboxTarget !== undefined
  return (
    <Stack gap="sm">
      <Select
        label={msg(conversation ? 'Conversation responder' : senderPolicy ? 'Handling for this sender' : 'Route requests to')}
        disabled={disabled}
        value={kind}
        options={[
          ...(senderPolicy
            ? [
                {
                  value: 'inherit',
                  label: msg(conversation ? 'Use inherited responder ({route})' : 'Follow mailbox ({route})', {
                    route: routeLabel(mailboxTarget, data),
                  }),
                },
              ]
            : []),
          { value: 'manual', label: msg(fallback) },
          { value: 'bot', label: 'Orca Bot' },
          { value: 'new', label: msg('New agent in a workspace') },
          { value: 'session', label: msg('Existing agent session') },
        ]}
        onChange={(k) => {
          set(search, '')
          change(k === 'manual' ? null : { kind: k })
          if (k !== 'manual' && k !== 'inherit') void loadRoutes()
        }}
      />
      {kind !== 'manual' && kind !== 'inherit' && (
        <Row justify="between">
          {read(issue) ? (
            <Text tone="danger">{errorText(read(issue))}</Text>
          ) : !data ? (
            <Spinner label={msg('Loading Orca targets')} />
          ) : (
            <Text muted size="xs">
              {msg('Local Orca')}
            </Text>
          )}
          <IconButton
            label={msg('Refresh Orca targets')}
            icon="refresh"
            variant="ghost"
            onPress={async () => {
              await loadRoutes(true)
              if (kind === 'bot') await loadChats(t.id)
            }}
          />
        </Row>
      )}
      {searchable && (
        <Input
          label={msg('Filter targets')}
          type="search"
          placeholder={msg('Enter a name or path')}
          value={query}
          onChange={(v) => set(search, v)}
        />
      )}
      {kind === 'new' && data && (
        <Stack gap="sm">
          <Choice
            label="Agent"
            value={t.agent}
            options={data.agents}
            onChange={(agent) => update({ agent, model: '' })}
          />
          <Choice
            label={msg('Workspace')}
            value={t.workspace}
            options={data.workspaces}
            query={query}
            onChange={(workspace) => update({ workspace })}
          />
          <Input
            label={msg('Model')}
            placeholder={msg('Leave blank for the Orca default, or enter a model ID')}
            value={t.model || ''}
            onChange={(model) => update({ model })}
          />
        </Stack>
      )}
      {kind === 'bot' && data && (
        <Stack gap="sm">
          <Choice
            label={msg('Bot')}
            value={t.id}
            options={data.bots}
            query={data.bots.length > 100 ? query : ''}
            onChange={(id) => {
              change({ kind: 'bot', id })
              set(search, '')
              void loadChats(id)
            }}
          />
          {t.id && (
            <Choice
              label={msg('Bot conversation')}
              value={t.chat || '@new'}
              options={[
                { value: '@new', label: msg('New conversation for each request') },
                ...chats,
              ]}
              query={chats.length > 100 ? query : ''}
              onChange={(chat) =>
                change(
                  chat === '@new' ? { kind: 'bot', id: t.id } : { kind: 'bot', id: t.id, chat },
                )
              }
            />
          )}
          <Text muted size="xs">
            {msg('Orca uses the model configured for this bot.')}
          </Text>
        </Stack>
      )}
      {kind === 'session' && data && (
        <Choice
          label={msg('Existing session')}
          value={t.id}
          query={query}
          options={sessions.map((s) => ({ value: s.value.id, label: sessionLabel(s) }))}
          onChange={(id) => change(sessions.find((s) => s.value.id === id).value)}
        />
      )}
    </Stack>
  )
}
