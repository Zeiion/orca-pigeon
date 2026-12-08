import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const bundled = join(root, 'bin', 'pigeon')
const storage = resolve(process.env.PIGEON_HOME || join(os.homedir(), '.pigeon'), 'receivers')
const run = promisify(execFile)
const releases = {
  'darwin-arm64': {
    sourceDigest: '5c50d9a388417c00367fb7ebbf927c2ecc0b6f65bca8c0bda36ed580c27ec959',
    url: 'https://github.com/Zeiion/orca-pigeon/releases/download/v0.1.3/Pigeon-receiver-macOS-arm64.zip',
    sha256: '18b053d71c38eacd32959bb7dddae1dde0a97d43f5f9bfcd3555daac905b51d4',
  },
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function receiverSource() {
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
  const digest = hash.digest('hex')
  const platform = `${process.platform}-${process.arch}`
  const release = releases[platform]
  return {
    key: `${version}-${platform}-${digest}`,
    release: release?.sourceDigest === digest ? release : undefined,
  }
}

function locate() {
  if (process.env.PIGEON_BIN) return { path: resolve(process.env.PIGEON_BIN) }
  if (executable(bundled)) return { path: bundled }
  try {
    const { key, release } = receiverSource()
    const cache = join(storage, key)
    return { path: join(cache, 'bin', 'pigeon'), key, cache, release }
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
  const setup = status.state === 'ready' ? { state: 'missing', detail: '' } : { ...status }
  return receiver.release ? { ...setup, prebuilt: true } : setup
}

async function download(staging, release) {
  const archive = join(staging, 'release.zip')
  await run('/usr/bin/curl', [
    '--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
    '--proto-redir', '=https', '--connect-timeout', '15', '--max-time', '120',
    '--max-filesize', '33554432', '--output', archive, release.url,
  ]).catch((error) => {
    throw Error(error.stderr?.trim() || 'Receiver download failed.')
  })
  const digest = createHash('sha256').update(await readFile(archive)).digest('hex')
  if (digest !== release.sha256) throw Error('The receiver download failed its SHA-256 check.')
  const { stdout } = await run('/usr/bin/unzip', ['-p', archive, 'Pigeon/bin/pigeon'], {
    encoding: 'buffer', maxBuffer: 32 * 1024 * 1024,
  })
  await mkdir(join(staging, 'bin'))
  await writeFile(join(staging, 'bin', 'pigeon'), stdout, { mode: 0o700 })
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
    if (receiver.release) await download(staging, receiver.release)
    else await compile(staging)
    if (receiverSource().key !== receiver.key) throw Error('The plugin was updated during setup. Reopen Pigeon.')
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
  if (state === 'ready' || state === 'error') listeners.clear()
}

export function startReceiverSetup(onChange) {
  const current = receiverSetup()
  if (current.state === 'ready') return current
  if (typeof onChange === 'function') listeners.add(onChange)
  if (current.state === 'missing' || current.state === 'error') {
    publish(receiver.release ? 'downloading' : 'building')
    install().then(() => publish('ready'), (error) => publish('error', error.message))
  }
  return receiverSetup()
}
