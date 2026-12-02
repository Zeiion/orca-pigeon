import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import os from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const bundled = join(root, 'bin', 'pigeon')
const storage = resolve(process.env.PIGEON_HOME || join(os.homedir(), '.pigeon'), 'receivers')

function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function sourceKey() {
  const { version } = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) throw Error('Invalid plugin version')
  const inputs = ['Cargo.toml', 'Cargo.lock']
  if (existsSync(join(root, 'build.rs'))) inputs.push('build.rs')
  function collect(directory) {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) collect(path)
      else if (/\.(rs|sql|md|json|sh)$/.test(entry.name)) inputs.push(path)
    }
  }
  collect('src')
  const hash = createHash('sha256')
  for (const path of inputs.sort()) {
    const contents = readFileSync(join(root, path))
    hash.update(path + '\0' + contents.length + '\0').update(contents)
  }
  return [version, process.platform, process.arch, hash.digest('hex')].join('-')
}

function locate() {
  if (process.env.PIGEON_BIN) return { path: resolve(process.env.PIGEON_BIN) }
  if (executable(bundled)) return { path: bundled }
  try {
    const key = sourceKey()
    const cache = join(storage, key)
    return { path: join(cache, 'bin', 'pigeon'), key, cache }
  } catch (error) {
    return { path: bundled, error: 'Receiver sources are unavailable: ' + error.message }
  }
}

const receiver = locate()
export const receiverPath = receiver.path
let status = { state: 'missing', detail: '' }
const listeners = new Set()

export function receiverSetup() {
  if (executable(receiverPath)) return { state: 'ready', detail: '' }
  return status.state === 'ready' ? { state: 'missing', detail: '' } : { ...status }
}

async function compile(staging) {
  const dirs = [...new Set([
    ...(process.env.PATH || '').split(delimiter).filter(isAbsolute),
    join(os.homedir(), '.cargo', 'bin'),
  ])]
  const cargo = dirs.map((dir) => join(dir, 'cargo')).find(executable)
  if (!cargo) throw Error('Cargo was not found in PATH or ~/.cargo/bin.')
  // Cargo locks this target directory across workers. Each installation publishes its own
  // finished executable atomically, including when another worker is compiling the same source.
  const args = ['install', '--locked', '--path', root, '--root', staging,
    '--target-dir', join(receiver.cache, 'target')]
  await new Promise((done, reject) => {
    const child = spawn(cargo, args, {
      cwd: root,
      env: { ...process.env, PATH: dirs.join(delimiter) },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let tail = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (part) => { tail = (tail + part).slice(-4096) })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code === 0) done()
      else reject(Error(tail.trim() || 'Cargo exited with ' + (signal || code)))
    })
  })
}

async function install() {
  if (!receiver.cache) throw Error(receiver.error || 'PIGEON_BIN does not point to an executable.')
  await mkdir(join(receiver.cache, 'bin'), { recursive: true, mode: 0o700 })
  if (executable(receiverPath)) return
  const staging = await mkdtemp(join(receiver.cache, '.install-'))
  try {
    await compile(staging)
    if (sourceKey() !== receiver.key) throw Error('The plugin was updated during setup. Reopen Pigeon.')
    const binary = join(staging, 'bin', 'pigeon')
    if (!executable(binary)) throw Error('Cargo did not install an executable receiver.')
    await rename(binary, receiverPath)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

function publish(state, detail = '') {
  status = { state, detail }
  for (const notify of listeners) {
    const update = { ...status }
    Promise.resolve().then(() => notify(update)).catch(() => {})
  }
  if (state !== 'building') listeners.clear()
}

export function startReceiverSetup(onChange) {
  const current = receiverSetup()
  if (current.state === 'ready') return current
  if (typeof onChange === 'function') listeners.add(onChange)
  if (current.state !== 'building') {
    publish('building')
    install().then(() => publish('ready'), (error) => publish('error', error.message))
  }
  return receiverSetup()
}
