// Package metadata alone cannot preserve upstream copyright notices in a compiled artifact.
// Collect an intentionally conservative runtime superset; missing text stops packaging.
import { readFileSync, readdirSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const text = path => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
const json = path => JSON.parse(text(path))
const hash = value => createHash('sha256').update(value).digest('hex')
const noticeName = /^(licen[cs]e|unlicense|copying|copyright|notice|third[-_]?party[-_]?notices?)([.\-_]|$)/i
const licenseName = /^(licen[cs]e|unlicense|copying)([.\-_]|$)/i
function files(root, at = root) {
  return readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en')).flatMap(entry => {
    if (entry.name === 'node_modules' || entry.name === '.git') return []
    const path = join(at, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Notice source contains a symbolic link: ${relative(root, path)}`)
    if (entry.isDirectory()) return files(root, path)
    return noticeName.test(entry.name) ? [{ path, name: relative(root, path).replaceAll('\\', '/'), license: licenseName.test(entry.name) }] : []
  })
}
export function collect(mode, input, cache, fallbackFile) {
  const fallbacks = json(fallbackFile)
  let packages
  if (mode === 'web') {
    packages = Object.entries(json(join(input, 'package-lock.json')).packages)
      .filter(([path, item]) => path && !item.dev && !item.link)
      .map(([path, item]) => {
        const folder = resolve(input, path), installed = json(join(folder, 'package.json'))
        if (installed.version !== item.version) throw new Error(`Installed version differs from lockfile: ${path}`)
        return { name: installed.name, version: item.version, folder }
      })
  } else if (mode === 'nuget') {
    packages = Object.entries(json(input).libraries).filter(([, item]) => item.type === 'package')
      .map(([id, item]) => {
        const slash = id.lastIndexOf('/')
        return { name: id.slice(0, slash), version: id.slice(slash + 1), folder: resolve(cache, item.path) }
      })
  } else throw new Error('Expected web or nuget mode')
  const sections = ['Third-party licenses and notices\n\nComplete texts from resolved package contents and reviewed version-specific fallbacks.\nThis conservative dependency set may include code removed by bundling.\n']
  for (const pkg of packages.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, 'en'))) {
    const id = `${mode}:${pkg.name}@${pkg.version}`
    const prefix = `${mode}:${pkg.name}@`
    if (Object.keys(fallbacks).some(key => key.startsWith(prefix)) && !fallbacks[id]) throw new Error(`Review fallback for new package version: ${id}`)
    if (lstatSync(pkg.folder).isSymbolicLink()) throw new Error(`Package folder is a symbolic link: ${id}`)
    const found = files(pkg.folder)
    const parts = found.map(file => ({ name: file.name, body: text(file.path), license: file.license && !file.name.includes('/') }))
    for (const item of fallbacks[id] ?? []) {
      const body = text(resolve(dirname(fallbackFile), item.file))
      if (hash(body) !== item.sha256) throw new Error(`Fallback checksum mismatch: ${id}`)
      parts.push({ name: `Reviewed upstream text: ${item.source}`, body, license: true })
    }
    if (!parts.some(part => part.license && part.body.trim())) throw new Error(`Missing license text: ${id}`)
    sections.push(`\n${'='.repeat(72)}\n${pkg.name}@${pkg.version}\n`)
    for (const part of parts) sections.push(`\n--- ${part.name} (SHA256 ${hash(part.body)}) ---\n${part.body.trimEnd()}\n`)
  }
  return sections.join('')
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode = 'web', input = '.', output = 'dist/third-party-notices.txt', cache = '', fallback = join(dirname(fileURLToPath(import.meta.url)), '../third-party/fallbacks.json')] = process.argv.slice(2)
  const result = collect(mode, resolve(input), resolve(cache), resolve(fallback))
  mkdirSync(dirname(resolve(output)), { recursive: true })
  writeFileSync(output, result)
  if (mode === 'web') writeFileSync(join(dirname(resolve(output)), 'LICENSE.txt'), text(join(resolve(input), 'LICENSE.md')))
  console.log(`Verified: complete ${mode} dependency notices emitted (${Buffer.byteLength(result)} bytes).`)
}
