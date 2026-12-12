/**
 * Whether `error` is the module loader reporting that `packageName` itself cannot be found.
 * A missing dependency of the package, or a broken file inside it, names another module in the
 * message and is not counted: installing the package would not fix those.
 */
function isMissingPackage(error: unknown, packageName: string): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  // ERR_MODULE_NOT_FOUND is what `import()` rejects with in Node, MODULE_NOT_FOUND what
  // `require` throws, which is what a bundler can turn the import into.
  const code = (error as { code?: unknown }).code
  return (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') && error.message.includes(`'${packageName}'`)
}

/**
 * Runs `load`, which imports the SDK of a payment provider, and returns what it resolves to.
 *
 * The SDKs are optional peer dependencies, so a host that uses one provider does not have to
 * install the other's. A host that configures a provider without its SDK gets an error that
 * names the package to install, in place of the module loader's "Cannot find package".
 * Any other failure of `load` is rethrown unchanged.
 *
 * `load` is a callback so that the `import('...')` keeps its literal package name at the call
 * site, where bundlers find it.
 */
export async function loadProviderSdk<T>(providerName: string, packageName: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load()
  } catch (error) {
    if (isMissingPackage(error, packageName)) {
      throw new Error(
        `The ${providerName} provider needs the "${packageName}" package, which is not installed. ` +
        `Add it to your project's dependencies, for example with "pnpm add ${packageName}".`
      )
    }
    throw error
  }
}
