# Running pm-ops tests directly

The bootstrap contract tests read the npm option definitions from the exact npm
version in `package.json`. Normally the tests locate that CLI through npm's
`npm_execpath` or the installation on `PATH`. On native Windows a stock
`npm.cmd` can also select npm through its configured global prefix.

If your version manager exposes only an opaque executable shim, set
`PM_OPS_TEST_NPM_CLI` to the pinned distribution's actual `bin/npm-cli.js`
before running `node --test test/npm-bootstrap-contract.test.ts`. Use the
JavaScript CLI path, not the shim. The override takes precedence over
`npm_execpath` and is checked against the exact package pin.
