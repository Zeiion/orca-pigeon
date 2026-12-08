// AppKit supplies menu tracking, outside-click dismissal and Escape without
// activating another app. The worker passes private preview text only on stdin.
ObjC.import('AppKit')

let selected = 'close'
ObjC.registerSubclass({
  name: 'PigeonPageTarget',
  methods: {
    'changePage:': {
      types: ['void', ['id']],
      implementation: (item) => {
        selected = ObjC.unwrap(item.representedObject)
      },
    },
  },
})

function previewRow(texts) {
  const width = 308
  const inset = 14
  let height = 6
  const fields = []
  for (const { text, size, bold, muted, lines } of texts) {
    if (!text) continue
    const label = $.NSTextField.wrappingLabelWithString(text)
    label.font = bold ? $.NSFont.boldSystemFontOfSize(size) : $.NSFont.systemFontOfSize(size)
    label.textColor = muted ? $.NSColor.secondaryLabelColor : $.NSColor.labelColor
    label.maximumNumberOfLines = lines
    const inner = width - 2 * inset
    label.preferredMaxLayoutWidth = inner
    const natural = label.cell.cellSizeForBounds($.NSMakeRect(0, 0, inner, 2000)).height
    const lineHeight = Math.ceil(label.font.ascender - label.font.descender + label.font.leading)
    const h = Math.min(Math.ceil(natural), lineHeight * lines + 2)
    fields.push({ label, top: height, h })
    height += h + 2
  }
  height += 4
  const view = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, width, height))
  for (const { label, top, h } of fields) {
    label.frame = $.NSMakeRect(inset, height - top - h, width - 2 * inset, h)
    view.addSubview(label)
  }
  const item = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(texts[0].text, null, '')
  item.view = view
  return item
}

function makeMenu(page, target) {
  const menu = $.NSMenu.alloc.initWithTitle(page.title)
  menu.autoenablesItems = false
  menu.addItem(previewRow([{ text: page.title, size: 13, bold: true, lines: 1 }]))
  menu.addItem($.NSMenuItem.separatorItem)
  if (page.empty) menu.addItem(previewRow([{ text: page.empty, size: 12, muted: true, lines: 2 }]))
  for (const item of page.items) {
    menu.addItem(
      previewRow([
        { text: item.sender, size: 12, bold: true, lines: 1 },
        { text: item.body, size: 12, lines: 2 },
        { text: item.details, size: 11, muted: true, lines: 1 },
      ]),
    )
  }
  if (page.buttons.length) menu.addItem($.NSMenuItem.separatorItem)
  for (const button of page.buttons) {
    const item = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(
      button.label,
      'changePage:',
      '',
    )
    item.target = target
    item.representedObject = $(button.action)
    menu.addItem(item)
  }
  return menu
}

function menuOrigin(anchor, size, frame) {
  const clamp = (n, low, high) => Math.max(low, Math.min(n, high))
  return $.NSMakePoint(
    clamp(
      anchor.x - size.width + 12,
      frame.origin.x + 4,
      frame.origin.x + frame.size.width - size.width - 4,
    ),
    clamp(
      anchor.y + size.height + 10,
      frame.origin.y + size.height,
      frame.origin.y + frame.size.height - 4,
    ),
  )
}

function run() {
  const app = $.NSApplication.sharedApplication
  const pointer = $.NSEvent.mouseLocation
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const page = JSON.parse(
    ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)),
  )
  const anchor = page.anchor || { x: pointer.x, y: pointer.y }
  const point = $.NSMakePoint(anchor.x, anchor.y)
  const screens = $.NSScreen.screens
  let screen = $.NSScreen.mainScreen
  for (let i = 0; i < screens.count; i++) {
    const candidate = screens.objectAtIndex(i)
    if ($.NSPointInRect(point, candidate.frame)) {
      screen = candidate
      break
    }
  }
  const target = $.PigeonPageTarget.alloc.init
  const menu = makeMenu(page, target)
  menu.popUpMenuPositioningItemAtLocationInView(
    $(),
    menuOrigin(anchor, menu.size, screen.visibleFrame),
    $(),
  )
  return JSON.stringify({ action: selected, anchor })
}
