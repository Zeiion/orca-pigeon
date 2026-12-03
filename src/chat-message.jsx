import { Box, Button, Row, Text } from 'orca'
import { messageTime, msg } from './i18n'

export function previewText(text, limit) {
  const line = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() + '…' : line
}

export function ChatMessage({ own, peer, body, created, expanded, onToggle }) {
  const alignment = own ? 'end' : 'start'
  const long = body.length > 240 || body.split('\n').length > 4

  return (
    <Box align={alignment}>
      <Box maxWidth="92%" minWidth={0} gap="xs" align={alignment}>
        <Row gap="sm" align="center" justify={alignment} wrap>
          <Text size="xs" weight="medium" muted>
            {own ? msg('Me') : peer}
          </Text>
          {created != null && (
            <Text size="xs" muted>
              {messageTime(created)}
            </Text>
          )}
        </Row>
        <Box
          maxWidth="100%"
          minWidth={0}
          align="start"
          gap="xs"
          background={own ? 'muted' : 'card'}
          border={!own}
          radius="lg"
          paddingX="md"
          paddingY="sm"
        >
          <Text>{long && !expanded ? previewText(body, 180) : body}</Text>
          {long && (
            <Button size="sm" variant="ghost" onPress={onToggle}>
              {msg(expanded ? 'Show less' : 'Show full message')}
            </Button>
          )}
        </Box>
      </Box>
    </Box>
  )
}
