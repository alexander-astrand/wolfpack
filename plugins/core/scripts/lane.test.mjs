import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { missingDeps, pickPort } from './lane.mjs'

const script = fileURLToPath(new URL('./lane.mjs', import.meta.url))
const git = (cwd, ...args) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim()
const lane = (cwd, ...args) => spawnSync('node', [script, ...args], { cwd, encoding: 'utf8' })

// A main checkout `App` in a temp folder, with a kit.json, an env file, a
// lock file and an installed node_modules.
function repo({ kit = { project: { devPort: 7300 } }, modules = true, lock = '{"lockfileVersion":3}\n' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'lane-'))) // git prints /private/var on macOS
  const main = join(root, 'App')
  mkdirSync(join(main, '.claude'), { recursive: true })
  git(root, 'init', '-q', '-b', 'main', main)
  writeFileSync(join(main, '.claude', 'kit.json'), JSON.stringify(kit))
  writeFileSync(join(main, 'package.json'), '{"name":"app"}\n')
  writeFileSync(join(main, 'package-lock.json'), lock)
  writeFileSync(join(main, '.gitignore'), 'node_modules/\n.env.local\n')
  git(main, 'add', '.')
  git(main, 'commit', '-q', '-m', 'init')
  writeFileSync(join(main, '.env.local'), 'X=1\n')
  if (modules) {
    mkdirSync(join(main, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(main, 'node_modules', 'dep', 'package.json'), '{"name":"dep"}\n')
  }
  return { root, main }
}

describe('lane', () => {
  it('adds a lane beside the checkout with env, cloned deps and its own port', () => {
    const { root, main } = repo()
    const r = lane(main, 'add', 'e2c')
    expect(r.status, r.stderr).toBe(0)
    const path = join(root, 'App-lanes', 'e2c')
    expect(r.stdout.trim()).toBe(`lane e2c: ${path} port 7301 branch e2c (deps cloned, env copied, db skipped)`)
    expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe('X=1\n')
    // A real folder, not a link (Turbopack refuses a node_modules outside the root), and the lane's own.
    expect(lstatSync(join(path, 'node_modules')).isDirectory()).toBe(true)
    expect(existsSync(join(path, 'node_modules', 'dep', 'package.json'))).toBe(true)
    writeFileSync(join(path, 'node_modules', 'dep', 'lane-only.js'), '')
    expect(existsSync(join(main, 'node_modules', 'dep', 'lane-only.js'))).toBe(false)
    expect(git(path, 'status', '--porcelain')).toBe('')
    expect(git(path, 'branch', '--show-current')).toBe('e2c')
    // A second lane skips the first one's port; --port wins.
    expect(lane(main, 'add', 'two').stdout).toMatch(/port 7302 branch two/)
    expect(lane(main, 'add', 'three', '--port', '9001', '--branch', 'feat').stdout).toMatch(/port 9001 branch feat/)
    expect(lane(main, 'add', 'e2c').stderr).toMatch(/already exists/)
    const listed = lane(path, 'list').stdout.trim().split('\n')
    expect(listed).toHaveLength(3)
    expect(listed[0]).toMatch(/^e2c .* port 7301 branch e2c clean$/)
  })

  it('installs when there is nothing to link', () => {
    const { main } = repo({ kit: { project: { install: 'mkdir node_modules' } }, modules: false })
    const r = lane(main, 'add', 'x', '--base', 'main')
    expect(r.stdout).toMatch(/port 5174 branch x \(deps installed \(mkdir node_modules\)/)
  })

  // Burrow V2.8: main's node_modules lacked astronomy-engine, and every lane that shared it failed.
  it("installs instead of cloning when main's node_modules lacks a package the lock names", () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'app' },
        'node_modules/dep': { version: '1.0.0' },
        'node_modules/astronomy-engine': { version: '2.1.19' },
        'node_modules/@next/swc-linux-x64-gnu': { version: '15.0.0', optional: true },
        'node_modules/dep/node_modules/inner': { version: '1.0.0' },
      },
    })
    const { main } = repo({ kit: { project: { devPort: 7300, install: 'mkdir node_modules' } }, lock })
    expect(missingDeps(main)).toEqual(['astronomy-engine'])
    const r = lane(main, 'add', 'x')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/\(deps installed \(mkdir node_modules; main's node_modules lacks astronomy-engine\)/)
    expect(lane(main, 'add', 'y', '--no-install').stdout).toMatch(/deps skipped; main's node_modules lacks astronomy-engine/)
  })

  it("copies main's gitignored supabase/**/.env into the lane and names it, but not a tracked one", () => {
    const { root, main } = repo()
    mkdirSync(join(main, 'supabase', 'functions'), { recursive: true })
    writeFileSync(join(main, 'supabase', '.gitignore'), 'functions/.env\n')
    writeFileSync(join(main, 'supabase', '.env'), 'TRACKED=1\n')
    git(main, 'add', 'supabase')
    git(main, 'commit', '-q', '-m', 'supabase')
    writeFileSync(join(main, 'supabase', 'functions', '.env'), 'ANTHROPIC_API_KEY=sk-secret\n')
    const r = lane(main, 'add', 'k')
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/env copied \+ supabase\/functions\/\.env, db/)
    expect(r.stdout).not.toContain('sk-secret')
    const path = join(root, 'App-lanes', 'k')
    expect(readFileSync(join(path, 'supabase', 'functions', '.env'), 'utf8')).toBe('ANTHROPIC_API_KEY=sk-secret\n')
    expect(git(path, 'status', '--porcelain')).toBe('')
  })

  // Kit 1.7 review: a failed install used to leave a half lane that a retry called "already exists".
  it('says the lane was made and how to clear it when the install fails', () => {
    const { root, main } = repo({ kit: { project: { install: 'exit 3' } }, modules: false })
    const r = lane(main, 'add', 'y', '--base', 'main')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(new RegExp(`Lane "y" made at ${join(root, 'App-lanes', 'y')}, but setting it up failed .*run \`lane.mjs remove y\`, then add it again`))
    expect(lane(main, 'remove', 'y').status).toBe(0)
    expect(lane(main, 'add', 'y', '--base', 'main', '--no-install').status).toBe(0)
    // The registry was written whole, with no temp file left beside it.
    const common = join(main, '.git')
    expect(JSON.parse(readFileSync(join(common, 'wolfpack-lanes.json'), 'utf8')).y.port).toBe(5174)
    expect(existsSync(join(common, `wolfpack-lanes.json.${process.pid}.tmp`))).toBe(false)
  })

  it('removes a clean lane, keeps the branch, and refuses a dirty one', () => {
    const { root, main } = repo()
    lane(main, 'add', 'a')
    lane(main, 'add', 'b')
    const a = join(root, 'App-lanes', 'a')
    writeFileSync(join(a, 'work.txt'), 'unsaved\n')
    const refused = lane(main, 'remove', 'a')
    expect(refused.status).toBe(1)
    expect(refused.stderr).toMatch(/has changes[\s\S]*work\.txt/)
    expect(existsSync(a)).toBe(true)
    git(a, 'add', 'work.txt')
    git(a, 'commit', '-q', '-m', 'work')
    expect(lane(main, 'remove', 'a').stdout).toMatch(/lane a removed: .* \(branch a kept\)/)
    expect(git(main, 'log', '-1', '--format=%s', 'a')).toBe('work')
    expect(existsSync(join(main, 'node_modules', 'dep'))).toBe(true)
    lane(main, 'remove', 'b')
    expect(existsSync(join(root, 'App-lanes'))).toBe(false)
    expect(lane(main, 'list').stdout.trim()).toBe('No lanes.')
    expect(lane(main, 'remove', 'b').stderr).toMatch(/No lane "b"/)
  })

  it('skips taken and busy ports', async () => {
    const busy = new Set([5175])
    expect(await pickPort(null, new Set([5174]), async (p) => !busy.has(p))).toBe(5176)
  })
})
