// Executed by macOS osascript. Message contents arrive as JSON on stdin.
ObjC.import('AppKit')

function makeAlert(page) {
  const alert = $.NSAlert.alloc.init
  alert.messageText = page.title
  alert.informativeText = page.empty
  const icon = $.NSImage.alloc.initWithContentsOfFile(page.icon)
  if (!icon.isNil()) alert.icon = icon
  for (const button of page.buttons) alert.addButtonWithTitle(button.label)
  if (!page.items.length) return alert

  const width = 320
  const labels = []
  let height = 0
  function line(text, font, color, lines) {
    const field = $.NSTextField.wrappingLabelWithString(text)
    field.font = font
    field.textColor = color
    field.maximumNumberOfLines = lines
    field.preferredMaxLayoutWidth = width
    const box = field.cell.cellSizeForBounds($.NSMakeRect(0, 0, width, 2000))
    const h = Math.ceil(box.height)
    labels.push({ field, top: height, h })
    height += h + 2
  }
  for (const item of page.items) {
    if (labels.length) height += 10
    line(item.sender, $.NSFont.boldSystemFontOfSize(13), $.NSColor.labelColor, 1)
    line(item.details, $.NSFont.systemFontOfSize(11), $.NSColor.secondaryLabelColor, 1)
    line(item.body, $.NSFont.systemFontOfSize(13), $.NSColor.labelColor, 3)
  }
  const list = $.NSView.alloc.initWithFrame($.NSMakeRect(0, 0, width, height))
  for (const { field, top, h } of labels) {
    field.frame = $.NSMakeRect(0, height - top - h, width, h)
    list.addSubview(field)
  }
  alert.accessoryView = list
  return alert
}

function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const page = JSON.parse(
    ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)),
  )
  const app = $.NSApplication.sharedApplication
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
  const alert = makeAlert(page)
  app.activateIgnoringOtherApps(true)
  const selected = alert.runModal - $.NSAlertFirstButtonReturn
  return page.buttons[selected]?.action || 'close'
}
