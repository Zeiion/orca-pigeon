import { atom, read, set, Stack, Row, List, ListItem, Button, Text, Textarea } from 'orca'
import { msg } from './i18n'
import { checkedTarget, prepareRoute, request, routeLabel, RoutePicker } from './routing'

const draft = atom(null)

export function closeConversationSettings() {
  set(draft, null)
}

export function ConversationSettings({ address, settings, act, dispatched }) {
  if (!settings) return null
  const key = JSON.stringify(address)
  const editor = read(draft)?.key === key ? read(draft) : null
  const preferred = settings.responder || settings.inherited
  const summary =
    !settings.automatic && preferred && preferred.kind !== 'manual'
      ? 'Manual dispatch · {route}'
      : 'Responder · {route}'
  const change = (fields) => set(draft, { ...editor, ...fields })
  return (
    <Stack gap="sm">
      <List label={msg('Conversation settings')}>
        <ListItem
          title={msg('Conversation settings')}
          description={msg(summary, { route: routeLabel(preferred) })}
          icon={editor ? 'expand' : 'next'}
          onPress={() => {
            if (editor) return closeConversationSettings()
            set(draft, {
              key,
              context: settings.context,
              route: settings.responder || { kind: 'inherit' },
            })
            void prepareRoute(preferred)
          }}
        />
      </List>
      {editor && (
        <Stack gap="sm">
          <Textarea
            label={msg('Base context')}
            placeholder={msg('Background, terminology, or instructions for the answering agent')}
            rows={3}
            value={editor.context}
            onChange={(context) => change({ context })}
          />
          <RoutePicker
            conversation
            value={editor.route}
            mailboxTarget={settings.inherited}
            change={(route) => change({ route: route || { kind: 'manual' } })}
          />
          <Text muted size="xs">
            {msg(
              settings.scope === 'request'
                ? 'Private to this thread. Changes apply to future dispatches.'
                : 'Shared by incoming requests in this topic. Changes apply to future dispatches.',
            )}
          </Text>
          {!settings.automatic && (
            <Text muted size="xs">
              {msg('This source requires manual dispatch.')}
            </Text>
          )}
          {dispatched?.target && (
            <Stack gap="xs">
              <Text size="xs" weight="medium">
                {msg('Last dispatch · {route}', { route: routeLabel(dispatched.target) })}
              </Text>
              {dispatched.context && (
                <Text size="xs" muted>
                  {dispatched.context}
                </Text>
              )}
            </Stack>
          )}
          <Row gap="sm" wrap>
            <Button
              size="sm"
              onPress={() =>
                act(async () => {
                  const route = editor.route
                  const responder =
                    route.kind === 'inherit'
                      ? null
                      : route.kind === 'manual'
                        ? route
                        : checkedTarget(route)
                  await request('conversation_settings', {
                    ...address,
                    context: editor.context,
                    responder,
                  })
                  if (read(draft)?.key === key) closeConversationSettings()
                })
              }
            >
              {msg('Save conversation settings')}
            </Button>
            <Button size="sm" variant="ghost" onPress={closeConversationSettings}>
              {msg('Cancel')}
            </Button>
          </Row>
        </Stack>
      )}
    </Stack>
  )
}
