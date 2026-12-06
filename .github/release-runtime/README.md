# Private release verification runtime

The trusted workflow checkout installs this locked, script-disabled runtime when registry provenance needs verification or a pending tag handoff needs to parse the matched caller YAML. Normal pm-ops package consumers do not install it. An empty reconciliation does not install anything.

CI first runs both release gates against the root installation, then installs this private lockfile with strict engine checks and repeats the real provenance tests against it. Independently updated private dependencies therefore receive execution coverage before auto-merge.

Sigstore 4.1.1 preserves Node 22.18 compatibility. Glob 14.0.6 fixes [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) and the earlier [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4); the exact override applies at this private installation root. Minimatch resolves at 11.0.10, above the [GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw), [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) and [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) range (7.4.0–11.0.7). Root npm overrides do not propagate into downstream packages, so this graph is kept separate from the published package. CI audits this lockfile through `audit:release-tools`.
