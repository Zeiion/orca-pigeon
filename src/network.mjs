export function socketAddress(ip, port) {
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`
}

export function splitAddress(address) {
  const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(address)
  return match ? { ip: match[1] || match[2], port: match[3] } : {}
}

// Match the receiver's LAN policy. IPv6 link-local URLs need a zone on the recipient's machine.
export function interfaceOptions(interfaces) {
  const seen = new Set()
  const options = []
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const { address, family } of entries || []) {
      if (seen.has(address)) continue
      if (family === 'IPv6') {
        if (address !== '::1' && !/^f[cd][0-9a-f]{2}:/i.test(address)) continue
      } else if (family === 'IPv4') {
        const [a, b] = address.split('.').map(Number)
        if (
          !(
            a === 10 ||
            a === 127 ||
            (a === 192 && b === 168) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254)
          )
        )
          continue
      } else continue
      seen.add(address)
      const local = address === '::1' || address.startsWith('127.')
      options.push({
        value: address,
        label: `${name} · ${family} · ${address}${local ? '（仅本机）' : ''}`,
      })
    }
  }
  return options
}
