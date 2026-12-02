import { Badge, Input, Select, Stack, Text } from 'orca'
import { msg } from './i18n'

export function UnreadBadge({ count }) {
  if (!count) return null
  return <Badge tone="danger">{msg('{count} unread', { count })}</Badge>
}

export function SmallTitle({ children }) {
  return (
    <Text size="xs" weight="semibold">
      {children}
    </Text>
  )
}

function LabeledControl({ control: Control, label, ...props }) {
  return (
    <Stack gap="xs">
      <SmallTitle>{label}</SmallTitle>
      <Control {...props} label={label} labelHidden />
    </Stack>
  )
}

export function LabeledInput(props) {
  return <LabeledControl control={Input} {...props} />
}

export function LabeledSelect(props) {
  return <LabeledControl control={Select} {...props} />
}
