import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigSystem } from './system.js'

vi.mock('../utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() } }))
let dir: string
beforeEach(() => {
  vi.stubEnv('EMS_PATH', '')
  dir = mkdtempSync(join(tmpdir(), 'config-effort-'))
  mkdirSync(join(dir, 'bots'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

function load(yaml: string) {
  writeFileSync(join(dir, 'shared.yaml'), `name: TestBot\ncontinuation_model: gpt-5.4-mini\n${yaml}`)
  return new ConfigSystem(dir).loadConfig({ botName: 'TestBot', guildId: 'test-guild', channelConfigs: [] })
}

it('passes effort through from YAML, and leaves it unset by default', () => {
  expect(load('effort: medium\n')).toMatchObject({ effort: 'medium' })
  expect(load('').effort).toBeUndefined()
})

it('rejects unknown effort levels', () => {
  expect(() => load('effort: extreme\n')).toThrow('effort must be')
})
