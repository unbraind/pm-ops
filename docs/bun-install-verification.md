# Verify a Bun-installed release

Run the verifier from a disposable Bun project after `bun add` succeeds. Use a
pm-ops checkout with its locked dependencies installed and pass the same exact
npm name and version to both commands.

```bash
bun add --ignore-scripts --exact pm-brand@2026.11.19
node "$ops_checkout/scripts/verify-bun-install.ts" pm-brand 2026.11.19
```

The verifier checks the installed `package.json` before running package code.
The version must match exactly, including any SemVer build identifiers. Bun
resolves a library's root export in an isolated project linked to the installed
dependency graph. The verifier imports the resolved file only if it belongs to
the verified package. Consumer path aliases and automatic installation are disabled.
For standalone packages, pass `--bin <name>` to run a declared executable with
`--help`. JavaScript and TypeScript bins run through Bun, including extensionless
scripts with a Node or Bun shebang. Other executables run directly. A library
check needs no PM tracker or PM CLI in the consumer project.

For a package with `pm.extensions` entries or a conventional PM manifest, install
the caller's exact `@unbrained/pm-cli` pin in the disposable project first. The
verifier recognizes PM intent from `pm_min_version`, `pm_max_version`, or the
combination of `name`, `version`, and `entry` keys. PM activation validates the
values, so a broken extension still fails verification even if its library
export works. Declared directory containers and conventional directories use
the same content check on child manifests. An explicitly named manifest
directory still requires activation. Declared paths must stay inside the
installed package even when the root manifest takes precedence. Library
metadata under `pm` is ignored unless it declares extension paths.
The verifier resolves that CLI through its package's bin declaration and runs it
with Bun to initialize a tracker, activate the installed artifact and check
strict health. It attributes tracker writes to
`pm-ops-release-verifier`. A declared extension with a missing manifest reports
a missing-manifest error. When an unrelated manifest would mask the missing
declared source in the CLI, the verifier reports the error before activation.

An unsuccessful `bun add` belongs to the registry/install step. The verifier
labels its own failures `bun-install` for argument or installed-identity errors,
`pm-activation` for extension discovery, activation or health errors, and
`bun-library-smoke` for failures running a library entry point. Each fails with
a nonzero exit.

The shared Daily Release workflow runs the verifier from the caller's pinned
pm-ops revision after the exact-version install succeeds. It retries registry
misses with a fresh Bun cache for each attempt and reports an exhausted retry
window as a mirror problem. Post-install failures use the verifier's phase as
the GitHub Actions error title. Optional caller Bun acceptance runs after the
verifier passes and inherits the successful install's cache and PM paths.
Only extension verification creates a PM tracker at those paths.
