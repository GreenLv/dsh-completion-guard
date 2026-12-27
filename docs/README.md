# Documentation / 文档索引

## Install and use Guard / 安装与使用

- [Installation and first load / 安装与首次载入](GETTING_STARTED.md) covers Web, Headless and Desktop, what to expect after startup, and how to change the default mode.
- [Session migration and rollback / 旧会话迁移与回退](ACTIVATION_MIGRATION.md) explains what to save before replacing DSH or Guard.
- [Host-lock setup and upgrades](HOST_LOCK_UPGRADE.md) covers the actual package and profile checks. [Compatibility](COMPATIBILITY.md) records the supported versions and platform limits.
- [Changelog](../CHANGELOG.md) · [中文更新日志](../CHANGELOG.zh-CN.md) · [Package sources and community listings](distribution.md)
- [Privacy and stored data](PRIVACY.md) · [Third-party licenses](THIRD_PARTY_LICENSES.md)

## Maintain and validate Guard / 维护与验证

- [Architecture](ARCHITECTURE.md) explains how Guard follows a session and checks completion. The [writer-lock protocol](WRITER_LOCK_PROTOCOL.md) covers private record writes and downgrade precautions.
- [Acceptance checks](LOCAL_ACCEPTANCE.md) cover the release package on each platform. See also [UI performance checks](UI_PERFORMANCE.md), [dependency advisories](DEPENDENCY_SCAN.md) and [preparing a release](RELEASING.md).
- [Semantic compatibility](SEMANTIC_COMPATIBILITY.md) describes the behavior Guard shares with Codex Context Guard. See the [upstream starting point](UPSTREAM_BASE.md), [core alignment contract](CORE_ALIGNMENT_CONTRACT_V2.md), [execution rules for mixed requests](CONTRACT_REVISION_0_6_3.md) and [cross-product test results](CROSS_END_RESULT_CONTRACT.md).

### Local development

Use the Node.js minimum in `package.json`. Install the main dependencies and the isolated host fixture, then check the source and package.

```sh
pnpm install --frozen-lockfile
pnpm --dir tests/fixtures/host-composition install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm test
pnpm run test:release-pack
pnpm run test:stats
pnpm run build
pnpm run pack:check
```

The repository's `AGENTS.md` describes the documentation and generated-runtime checks for a candidate. Local checks do not establish that an installed app loaded the plugin.

## Historical records / 历史记录

- [Earlier host requirements / 旧版宿主要求](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/COMPATIBILITY.md) · [Acceptance history / 历版验收记录](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/LOCAL_ACCEPTANCE.md) · [Dependency decisions / 历次依赖审查](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/DEPENDENCY_SCAN.md)
- [Original porting notes / 早期移植笔记](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/PORTING_NOTES.md) · [Public regression cases from September 2026 / 2026 年 9 月公开回归样例](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/HISTORICAL_INCIDENT_COVERAGE.md)
- [Development plans and release-note drafts at their original revisions](https://github.com/GreenLv/dsh-completion-guard/blob/650a952a7d44d4be2b9019dadc2f11e5104ff06e/docs/README.md#historical-development-material)
- [0.8.3 performance development report](https://github.com/GreenLv/dsh-completion-guard/blob/650a952a7d44d4be2b9019dadc2f11e5104ff06e/IMPLEMENTATION_RESULT_0_8_3_RUNTIME_PERFORMANCE.md). The handoff JSON mentioned there was not tracked in this repository.
- [Historical push-prohibition defect and regression](https://github.com/GreenLv/dsh-completion-guard/blob/650a952a7d44d4be2b9019dadc2f11e5104ff06e/CONTEXT_GUARD_FINDING_negative-instruction-as-push.md)
