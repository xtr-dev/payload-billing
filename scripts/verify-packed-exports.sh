#!/bin/sh

# Packs the package, unpacks the tarball into an empty ESM project and imports every
# subpath in the published `exports` map, so an export that points at a file missing
# from the tarball fails here instead of in a consumer's build.

set -eu

repository_directory="$(pwd)"
consumer_directory="$(mktemp -d -t payload-billing-esm-XXXXXX)"
trap 'rm -rf "$consumer_directory"' EXIT

package_tarball="$(pnpm pack --pack-destination "$consumer_directory" | tail -n 1)"

cd "$consumer_directory"
printf '%s' '{ "name": "payload-billing-esm-consumer", "private": true, "type": "module" }' > package.json

# The tarball is unpacked where a package manager would put it, rather than installed: an
# install would fetch the package's dependency from the registry, and this check is about the
# tarball's own files. Every file of an npm tarball is under `package/`.
mkdir -p node_modules/@xtr-dev/payload-billing
tar -xzf "$package_tarball" -C node_modules/@xtr-dev/payload-billing --strip-components=1

# The consumer borrows the repository's copies of the packages the entry points import at run
# time: the package's one dependency, and Payload, which is a peer dependency that every host
# has installed (the plugin throws Payload's APIError, so it imports the class). Their own
# imports resolve from where those copies really live.
ln -s "$repository_directory/node_modules/@xtr-dev/payload-tx" node_modules/@xtr-dev/payload-tx
ln -s "$repository_directory/node_modules/payload" node_modules/payload

node --input-type=module --eval '
  import { existsSync } from "node:fs"
  import { readdir, readFile } from "node:fs/promises"
  import { join } from "node:path"

  const packageDirectory = "node_modules/@xtr-dev/payload-billing"
  const packageJson = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"))

  // The package ships no React components: the placeholder /client and /rsc entry points
  // were removed, and React must not come back as a peer dependency without a real import.
  const expectedSubpaths = [".", "./mollie", "./pdf", "./stripe"]
  const publishedSubpaths = Object.keys(packageJson.exports).sort()
  if (JSON.stringify(publishedSubpaths) !== JSON.stringify(expectedSubpaths)) {
    throw new Error(`Expected exports ${expectedSubpaths.join(", ")} but the tarball has ${publishedSubpaths.join(", ")}`)
  }
  if (packageJson.peerDependencies?.react) {
    throw new Error("The package has no React import, so it must not declare a react peer dependency")
  }

  // Every condition of every export (import, types, default) has to point at a packed file.
  for (const [subpath, conditions] of Object.entries(packageJson.exports)) {
    for (const [condition, target] of Object.entries(conditions)) {
      if (!existsSync(join(packageDirectory, target))) {
        throw new Error(`Export "${subpath}" (${condition}) points at ${target}, which is not in the tarball`)
      }
    }
  }

  // The incremental build state of tsc is a megabyte that no host reads. "pnpm typecheck"
  // used to write it into dist/, and the release packs dist/ as the checks left it.
  const packedFiles = await readdir(packageDirectory, { recursive: true })
  const buildInfoFiles = packedFiles.filter((file) => file.endsWith(".tsbuildinfo"))
  if (buildInfoFiles.length > 0) {
    throw new Error(`The tarball contains TypeScript build state: ${buildInfoFiles.join(", ")}`)
  }

  // A declaration map points an editor from a .d.ts file to the TypeScript source it was built
  // from. The package publishes dist/ without src/, so those maps would point at files that are
  // not there. Source maps (.js.map) embed their source and stay.
  const declarationMaps = packedFiles.filter((file) => file.endsWith(".d.ts.map"))
  if (declarationMaps.length > 0) {
    throw new Error(`The tarball contains declaration maps: ${declarationMaps.join(", ")}`)
  }

  const importSpecifiers = publishedSubpaths.map((subpath) =>
    subpath === "." ? packageJson.name : `${packageJson.name}/${subpath.slice(2)}`,
  )
  await Promise.all(importSpecifiers.map((specifier) => import(specifier)))

  // The Mollie entry point exports the provider and nothing else. The status mapping the
  // provider uses is internal, so a host cannot come to depend on it.
  const mollieExports = Object.keys(await import(`${packageJson.name}/mollie`)).sort()
  if (JSON.stringify(mollieExports) !== JSON.stringify(["mollieProvider"])) {
    throw new Error(`Expected ${packageJson.name}/mollie to export mollieProvider but it exports ${mollieExports.join(", ")}`)
  }

  // The provider SDKs are optional peer dependencies, and this consumer has neither. The
  // imports above show that every entry point loads without them. A host that configures a
  // provider without its SDK has to be told which package to install, when Payload starts.
  for (const peer of ["stripe", "@mollie/api-client", "pdfmake"]) {
    if (!packageJson.peerDependenciesMeta?.[peer]?.optional) {
      throw new Error(`${peer} must be an optional peer dependency`)
    }
  }
  const { stripeProvider } = await import(`${packageJson.name}/stripe`)
  const { mollieProvider } = await import(`${packageJson.name}/mollie`)
  const providersWithoutSdk = [
    [stripeProvider({ secretKey: "sk_test_not_used" }), "stripe"],
    [mollieProvider({ apiKey: "test_not_used" }), "@mollie/api-client"],
  ]
  for (const [provider, sdkPackage] of providersWithoutSdk) {
    const message = await provider.onInit({}).then(() => "no error", (error) => error.message)
    if (!message.includes(`needs the "${sdkPackage}" package, which is not installed`)) {
      throw new Error(`The ${provider.key} provider without its SDK should name ${sdkPackage}, but answered: ${message}`)
    }
  }

  // pdfmake renders the invoice PDFs and is an optional peer dependency too. This consumer does
  // not have it, and the main entry point loaded above, so nothing imports it at load time.
  // Rendering without it has to name the package. The loader is reached by its file path
  // because it is not part of the package exports.
  const pdfExports = Object.keys(await import(`${packageJson.name}/pdf`)).sort()
  const expectedPdfExports = ["DEFAULT_INVOICE_PDF_LABELS", "defaultInvoicePdfTemplate", "defineInvoicePdf", "renderInvoicePdf"]
  if (JSON.stringify(pdfExports) !== JSON.stringify(expectedPdfExports)) {
    throw new Error(`Expected ${packageJson.name}/pdf to export ${expectedPdfExports.join(", ")} but it exports ${pdfExports.join(", ")}`)
  }
  // The PDF API lives in /pdf only, so that the types of the main entry stay free of pdfmake.
  const pdfNamesInMainEntry = Object.keys(await import(packageJson.name)).filter((name) => /pdf/i.test(name))
  if (pdfNamesInMainEntry.length > 0) {
    throw new Error(`The main entry must not export the PDF API, but exports ${pdfNamesInMainEntry.join(", ")}`)
  }
  const { loadPdfMake } = await import(`./${packageDirectory}/dist/pdf/render.js`)
  const pdfError = await loadPdfMake().then(() => ({ message: "no error" }), (error) => error)
  if (!pdfError.message.includes(`Invoice PDFs need the "pdfmake" package, which is not installed`)) {
    throw new Error(`Rendering a PDF without pdfmake should name the package, but answered: ${pdfError.message}`)
  }
  // The client of the PDF endpoint has to read that sentence too: Payload shows the message of
  // an error that is marked public and answers "Something went wrong" for other server errors.
  // (No apostrophes in this script: it is inside a single-quoted shell string.)
  if (pdfError.status !== 501 || pdfError.isPublic !== true) {
    throw new Error(`Rendering a PDF without pdfmake should be a public 501, but has status ${pdfError.status} and isPublic ${pdfError.isPublic}`)
  }
  // The comments that keep bundlers from following the import have to survive the build:
  // without them a Next.js host fails to build, or to find the fonts, as render.ts explains.
  const renderSource = await readFile(join(packageDirectory, "dist/pdf/render.js"), "utf8")
  const ignoredImports = renderSource.match(/import\(\/\* webpackIgnore: true \*\/ \/\* turbopackIgnore: true \*\/ .pdfmake/g) ?? []
  if (ignoredImports.length !== 2) {
    throw new Error(`Expected both pdfmake imports in dist/pdf/render.js to carry the bundler-ignore comments, found ${ignoredImports.length}`)
  }

  // The removed subpaths must be rejected by Node rather than resolve to a leftover file.
  for (const removedSubpath of ["client", "rsc"]) {
    const resolved = await import(`${packageJson.name}/${removedSubpath}`).then(() => true, () => false)
    if (resolved) {
      throw new Error(`${packageJson.name}/${removedSubpath} still resolves`)
    }
  }
'

# The types of the main entry must not need any optional package: not pdfmake's types, and not
# a payment provider's SDK. A host that renders no PDFs and uses, say, only the test provider
# has none of them, and with `skipLibCheck: false` TypeScript checks the declaration files of
# its dependencies: one import of "pdfmake/interfaces", "stripe" or "@mollie/api-client"
# reachable from the main entry would be a "Cannot find module" error in that host. So a host
# file that imports the main entry is type-checked here with skipLibCheck off, in a project
# that has none of those packages, and two things are required: TypeScript loaded no
# declaration file of the PDF code, and it reported no error in the plugin's files.
#
# Errors in other packages are not counted: Payload's own declarations do not pass a check
# with skipLibCheck off in a bare project, with or without this plugin. Node's types are
# borrowed from the repository, because every Payload project has them.
mkdir -p node_modules/@types
ln -s "$repository_directory/node_modules/@types/node" node_modules/@types/node

for optional_package in pdfmake @types/pdfmake stripe @mollie/api-client; do
  if [ -e "node_modules/$optional_package" ]; then
    echo "The consumer project must not have $optional_package for this check" >&2
    exit 1
  fi
done

cat > host-main-entry.ts <<'HOST'
import type { BillingPluginConfig, StripeProviderConfig } from "@xtr-dev/payload-billing"
import { billingPlugin, testProvider } from "@xtr-dev/payload-billing"

export const stripeConfig: StripeProviderConfig = { secretKey: "sk_test_not_used" }
export const config: BillingPluginConfig = { invoicePdf: true, providers: [testProvider({ enabled: true })] }
export const plugin = billingPlugin(config)
HOST

type_check() {
  "$repository_directory/node_modules/.bin/tsc" --noEmit --strict --module esnext \
    --moduleResolution bundler --target es2022 --types node --skipLibCheck false --listFiles \
    "$1" || true
}

type_check_output="$(type_check host-main-entry.ts)"

if ! printf '%s\n' "$type_check_output" | grep -q "payload-billing/dist/index.d.ts"; then
  echo "The type check of the host did not load the plugin's main entry:" >&2
  printf '%s\n' "$type_check_output" | head -n 20 >&2
  exit 1
fi
if printf '%s\n' "$type_check_output" | grep -E "payload-billing/dist/(pdf|exports/pdf)|pdfmake"; then
  echo "The main entry's types reach the PDF code or pdfmake (lines above)" >&2
  exit 1
fi
if printf '%s\n' "$type_check_output" | grep -E "(payload-billing/dist/|^host-main-entry\.ts).*error TS"; then
  echo "A host without pdfmake and without a provider SDK gets type errors from the plugin (lines above)" >&2
  exit 1
fi
echo "Type check of a host without pdfmake, stripe and @mollie/api-client, skipLibCheck off: no errors from the plugin, PDF types not loaded"

# The /mollie entry point is where `MollieProviderConfig` lives, and its types do need the
# Mollie client. With the client installed, a host that imports the provider and the type
# from there has to type-check, again with skipLibCheck off.
mkdir -p node_modules/@mollie
ln -s "$repository_directory/node_modules/@mollie/api-client" node_modules/@mollie/api-client

cat > host-mollie-entry.ts <<'HOST'
import type { MollieProviderConfig } from "@xtr-dev/payload-billing/mollie"
import { billingPlugin } from "@xtr-dev/payload-billing"
import { mollieProvider } from "@xtr-dev/payload-billing/mollie"

export const mollieConfig: MollieProviderConfig = { apiKey: "test_not_used" }
export const plugin = billingPlugin({ providers: [mollieProvider(mollieConfig)] })
HOST

mollie_type_check_output="$(type_check host-mollie-entry.ts)"

if ! printf '%s\n' "$mollie_type_check_output" | grep -q "payload-billing/dist/exports/mollie.d.ts"; then
  echo "The type check of the Mollie host did not load the plugin's /mollie entry:" >&2
  printf '%s\n' "$mollie_type_check_output" | head -n 20 >&2
  exit 1
fi
if printf '%s\n' "$mollie_type_check_output" | grep -E "(payload-billing/dist/|^host-mollie-entry\.ts).*error TS"; then
  echo "A host with @mollie/api-client gets type errors from the /mollie entry (lines above)" >&2
  exit 1
fi
echo "Type check of a host with @mollie/api-client that imports /mollie, skipLibCheck off: no errors from the plugin"
