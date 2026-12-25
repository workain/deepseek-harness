// Pre-build only. Reports built lib/ files that a package's `files` list leaves out of its tarball,
// and relative imports in packed scripts that point at a file the tarball does not contain.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative } from 'node:path'

const [root, control, ...packs] = process.argv.slice(2)
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.name === 'node_modules' ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
const homes = new Map()
for (const f of execFileSync('git', ['ls-files', '-z', '--', '*package.json'], { cwd: root, encoding: 'utf8', maxBuffer: 1e8 }).split('\0').filter(f => /(^|\/)package\.json$/.test(f))) {
  try { const n = JSON.parse(readFileSync(join(root, f), 'utf8')).name; if (n) homes.set(n, dirname(join(root, f))) } catch {}
}
const specifier = /(?:\bfrom|\bimport|\brequire|\bnew URL)\s*\(?\s*(["'`])(\.{1,2}\/[^"'`\n$]+)\1/g

function inspect(files, read, built) {
  const packed = new Set(files)
  const left = built.filter(f => !packed.has(f))
  const broken = []
  let imports = 0
  for (const f of files.filter(f => /\.[cm]?js$/.test(f) && !f.startsWith('src/'))) {
    for (const m of read(f).matchAll(specifier)) {
      imports++
      const t = posix.normalize(posix.join(posix.dirname(f), m[2].replace(/[?#].*$/, '')))
      if (![t, `${t}.js`, `${t}.cjs`, `${t}.json`, `${t}/index.js`].some(c => packed.has(c)) && !files.some(p => p.startsWith(`${t.replace(/\/$/, '')}/`))) broken.push(`${f} -> ${m[2]}`)
    }
  }
  return { left, broken, imports }
}

let packages = 0, withLib = 0, scripts = 0, imports = 0, controlSeen = false
for (const dir of packs) for (const tgz of readdirSync(dir).filter(f => f.endsWith('.tgz')).sort()) {
  const out = mkdtempSync(join(tmpdir(), 'audit-'))
  execFileSync('tar', ['-xzf', join(dir, tgz), '-C', out])
  const base = join(out, 'package')
  const files = walk(base).map(f => relative(base, f))
  const name = JSON.parse(readFileSync(join(base, 'package.json'), 'utf8')).name
  const lib = homes.has(name) ? join(homes.get(name), 'lib') : ''
  const built = lib && existsSync(lib) && statSync(lib).isDirectory()
    ? walk(lib).map(f => `lib/${relative(lib, f)}`).filter(f => !f.startsWith('lib/types/') && !/\.(map|tsbuildinfo)$/.test(f)) : []
  const read = f => readFileSync(join(base, f), 'utf8')
  const r = inspect(files, read, built)
  packages++; if (built.length) withLib++; scripts += files.filter(f => /\.[cm]?js$/.test(f) && !f.startsWith('src/')).length; imports += r.imports
  for (const f of r.left) console.log(`NOT PACKED  ${name}  ${f}`)
  for (const f of r.broken) console.log(`UNRESOLVED  ${name}  ${f}`)
  if (name === control) {
    const c = inspect(files.filter(f => !/^lib\/output-.*\.js$/.test(f)), read, built)
    controlSeen = c.left.length > 0 && c.broken.length > 0
    console.log(`CONTROL     ${name} without lib/output-*.js: ${JSON.stringify(c)}`)
  }
}
console.log(`AUDIT ${packages} tarballs, ${withLib} with a built lib/, ${scripts} packed scripts, ${imports} relative references; control ${controlSeen ? 'noticed' : 'NOT NOTICED'}`)
process.exitCode = controlSeen ? 0 : 1
