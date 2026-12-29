import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const EXPECTED_DSH_ENGINE = '>=0.3.0-rc.3 <0.5.0'

const DSH_VERSIONS_PASS = [
  '0.3.0-rc.3',
  '0.3.0-rc.5',
  '0.3.0',
  '0.4.0-alpha.1',
  '0.4.0-rc.1',
  '0.4.0',
]

const DSH_VERSIONS_FAIL = [
  '0.2.3-alpha.4',
  '0.3.0-rc.2',
  '0.5.0',
]

const REQUIRED_ENTRIES = [
  'package/package.json',
  'package/lib/index.js',
  'package/lib/index.d.ts',
  'package/lib/client.js',
  'package/cordis.patch.yml',
  'package/README.md',
  'package/LICENSE',
  'package/locale/en.json',
  'package/locale/zh.json',
]

const FORBIDDEN_PREFIXES = [
  'package/test/',
  'package/scripts/',
  'package/src/',
  'package/node_modules/',
  'package/.github/',
  'package/.git/',
]

const FORBIDDEN_EXACT = new Set([
  'package/package-lock.json',
  'package/tsconfig.json',
])

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseSemver(raw) {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) {
    throw new Error(`Invalid semantic version: ${JSON.stringify(raw)}`)
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]
      ? match[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id))
      : [],
  }
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai - bi
    if (aNum) return -1
    if (bNum) return 1
    return ai < bi ? -1 : 1
  }
  return 0
}

function satisfiesComparatorSet(version, set) {
  const tokens = set.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return false
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
    if (!match) return false
    const op = match[1] || '='
    const target = parseSemver(match[2])
    const cmp = compareSemver(version, target)
    if (op === '>=' && !(cmp >= 0)) return false
    if (op === '<=' && !(cmp <= 0)) return false
    if (op === '>' && !(cmp > 0)) return false
    if (op === '<' && !(cmp < 0)) return false
    if (op === '=' && !(cmp === 0)) return false
  }
  return true
}

/**
 * Evaluates a semver range with includePrerelease semantics matching DSH's
 * evaluatePluginCompatibility (semver.satisfies(version, range, { includePrerelease: true })).
 */
function satisfiesRange(versionRaw, range) {
  const version = parseSemver(versionRaw)
  return range.split('||').some((part) => satisfiesComparatorSet(version, part))
}

function collectExportTargets(exportsField) {
  const targets = []
  function walk(node) {
    if (typeof node === 'string') {
      if (!node.includes('*')) targets.push(node)
      return
    }
    if (node && typeof node === 'object') {
      for (const value of Object.values(node)) {
        walk(value)
      }
    }
  }
  walk(exportsField)
  return targets
}

function main() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-smart-retry-pack-'))
  try {
    execFileSync('npm', ['pack', '--silent', '--pack-destination', tmpDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    })

    const tarballs = readdirSync(tmpDir).filter((name) => name.endsWith('.tgz'))
    assert.equal(tarballs.length, 1, `Expected exactly 1 tarball in ${tmpDir}, found ${tarballs.length}`)
    const tarballName = tarballs[0]
    const tarballPath = path.join(tmpDir, tarballName)

    const rawList = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' })
    const entries = rawList
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^\.\//, ''))
      .filter(Boolean)
    const entrySet = new Set(entries)

    // 1. Verify all required files are present
    for (const required of REQUIRED_ENTRIES) {
      assert.ok(entrySet.has(required), `Missing required tarball entry: ${required}`)
    }

    // 2. Verify no forbidden files or directories leaked into the tarball
    for (const entry of entries) {
      for (const prefix of FORBIDDEN_PREFIXES) {
        assert.ok(
          !entry.startsWith(prefix),
          `Unexpected leaked tarball entry under ${prefix}: ${entry}`,
        )
      }
      assert.ok(!FORBIDDEN_EXACT.has(entry), `Unexpected leaked tarball entry: ${entry}`)
    }

    // 3. Inspect packed package.json
    const packedPkgRaw = execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], {
      encoding: 'utf8',
    })
    const pkg = JSON.parse(packedPkgRaw)

    assert.equal(pkg.name, 'dsh-smart-retry', 'Packed package.json name mismatch')
    assert.equal(
      pkg.engines?.dsh,
      EXPECTED_DSH_ENGINE,
      `Expected engines.dsh to be ${EXPECTED_DSH_ENGINE}, got ${JSON.stringify(pkg.engines?.dsh)}`,
    )

    // Verify no workspace: protocol leaks in dependency maps
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      const deps = pkg[section]
      if (!deps || typeof deps !== 'object') continue
      for (const [depName, spec] of Object.entries(deps)) {
        assert.ok(
          typeof spec === 'string' && !spec.startsWith('workspace:'),
          `Packed ${section}.${depName} must not use workspace: protocol (got ${JSON.stringify(spec)})`,
        )
      }
    }

    // Verify every non-wildcard exports target exists in the tarball
    for (const target of collectExportTargets(pkg.exports)) {
      const normalized = `package/${target.replace(/^\.\//, '')}`
      assert.ok(entrySet.has(normalized), `Export target missing from tarball: ${normalized}`)
    }

    // 4. Validate engines.dsh range against pass/fail DSH version matrix
    for (const version of DSH_VERSIONS_PASS) {
      assert.equal(
        satisfiesRange(version, pkg.engines.dsh),
        true,
        `engines.dsh (${pkg.engines.dsh}) must accept ${version}`,
      )
    }
    for (const version of DSH_VERSIONS_FAIL) {
      assert.equal(
        satisfiesRange(version, pkg.engines.dsh),
        false,
        `engines.dsh (${pkg.engines.dsh}) must reject ${version}`,
      )
    }

    // 5. Inspect packed cordis.patch.yml
    const patchRaw = execFileSync('tar', ['-xOf', tarballPath, 'package/cordis.patch.yml'], {
      encoding: 'utf8',
    })
    assert.match(
      patchRaw,
      /name:\s*'dsh-smart-retry'/,
      "Packed cordis.patch.yml must reference name: 'dsh-smart-retry'",
    )

    console.log(
      [
        `verify:pack OK (${tarballName})`,
        `  files: ${entries.length} entries (required ${REQUIRED_ENTRIES.length} present, 0 forbidden leaks)`,
        `  engines.dsh: ${pkg.engines.dsh} (${DSH_VERSIONS_PASS.length} pass, ${DSH_VERSIONS_FAIL.length} fail)`,
        `  cordis.patch.yml: references 'dsh-smart-retry'`,
      ].join('\n'),
    )
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

main()
