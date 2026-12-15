# Isolated host composition fixture

This directory is a **standalone pnpm package** with its own `package.json`,
`pnpm-lock.yaml`, `pnpm-workspace.yaml` and `node_modules/`. It exists so that
Context Guard's integration tests can compose the historical DSH 0.2.2-rc.1 host
packages — including `@deepseek-ai/dsh-agent-loop`, whose peers would otherwise
enter the repository root's lockfile and change the set of **critical package
identities** that `evaluateHostLock` reads.

Installing here must never touch the root dependency graph. The committed
`pnpm-lock.yaml` is the frozen reference; only `node_modules/` is generated:

```sh
cd tests/fixtures/host-composition
pnpm install --frozen-lockfile
```

Then run the composed suites from the repository root (they resolve this
directory's modules by relative path):

```sh
cd ../../..
env -u NODE_PATH npx vitest run tests/domain/v051-goal-lifecycle-composed.test.ts
```

Its own workspace configuration and `.npmrc` keep the install confined to this
directory. Keep that workspace configuration enabled: it contains the exact
audited version exceptions for pnpm's release-age policy. `node_modules/` is
generated. The lockfile is versioned source and must remain unchanged during a
frozen install.

Every version is pinned to the audited `0.2.0-rc.2` host set (Cordis `4.0.4`,
which is versioned independently). The fixture is a test dependency only: it is
not a product runtime dependency, it is never packaged, and it does not extend
the plugin's host certification range.

The fixture is NOT collected by the repository test runner: it holds no
`*.test.ts` of its own, and the composed suites live under `tests/domain/` and
resolve this directory's modules by relative path.
