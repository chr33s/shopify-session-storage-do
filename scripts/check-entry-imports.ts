// Fails if the package's main entry can reach a `cloudflare:` module, statically or through a lazy `import()`. That
// entry is the half of the package apps load outside workerd (a Node build step, a Vite config, a unit test), so
// `cloudflare:workers` may only be imported under `./durable-object`. Loading the entry in Node (the second check)
// misses an `import()` that only runs on some code path; walking the built graph catches it.
//
// Usage: node scripts/check-entry-imports.ts [entry ...]   (default: dist/index.js)

import { existsSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const entries = process.argv.length > 2 ? process.argv.slice(2) : ['dist/index.js']
const show = (file: string) => relative(process.cwd(), file)

// `import … from 'x'`, `export … from 'x'`, `import 'x'` and `import('x')`, once comments are gone (tsc keeps them,
// and `src/index.ts`'s header names the module in prose).
const SPECIFIER = /\bfrom\s*(['"])([^'"]+)\1|\bimport\s*(['"])([^'"]+)\3|\bimport\s*\(\s*(['"`])([^'"`]+)\5\s*\)/g
const stripComments = (source: string) => source.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/^\s*\/\/.*$/gm, '')

function specifiers(file: string): Array<string> {
  const source = stripComments(readFileSync(file, 'utf8'))
  return [...source.matchAll(SPECIFIER)].map((match) => match[2] ?? match[4] ?? match[6] ?? '')
}

let failures = 0
for (const entry of entries) {
  const root = resolve(entry)
  if (!existsSync(root)) {
    console.error(`::error::${entry} does not exist; build the package first`)
    failures++
    continue
  }

  // Breadth-first, remembering who imported each module so a hit can print the chain that reached it.
  const before = failures
  const importedBy = new Map<string, string | null>([[root, null]])
  const queue = [root]
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const specifier of specifiers(file)) {
      if (specifier.startsWith('cloudflare:')) {
        const chain: Array<string> = []
        for (let at: string | null | undefined = file; at; at = importedBy.get(at)) {
          chain.unshift(show(at))
        }
        console.error(`::error file=${show(file)}::${entry} imports ${specifier} via ${chain.join(' -> ')}`)
        failures++
      } else if (specifier.startsWith('.')) {
        const target = resolve(dirname(file), specifier)
        if (!existsSync(target)) {
          console.error(`::error file=${show(file)}::cannot resolve ${specifier} from ${show(file)}`)
          failures++
        } else if (!importedBy.has(target)) {
          importedBy.set(target, file)
          queue.push(target)
        }
      }
    }
  }
  if (failures > before) {
    continue
  }
  try {
    await import(pathToFileURL(root).href)
  } catch (error) {
    console.error(`::error file=${entry}::${entry} does not load in Node: ${String(error)}`)
    failures++
    continue
  }
  console.log(`${entry}: loads in Node; ${importedBy.size} modules reachable, none imports a cloudflare: module`)
}

process.exit(failures > 0 ? 1 : 0)
