import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

function launch(module) {
  let finish
  const completed = new Promise((resolve) => { finish = resolve })
  const initial = module.startReceiverSetup((update) => {
    if (update.state !== 'building') finish(update)
  })
  assert.equal(initial.state, 'building')
  return completed
}

test('the source receiver builds on request, retries, and caches by source', { timeout: 120000 }, async (t) => {
  const area = await realpath(await mkdtemp(join(os.tmpdir(), 'pigeon setup ')))
  t.after(() => rm(area, { recursive: true, force: true }))
  const root = join(area, 'plugin')
  const profile = join(area, 'profile')
  const toolHome = join(area, 'tools')
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['PATH', 'PIGEON_HOME', 'PIGEON_BIN', 'PIGEON_TEST_BUILD_LOG']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  t.mock.method(os, 'homedir', () => toolHome)
  process.env.PIGEON_HOME = profile
  delete process.env.PIGEON_BIN
  process.env.PATH = join(area, 'empty-path')
  process.env.PIGEON_TEST_BUILD_LOG = join(area, 'compilations')

  await mkdir(join(root, 'src'), { recursive: true })
  const modulePath = join(root, 'src', 'receiver.mjs')
  await copyFile(new URL('../src/receiver.mjs', import.meta.url), modulePath)
  const load = (id) => import(pathToFileURL(modulePath).href + '?' + id)
  await writeFile(join(root, 'orca-plugin.json'), JSON.stringify({ version: '0.0.1' }))
  await writeFile(join(root, 'Cargo.toml'), '[package]\nname="pigeon"\nversion="0.0.1"\nedition="2021"\n')
  await writeFile(join(root, 'Cargo.lock'), 'version = 3\n\n[[package]]\nname = "pigeon"\nversion = "0.0.1"\n')
  await writeFile(join(root, 'src/main.rs'), 'fn main() { println!("fixture receiver"); }\n')
  await writeFile(join(root, 'build.rs'), `use std::{fs::OpenOptions, io::Write};
fn main() {
    println!("cargo:rerun-if-changed=src/main.rs");
    let path = std::env::var_os("PIGEON_TEST_BUILD_LOG").unwrap();
    writeln!(OpenOptions::new().create(true).append(true).open(path).unwrap(), "built").unwrap();
}
`)

  const first = await load('first')
  assert.deepEqual(first.receiverSetup(), { state: 'missing', detail: '' })
  assert.equal(existsSync(profile), false)
  assert.match((await launch(first)).detail, /Cargo was not found/)
  assert.equal(first.receiverSetup().state, 'error')

  const guiCargo = join(toolHome, '.cargo/bin/cargo')
  await mkdir(join(toolHome, '.cargo/bin'), { recursive: true })
  await writeFile(guiCargo, '#!' + process.execPath + '\nprocess.stderr.write("x".repeat(12000) + "fixture failure"); process.exitCode = 1\n')
  await chmod(guiCargo, 0o755)
  const failed = await launch(first)
  assert.equal(failed.state, 'error')
  assert.match(failed.detail, /fixture failure$/)
  assert.ok(failed.detail.length <= 4096)

  await rm(guiCargo)
  process.env.PATH = env.PATH
  const second = await load('second')
  const completed = await Promise.all([launch(first), launch(first), launch(second)])
  assert.deepEqual(completed.map((result) => result.state), ['ready', 'ready', 'ready'], completed)
  assert.equal(first.receiverPath, second.receiverPath)
  assert.equal(await readFile(process.env.PIGEON_TEST_BUILD_LOG, 'utf8'), 'built\n')
  assert.equal(execFileSync(first.receiverPath, { encoding: 'utf8' }).trim(), 'fixture receiver')
  assert.equal(existsSync(join(profile, 'inbox.sqlite3')), false)
  assert.equal((await load('restart')).receiverSetup().state, 'ready')

  await appendFile(join(root, 'src/main.rs'), '// updated source\n')
  const changed = await load('updated')
  assert.notEqual(changed.receiverPath, first.receiverPath)
  assert.equal(changed.receiverSetup().state, 'missing')

  const bundled = join(root, 'bin/pigeon')
  await mkdir(join(root, 'bin'))
  await copyFile(first.receiverPath, bundled)
  await chmod(bundled, 0o755)
  const offline = await load('bundled')
  assert.equal(offline.receiverPath, bundled)
  assert.equal(offline.startReceiverSetup().state, 'ready')
  process.env.PIGEON_BIN = first.receiverPath
  assert.equal((await load('override')).receiverPath, first.receiverPath)
})
