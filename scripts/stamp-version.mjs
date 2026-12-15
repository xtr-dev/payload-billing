// Writes the version of package.json into dist/version.js, where the source has a placeholder.
// Part of `pnpm build`. See src/version.ts for why the version is not read at run time.
import { readFile, writeFile } from 'node:fs/promises'

const placeholder = '0.0.0-source'
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const file = 'dist/version.js'
const built = await readFile(file, 'utf8')
if (built.split(placeholder).length !== 2) {
  throw new Error(`Expected ${file} to contain the placeholder ${placeholder} exactly once`)
}
await writeFile(file, built.replace(placeholder, version))
console.log(`Stamped ${file} with version ${version}`)
