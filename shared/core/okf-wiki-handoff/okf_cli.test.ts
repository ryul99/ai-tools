import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { ensureOkf, locateOkf, OKF_CONCURRENCY, OKF_SOURCE, withOkfSlot } from './okf_cli.ts'
import type { Run } from './okf_cli.ts'

type Result = Awaited<ReturnType<Run>>
const success = (stdout = ''): Result => ({ exitCode: 0, stdout, stderr: '' })

function environment(options: {
  onPath?: string
  versions?: Record<string, Result | Error>
  installedVersion?: string
  installResult?: Result
} = {}) {
  const versions = new Map(Object.entries(options.versions ?? {}))
  const installs: string[][] = []
  const run: Run = async argv => {
    if (argv[0] === 'where') return { exitCode: 1, stdout: '', stderr: '' }
    if (argv[0] === 'sh') return options.onPath ? success(`${options.onPath}\n`) : { exitCode: 1, stdout: '', stderr: '' }
    if (argv[0] === 'uv' && argv[2] === 'dir') return success('/uv/bin\n')
    if (argv[0] === 'uv' && argv[2] === 'install') {
      installs.push([...argv])
      if (options.installedVersion !== undefined) {
        versions.set('/uv/bin/okf', success(`okf ${options.installedVersion}\n`))
      }
      return options.installResult ?? success()
    }
    assert.equal(argv[1], '--version')
    const result = versions.get(argv[0])
    if (result === undefined) throw new Error('ENOENT')
    if (result instanceof Error) throw result
    return result
  }

  return { run, installs }
}

for (const version of ['0.3.0', '0.3.1', '0.10.0', '1.0.0']) {
  test(`uses installed okf ${version} without reinstalling`, async () => {
    const env = environment({ onPath: '/usr/bin/okf', versions: { '/usr/bin/okf': success(`okf ${version}\n`) } })

    assert.deepEqual(await ensureOkf(env.run), { path: '/usr/bin/okf', isOnPath: true, isInstalled: false })
    assert.deepEqual(env.installs, [])
  })
}

for (const [name, result] of [
  ['old version', success('okf 0.2.99\n')],
  ['prerelease', success('okf 0.3.0rc1\n')],
  ['unknown output', success('okf development\n')],
  ['empty output', success()],
  ['failed check', { exitCode: 1, stdout: 'okf 0.3.0\n', stderr: 'broken installation' }],
  ['cannot start', new Error('permission denied')],
] satisfies [string, Result | Error][]) {
  test(`reports ${name} instead of reinstalling or treating it as missing`, async () => {
    const env = environment({ onPath: '/usr/bin/okf', versions: { '/usr/bin/okf': result } })
    const setup = await ensureOkf(env.run)

    assert.ok('error' in setup)
    assert.match(setup.error, /0\.3\.0 or newer/)
    assert.match(setup.error, /\/usr\/bin\/okf/)
    assert.ok(setup.error.includes(`uv tool install --force ${OKF_SOURCE}`))
    assert.deepEqual(env.installs, [])
    await assert.rejects(locateOkf(env.run), /0\.3\.0 or newer/)
  })
}

test('finds and verifies okf in uv bin when it is off PATH', async () => {
  const env = environment({ versions: { '/uv/bin/okf': success('okf 0.3.0\n') } })

  assert.deepEqual(await locateOkf(env.run), { path: '/uv/bin/okf', isOnPath: false })
})

test('does not hide an old uv-installed binary by installing over it', async () => {
  const env = environment({ versions: { '/uv/bin/okf': success('okf 0.2.0\n') } })
  const setup = await ensureOkf(env.run)

  assert.ok('error' in setup)
  assert.match(setup.error, /found 0\.2\.0/)
  assert.deepEqual(env.installs, [])
})

test('installs the published tag only when missing, then verifies it', async () => {
  const env = environment({ installedVersion: '0.3.0' })

  assert.deepEqual(await ensureOkf(env.run), { path: '/uv/bin/okf', isOnPath: false, isInstalled: true })
  assert.deepEqual(env.installs, [['uv', 'tool', 'install', 'git+https://github.com/ryul99/okf-wiki.git@v0.3.0']])
})

test('reports a successful install that still cannot be located', async () => {
  const env = environment()
  assert.equal(await locateOkf(env.run), undefined)
  const setup = await ensureOkf(env.run)

  assert.ok('error' in setup)
  assert.match(setup.error, /neither on the PATH nor/)
})

test('rejects an incompatible binary after installation', async () => {
  const env = environment({ installedVersion: '0.2.0' })
  const setup = await ensureOkf(env.run)

  assert.ok('error' in setup)
  assert.match(setup.error, /found 0\.2\.0/)
})

test('reports install failures', async () => {
  const env = environment({ installResult: { exitCode: 1, stdout: '', stderr: 'network unavailable' } })
  const setup = await ensureOkf(env.run)

  assert.ok('error' in setup)
  assert.match(setup.error, /network unavailable/)
  assert.ok(setup.error.includes(OKF_SOURCE))
})

test('verifies the executable reported by Windows where', async () => {
  const env = environment({ versions: { 'C:\\Tools\\okf.exe': success('okf 0.3.0\r\n') } })
  const run: Run = (argv, timeout) => argv[0] === 'where'
    ? Promise.resolve(success('C:\\Tools\\okf.cmd\r\nC:\\Tools\\okf.exe\r\n'))
    : env.run(argv, timeout)

  assert.deepEqual(await locateOkf(run), { path: 'C:\\Tools\\okf.exe', isOnPath: true })
})

test('overlapping batches share a concurrency budget and release slots after failures', async () => {
  let active = 0
  let peak = 0
  const batch = (fails: boolean) => Promise.allSettled(Array.from({ length: OKF_CONCURRENCY * 2 }, (_, index) =>
    withOkfSlot(async () => {
      active += 1
      peak = Math.max(peak, active)
      try {
        await setImmediate()
        if (fails && index === 0) throw new Error('command failed')
        return index
      } finally {
        active -= 1
      }
    }),
  ))

  const [first, second] = await Promise.all([batch(true), batch(false)])
  assert.equal(peak, OKF_CONCURRENCY)
  assert.equal(active, 0)
  assert.equal(first.filter(result => result.status === 'rejected').length, 1)
  assert.deepEqual(second, Array.from({ length: OKF_CONCURRENCY * 2 }, (_, value) => ({ status: 'fulfilled', value })))
  await assert.rejects(withOkfSlot(() => { throw new Error('spawn failed') }), /spawn failed/)
  assert.equal(await withOkfSlot(async () => 'next command'), 'next command')
})
