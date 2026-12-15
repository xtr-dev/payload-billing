/**
 * The version of this package, for the record that an upgrade step leaves of its run.
 *
 * In the source tree this is a placeholder. `pnpm build` writes the version of package.json
 * into the built file (scripts/stamp-version.mjs), after the release has set it there. The
 * version cannot be read from package.json when the code runs: a host's bundler puts the
 * plugin's code into its own output, where no package.json is next to it.
 */
export const PACKAGE_VERSION: string = '0.0.0-source'
