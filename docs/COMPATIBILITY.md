# Compatibility

Start with the requirements for your Guard version. The host lock then checks the packages and code the profile actually loads. A version number can meet the minimum while the installation still fails these checks. Follow the [setup guide](GETTING_STARTED.md) for the current install steps.

## 0.16.1 supports DSH 0.4.0-rc.2

Use DSH `>=0.4.0-rc.2`, Cordis `>=4.3.0`, Node.js `^24.22.3 || >=26.13.1` and pnpm `>=11`. For a verified DSH `0.4.0-rc.1` installation, keep Guard 0.16.0 until the host can be upgraded. [Guard 0.16.0 installation guide](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/GETTING_STARTED.md)

Web and Headless each check the packages loaded by their own profile. Desktop also checks the vendor signature and files inside the installed app. If two packages load different versions of the same dependency, Guard verifies the version and files resolved by each one. An unexpected file or import still fails the check.

Guard sets no upper version limit for DSH. Each later installation needs its own host-lock check. When prompted, verify the installed packages against the official registry and check the interfaces Guard uses. A later signed Desktop build can pass without a new Guard release if the package, runtime and interface checks succeed. A change outside the reviewed launcher rule still needs review. [Host lock guide](HOST_LOCK_UPGRADE.md#rebinding-compatible-package-versions)

Guard 0.16.1 的运行环境需要 DSH `>=0.4.0-rc.2`、Cordis `>=4.3.0`、Node.js `^24.22.3 || >=26.13.1` 和 pnpm `>=11`。正在使用已核验的 DSH `0.4.0-rc.1` 时，可继续使用 Guard 0.16.0，等能升级宿主时再更新。[Guard 0.16.0 安装指南](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/GETTING_STARTED.md)

Web 与 Headless 分别核对各自配置实际加载的包。Desktop 还核验本机应用的厂商签名和归档内容。如果两个包加载的是同名依赖的不同版本，Guard 会分别核对它们实际加载的版本和文件。遇到未经核验的文件或加载路径，检查仍会失败。

Guard 不设 DSH 版本上限。更高版本仍要按实际安装复核各入口的锁。收到联网核验提示时，对照官方归档核对安装文件，并检查 Guard 使用的接口。后续签名 Desktop 如果通过包、运行时和接口核验，可继续使用当前 Guard。超出已审核启动器规则的变更仍需审查。[宿主锁指南](HOST_LOCK_UPGRADE.md#rebinding-compatible-package-versions)

[Earlier Guard versions and host requirements / 旧版 Guard 与宿主要求](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/COMPATIBILITY.md)

## Rejection rules

For the baseline lock, all required packages must match the [reviewed host manifest](../manifests/supported-host.v1.json). When rebinding through the registry, Guard verifies each package and the dependency it actually imports. Two importers can use different versions of the same dependency. Missing packages, unexpected copies, altered files or imports that resolve to the wrong instance block certification.

Market versions do not select a core cohort. Market restart has its own protocol and loaded-instance checks; an unavailable adapter does not disable the core or erase pending restart work. Changing the actual core graph changes its digest and invalidates earlier certificates.

`inspect` can return `supported` before the profile has a lock. Run `verify-dump` on the composed configuration to detect a missing or mismatched lock.

Evidence and certificates are session-scoped. A later DSH session cannot import or certify evidence IDs from an earlier session. Any workflow that needs a certificate must therefore produce its evidence and checkpoint in the same session.

## Loader contract

The package exposes a named `apply(ctx)` function and a named `inject` array (`['sessions', 'commands', 'fs']`) with no default export. Its `dsh.bundle.patch` points at `cordis.patch.yml`, which inserts the `context-guard` bundle row.

The plugin accepts explicit `opt-in` or `always`, preserving omitted configuration through the real Cordis schema. Since 0.9.0 only newly created, unseeded root sessions default to `always`. Old sessions retain the pre-upgrade effective mode through [verified migration bindings](ACTIVATION_MIGRATION.md), including empty sessions. Existing bindings override a profile default; contradictory explicit configuration refuses with `activation_mode_conflict`. Persisted off/on controls replay enablement. Mode selection does not grant authority, certify work or change the default `standard` policy. Invalid values refuse configuration.

A qualified official `agent/created` startup path may bind fresh roots. Resume, clear, compact and late attach only read existing bindings; missing or corrupt records refuse certification. Qualification checks public live Agent/Session identity and the supported host composition. This trusts the audited host call chain; the public API provides no factory issuer token and does not defend against arbitrary hostile in-process plugins. Fork/seed mode comes from a verified parent binding; exact inherited-cut validation belongs to the official Session/persistence contract, not a guessed event count. At T0 the Guard may write its private sidecar but writes no Session log messages, preserving the blank preset picker. First real input receives the boundary and guidance in the same entered step. Blank input does not activate; attachments do.

旧会话通过升级前模式清点及核验收据保留有效模式和重放 epoch，不重新解释旧证书。缺省变化只影响新建无继承根会话。恢复、清空、压缩及迟挂载不补建缺失记录；显式模式冲突拒绝认证。官方宿主公开身份与调用链是来源边界，不声称有逐调用 issuer token 或防御任意同进程伪造。父模式绑定和官方 persistence 的精确 cut 分别核验；未知来源保持诊断，不清历史、不重签。见[迁移说明](ACTIVATION_MIGRATION.md)。

### Host-lock setup

Follow the [host-lock instructions](HOST_LOCK_UPGRADE.md) for each profile. The default patch contains no `hostLockPackages`. Guard checks the actual runtime and profile roots, the package files and the required import paths when the session mounts and before protected actions. If an old lock lacks the policy or roots, see the [migration steps for `host_lock_migration_required`](HOST_LOCK_UPGRADE.md#what-changes-in-the-lock).

### Capability groups

The host lock evaluates these groups independently:

- base and Goal;
- agent loop;
- POSIX or Windows terminal;
- filesystem tools;
- DSH CLI;
- plugin inventory;
- Web control; and
- jobs.

Action-specific checks select their required groups only after the complete core graph is valid. An invalid core graph blocks certification; a missing optional market adapter blocks only its dependent operation.

The filesystem group has a narrower contract of its own. It freezes the registered `read`, `write`, and `edit` tools; their closed result and presentation shapes; the local or sandbox `ctx.fs` implementation; the read-before-mutation observation policy; the sandbox policy; and the approval provider. A missing or drifted filesystem core row keeps the core lock unavailable.

## Peer dependencies

The ordinary runtime packages are host-provided peers:

- `@deepseek-ai/cordis`;
- `@deepseek-ai/dsh-agent`;
- `@deepseek-ai/dsh-commands`;
- `@deepseek-ai/dsh-fs-patch`;
- `@deepseek-ai/dsh-jobs`;
- `@deepseek-ai/dsh-llm`;
- `@deepseek-ai/dsh-session`;
- `@deepseek-ai/dsh-session-data`;
- `@deepseek-ai/dsh-session-store`; and
- `@deepseek-ai/dsh-tools`.

Goal support uses two identity-bound optional peers as one capability. `@deepseek-ai/dsh-goal` owns Goal state, while `@deepseek-ai/dsh-tool-goal` owns the audited `update_goal` name, schema, and arguments. Both host-graph rows and the live Goal service and tool must agree. A profile without this complete pair can still load, but Goal-dependent integration stays inactive.

## Terminal outcome contract

For the registered DSH `bash` and `pwsh` tools, a complete foreground result can succeed without an explicit exit marker. Background jobs and unreadable terminal markers leave the outcome unknown. A reported failure takes precedence over an unmarked success. Truncated output cannot establish success. The generic `shell` alias needs an explicit exit marker.

Command certification also requires supported syntax, an identified operation and a matching subject. A successful exit alone cannot close a requirement.

Replay also binds the ordinary tool name to the active host surface: `bash`
requires the exact POSIX terminal group and `pwsh` the exact Windows group.
The opposite-platform name is `adapter_unavailable`, not a portable alias.
Likewise, ordinary `read`, `write`, and `edit` results require the exact
filesystem capability group. Base-lock support alone is insufficient; the
bounded fact retains an explicit host-capability reason code, carries no
certifying capability, and has unknown outcome.

## References

- [Release acceptance](LOCAL_ACCEPTANCE.md) and [shared Codex and DSH behavior](SEMANTIC_COMPATIBILITY.md)
- [Reading v0.2 command records](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/COMPATIBILITY.md#legacy-v02-command-parsing-subset) and [v0.3 action bindings](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/COMPATIBILITY.md#v03-semantic-action-and-binding-contract)

### Does every DSH update need a new Guard release?

No. Check the existing lock first. When only the release numbers in the reviewed core packages change together, Guard can check the corresponding imports against the signed Desktop file list. It still verifies the executable files and follows dependencies of the interfaces it uses. A different launcher, an unexpected import path or a changed interface can require a new review. A Desktop lock cannot be used for Web or Headless.

### DSH 每次升级都要更新 Guard 吗？

不一定。先检查原有宿主锁。如果已审核的核心包只同步更新了版本号，Guard 可以对照 Desktop 的签名文件清单，逐项确认依赖的加载路径。它仍会核对可执行文件，并逐层检查所用接口的依赖。启动器、加载路径或接口发生变化时，可能需要重新审核。Desktop 的锁不能用于 Web 或 Headless。
