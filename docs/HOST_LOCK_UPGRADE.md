# Upgrading the core host lock

Guard 0.16.1 supports DSH `0.4.0-rc.2` and requires at least that version, with qualified Cordis `>=4.3.0`. Stay on Guard 0.16.0 if you still use DSH `0.4.0-rc.1`. For an upgrade to 0.16.1, preserve the old installation and settings before replacing either package. A fresh installation can skip the session migration steps.

Prepare the new tool without changing a profile: download the versioned npm tgz below into a new temporary directory and unpack it. The entry is inside the extracted `package/` directory. `inspect-patch` needs Node.js `^24.22.3 || >=26.13.1`, but no dependency installation or running DSH host. The example uses a POSIX shell; replace the profile placeholder with an existing profile's absolute path. On Windows, download the same tgz, extract it with the system `tar -xf`, then run the same `.mjs` through `node` using Windows absolute paths and your shell's variable syntax.

新版工具无需先安装到 profile：将下方指定版本的 npm tgz 下载到新临时目录并解包，入口就在解出的 `package/` 内。`inspect-patch` 需要 Node.js `^24.22.3 || >=26.13.1`，不需要安装依赖或启动 DSH。示例使用 POSIX shell；将 profile 占位符替换为已有配置目录的绝对路径。Windows 可将同一下载链接保存为 tgz，用系统 `tar -xf` 解包，再用 `node` 和 Windows 绝对路径调用同一 `.mjs`；变量语法应按当前 shell 调整。

```sh
GUARD_PREP_DIR="$(mktemp -d)"
curl --fail --location --output "$GUARD_PREP_DIR/guard.tgz" \
  https://registry.npmjs.org/dsh-completion-guard/-/dsh-completion-guard-0.16.1.tgz
tar -xzf "$GUARD_PREP_DIR/guard.tgz" -C "$GUARD_PREP_DIR"
node "$GUARD_PREP_DIR/package/bin/dsh-completion-guard-host-lock.mjs" \
  inspect-patch --profile-root /absolute/existing-profile
```

1. Before stopping the host or changing dependencies, run the prepared candidate tool `node /absolute/prepared-package/bin/dsh-completion-guard-host-lock.mjs inspect-patch --profile-root /absolute/profile` for each existing profile. Require exit 0 with `status: "supported"` and `inspection_scope: "profile_patch_boundary"`; `managed` and `unmanaged_entries` describe the existing block. A nonzero exit needs diagnosis. This read-only check does not establish host, dependency or loaded-plugin qualification.
2. Stop the relevant host/session writers. For an **existing installation**, preserve the old installed package and sanitized effective-mode sources, then check the old sessions and their bindings with the [migration toolkit](ACTIVATION_MIGRATION.md) **before replacing DSH or Guard**. Keep the session inventory private on this machine. Prepare a frozen receipt only when migration is needed. Skip migration if there are no old sessions. For an older host, use a separately prepared official `0.4.0-rc.2` reader throughout the migration. Unresolved old provenance stays pending. A **fresh installation with no old Guard sessions** skips this old-mode preparation.
3. Upgrade DSH to at least `0.4.0-rc.2`, then install this Guard version, keeping writers stopped.
4. Check each profile using the host-lock tool from the accepted package or matching prepared source. Keep a lock that passes `verify-dump` against a fresh configuration dump. If the installation qualifies but its lock is missing or stale, rebuild it with `inspect` and `inject`, then verify a new dump. Pass the actual runtime and profile paths. A successful check reports `supported` and identifies how the packages were verified in `audit_provenance`.
5. For an **existing installation**, retain valid existing mode bindings; where migration is needed, run mode `adopt` and `verify` with its frozen old receipt while writers remain stopped, **before starting any host**. Host-lock rebuilding does not perform adoption. For a fresh installation there is no old receipt to adopt.
6. Start each Web/Headless/Desktop profile only after the applicable mode and host-lock checks pass. These checks do not require a running host.

停宿主或更改依赖前，先用独立准备的候选工具对每个已有的目标 profile 执行 `node /absolute/prepared-package/bin/dsh-completion-guard-host-lock.mjs inspect-patch --profile-root /absolute/profile`。须退出 0 且返回 `status: "supported"`、`inspection_scope: "profile_patch_boundary"`；`managed` 和 `unmanaged_entries` 描述现有块。非零退出须先诊断。此检查只读，不证明宿主、依赖或插件加载资格。

Guard 0.16.1 支持 DSH `0.4.0-rc.2`，并将其作为最低支持版本。Cordis 须为 `4.3.0` 或更高版本，并通过实际安装核验。暂不升级 DSH `0.4.0-rc.1` 时，可继续使用 Guard 0.16.0。已有安装先停相关写者，保留旧包及可核验的会话模式来源。只在需要迁移时冻结收据，全新安装可以跳过。旧宿主低于下限时，在独立目录准备官方 `0.4.0-rc.2` 读取器。安装新版后，检查每套配置的宿主锁并按需重绑。会话模式仍需单独核验。若有旧模式需要迁移，请保持停机并在启动前运行 `adopt` 和 `verify`。

Failure readbacks distinguish these cases:

- `host_lock_migration_required`: the configuration lacks the policy or source roots. Supply `--runtime-root` and `--profile-root` when rebuilding the lock.
- `host_lock_version_below_minimum`: DSH is older than `0.4.0-rc.2`. Upgrade DSH or keep a compatible Guard release.
- `host_lock_version_mismatch`: the installed graph differs from the reviewed baseline in version or integrity. For a compatible version outside the reviewed cohorts, use `--rebind-registry` to acquire and qualify the published graph. For a registered cohort, check the recorded identities for the actual launcher.
- `host_lock_installed_graph_drift`: installed bytes or routes changed after the audit. Inspect the change before rebuilding the lock.

The floor is `>=0.4.0-rc.2` with no upper bound. Passing the version check does not establish native validation; validated versions are recorded separately. Guard's exact DSH core is separate from optional market versions.
A normal market update no longer changes the core digest. A plugin that changes
which core packages actually resolve still invalidates the lock.

## Upgrade an existing profile

Choose the published Guard package and DSH version from the
[compatibility guide](COMPATIBILITY.md). Keep the existing profile backup and
its disabled/activation settings. Before replacing either DSH or Guard, stop writers and preserve the old package/effective-mode sources as above. Save the local inventory and freeze a receipt if migration is needed. After replacement, retain valid bindings; where migration is needed, adopt and verify that receipt before startup. Installation does not authorize enablement.
Web and Headless are separate profiles and must be checked separately.

If another plugin pins Cordis below 4.3.0, resolve that conflict through its supported upgrade or removal steps. Check the Cordis instance the host and Guard actually use before proceeding.

For any managed host or plugin upgrade, include the Guard lock check in the same maintenance window. Check each affected profile offline. If a fresh configuration dump still passes `verify-dump`, keep that lock. If it no longer matches but the installation qualifies, rebuild it and verify a new dump. Web and Headless use their CLI's `--dump-config`. Desktop uses `dump-desktop` against its signed app. An official app or market update still needs these checks before you resume service.

如果另一个插件固定使用 Cordis 4.3.0 之前的版本，请先通过该插件支持的升级或移除方式解决冲突，再核对宿主和 Guard 实际加载的是哪一份 Cordis。

If Guard was paused for an upgrade, rehearse the change on a disposable copy first. Keep the real host stopped. Once the new installation qualifies, restore only the selection paused for this maintenance. Verify the resulting lock and effective configuration before starting the host. Keep any profile the user explicitly disabled and retain existing session activation settings. If a check fails, keep Guard paused while you diagnose it or restore the previously verified host, Guard package and configuration together.

受管升级 DSH 或其他插件时，把 DCG 锁核验安排在同一次停机维护中。先离线检查每套受影响的配置，重新导出后用 `verify-dump` 核对。旧锁仍通过就保留。安装通过资格核验、旧锁失配时，在实际路径重绑，再导出一份新配置核验。Web 和 Headless 用各自 CLI 的 `--dump-config`，Desktop 使用签名应用的 `dump-desktop`。直接从官方应用或市场升级时，也要在恢复服务前补做这些检查。

升级时曾临时停用 Guard 的，先用隔离副本演练。保持实际宿主关闭，确认备份和宿主安装通过核验后，再恢复因本次维护暂停的插件选择。选中插件后检查写入的锁和实际生效的配置，通过后才启动。保留用户主动停用的入口和原来的会话启用模式。遇到核验失败，先继续停用并排查，或恢复此前可用的宿主、Guard 包和配置。

If the profile still declares `dsh-context-guard`, replace it through DSH's
plugin manager rather than loading both package names. Its internal
`context-guard` id remains unchanged. Preserve session files and user settings;
if a profile override names the old package, change only that package name.
Headless does not need market added as part of this migration.

After the new package is installed, use absolute paths for the actual runtime
and profile. The following example targets a POSIX shell:

```sh
DSH_RUNTIME_ROOT=/absolute/path/to/.dsh-runtime
DSH_PROFILE_ROOT=/absolute/path/to/.dsh/profiles/web
GUARD_HOST_LOCK="$DSH_PROFILE_ROOT/node_modules/.bin/dsh-completion-guard-host-lock"
"$GUARD_HOST_LOCK" inspect --runtime-root "$DSH_RUNTIME_ROOT" --profile-root "$DSH_PROFILE_ROOT"
```

After `inspect` returns `supported`, verify a fresh dump with `verify-dump` if a lock exists. Keep a passing lock. Use `inject` only for a missing or stale lock, then verify a fresh dump. If it reports `inspect_with_rebind_registry`, use the [registry procedure](#rebinding-compatible-package-versions). Stop on any other failure.

`inspect` 返回 `supported` 后，如果已有锁，先用 `verify-dump` 核验新导出的配置。通过就保留原锁。仅在缺锁或锁已失效时执行 `inject` 写锁，然后重新导出并核验。若提示 `inspect_with_rebind_registry`，请改按[联网核验步骤](#rebinding-compatible-package-versions)操作。其余失败须先排查。

```sh
"$GUARD_HOST_LOCK" inject --runtime-root "$DSH_RUNTIME_ROOT" --profile-root "$DSH_PROFILE_ROOT"
dsh --profile web --dump-config | "$GUARD_HOST_LOCK" verify-dump --runtime-root "$DSH_RUNTIME_ROOT" --profile-root "$DSH_PROFILE_ROOT" --dump-config -
```

**Run this block after the runtime is already on the target DSH version, not
before.** `inject` records the absolute runtime and profile roots and binds the
graph it finds there, and each session mount validates those same roots once,
with every security-sensitive entry validating them again at its own decision.
Injecting against the old runtime therefore writes a lock that describes a graph
the new runtime no longer has, and it will fail at the next mount or the next
protected entry. Order: stop the host, upgrade DSH if below the floor and install Guard, inspect/inject/verify each profile, then start it when needed.

`inject` **writes to `<profile>/cordis.patch.yml`** — it replaces or adds Guard's
managed block in that file. Back the file up first.

The patch must be one YAML array of mapping entries. `inject` preserves user entries in ordinary block YAML (including inline flow values) and JSON-shaped flow sequences. For a JSON sequence, the managed entry is inserted inside the closing bracket with YAML comment markers; the result remains a `.yml` flow sequence, not a strict JSON document. User entries are not reserialized. The reserved begin/end markers must each occupy their own line and occur only once.

Before writing a temporary file, `inject` parses the original, unmanaged base and proposed output, then checks that the output preserves the base entries and adds exactly its managed entry. Invalid syntax, duplicate mapping keys, ambiguous Guard configurations, mismatched names, malformed markers and boundaries that prevent safe insertion are refused without changing the profile or an existing temporary file. Parsing uses the SDK's non-executing YAML dialect: `!!js` scalars remain expression data and are never evaluated by `inject`. This is syntax and injection-safety validation; plugin configuration, full composition and actual host loading still require the later checks below.

配置文件须为由 mapping 条目组成的单个 YAML 数组。`inject` 保留普通 block YAML（包括字段内的 flow 对象和数组）及 JSON 形式的 flow 序列。输入为 JSON 序列时，受管条目连同 YAML 注释标记插入右方括号内；输出仍是 `.yml` flow 序列，不再是严格 JSON 文档。用户条目不会重新序列化。保留的起止标记须独占一行，且各出现一次。

`inject` 在创建临时文件前解析原文件、移除受管区后的内容和拟写入结果，并核对结果只在原有条目后加入受管条目。语法错误、重复 mapping key、歧义 Guard 配置、包名不符、标记损坏或无法安全插入的文档边界都会在写入前拒绝；profile 和已有临时文件均保持不变。解析沿用 SDK 的非执行 YAML 方言，`!!js` 标量只保留为表达式数据，`inject` 不执行它。该步骤只核验语法与注入安全，插件配置、完整组合配置和真实宿主载入仍须经过下述检查。

**Check both the JSON verdict and the exit status.** Accepted commands print `status: "supported"`. A missing graph, drift, incompatible implementation or untrusted registry description reports a specific `reason_code` on stderr and exits 1. `inspect-graph` is a pre-install graph check; it does not grant runtime authority.

For Headless, use its profile path for the host-lock commands and `dsh --profile headless --dump-config` for the dump. On Windows, use the
installed `.cmd` launcher and Windows absolute paths. A strict repeat leaves
the package and profile contents unchanged. Restarting or enabling a daily
profile remains a separate user action.

## Check a Headless profile before installation

A DSH Headless profile can have no external dependencies and no private `node_modules` or lockfile. From an accepted package or matching source checkout, `node bin/dsh-completion-guard-host-lock.mjs inspect-graph --runtime-root <runtime> --profile-root <profile>` checks that state without initializing or launching the profile.

This narrow case requires the installation-owned `dsh-base` and `dsh-headless` bundles, with a matching `dsh-web-app` bundle allowed between them, a complete audited runtime core, and matching bundle versions, package-map origins and patch files. Declared but uninstalled dependencies, partial map/lock pairs, unexplained local modules and foreign parent-module fallbacks are rejected. Existing profiles with both graph files retain their active-importer checks; damaged files are not treated as an empty graph.

The result labels `inspection_scope: pre_install_target` and `profile_graph.state: dependency_free_headless`, with the manifest hash and bundle identities. Its package rows describe the verified runtime core used for this installation target, not a private profile importer or a live boot. After installing Guard, the `inspect`, `inject` and runtime replay checks still require the profile's package map, lockfile and installed plugin binding. This pre-install result cannot replace those checks.

## What changes in the lock

The generator writes `hostLockPolicy: dsh-core/v1`, the actual runtime/profile
source roots, platform/profile kind and the actual core package graph. The
core manifest is version 2. Each session mount validates those graph sources
exactly once; ordinary replay (resume, compaction, step and command refresh)
consumes that result without rescanning, and every entry that grants
certificate authority — completion certificates, mutation authorization,
release pre-effect decisions and Goal/Stop boundaries — validates the lock
freshly at the moment of its own decision.

Version 0.16.1 uses `dsh-0.4.0-rc.2-core-v1` for the reviewed baseline. Guard authenticates the mapped files and verifies that imports reach the expected installed instance. Different packages may legitimately resolve the same dependency name to different versions. On Desktop, each checked import is resolved from its owning package in the signed app archive. A nearer shadow, missing dependency, wrong export target or escaped path fails even if the installed version numbers match.

The manifest's `registry-derived-pending-native-audit` provenance and empty `auditedPlatforms` list describe its immutable source audit, which is part of the lock digest. Native acceptance belongs to each exact artifact's separate Release annexes; it does not rewrite that digest. Inspection, injection and dump verification report `audit_provenance` alongside the cohort and digest.

**Which failure code you see depends on the lock generation you are holding**, and
that matters for deciding whether you are migrating or just drifting:

- A **pre-0.4.3** lock — no `hostLockPolicy: dsh-core/v1`, or no recorded
  runtime/profile roots — reports `host_lock_migration_required`. Removing its
  market row by hand is not migration. Reinspect, inject and verify the actual
  environment.
- A **0.4.3-or-later** lock already carries the policy and the roots, so it never
  reports `host_lock_migration_required`. It reports the mismatch instead:
  `host_lock_version_mismatch` when the installed core package versions differ from
  the cohort, or `host_lock_installed_graph_drift` when the re-read graph resolves
  to a different digest than the lock recorded. Both are the expected answers after
  a DSH upgrade, and both are cured by re-running inspect, inject and verify against
  the new runtime rather than by editing the lock.

Historical requirements and session records are retained; old locks and certificates do not sign or authorize new tasks. DSH versions below `0.4.0-rc.2` are outside the 0.16.1 support range. Prior artifact acceptance remains bound to its original subject.
The shared digest-v3 encoder and its upstream fixtures are unchanged.

## Official Desktop profile

Stop the Desktop app before installing or rebuilding its lock. Use the CLI carrier shipped with that app: `Contents/Resources/runtime/cli/bin/dsh` on macOS, or `resources\runtime\cli\bin\dsh.cmd` in the Windows installation. A separately installed `dsh` CLI cannot manage the reserved Desktop profile.

Before replacing the app or Guard, preserve the old package and effective modes. If migration is needed, save the local inventory and freeze a receipt before replacement. Complete adoption and verification before starting Desktop. For a fresh installation there is no old-mode adoption. Install Guard through that carrier with `plugin --profile desktop add dsh-completion-guard@0.16.1`. Use the profile's own host-lock tool and the app's physical `app.asar` as `--runtime-root`. The default profile is `$DSH_HOME/profiles/desktop`, or `.dsh/profiles/desktop` under the user's home when `DSH_HOME` is unset. This POSIX example starts after installation:

```sh
DSH_DESKTOP_ASAR=/absolute/path/to/DeepSeek-Harness.app/Contents/Resources/app.asar
DSH_DESKTOP_PROFILE=/absolute/path/to/.dsh/profiles/desktop
GUARD_DESKTOP_LOCK="$DSH_DESKTOP_PROFILE/node_modules/.bin/dsh-completion-guard-host-lock"
"$GUARD_DESKTOP_LOCK" inspect --profile desktop --runtime-root "$DSH_DESKTOP_ASAR" --profile-root "$DSH_DESKTOP_PROFILE"
```

After `inspect` returns `supported`, run `dump-desktop` followed by `verify-dump` if a lock exists. Keep a passing lock. Use `inject` only for a missing or stale lock, then verify a fresh dump. If it reports `inspect_with_rebind_registry`, use the [registry procedure](#rebinding-compatible-package-versions). Stop on any other failure.

`inspect` 返回 `supported` 后，如果已有锁，先运行 `dump-desktop` 导出新配置，再运行 `verify-dump` 核验。通过就保留原锁。仅在缺锁或锁已失效时执行 `inject` 写锁，然后重新导出并核验。若提示 `inspect_with_rebind_registry`，请改按[联网核验步骤](#rebinding-compatible-package-versions)操作。其余失败须先排查。

```sh
"$GUARD_DESKTOP_LOCK" inject --profile desktop --runtime-root "$DSH_DESKTOP_ASAR" --profile-root "$DSH_DESKTOP_PROFILE"
"$GUARD_DESKTOP_LOCK" dump-desktop --profile desktop --runtime-root "$DSH_DESKTOP_ASAR" --profile-root "$DSH_DESKTOP_PROFILE" > desktop-composed.yml
"$GUARD_DESKTOP_LOCK" verify-dump --profile desktop --runtime-root "$DSH_DESKTOP_ASAR" --profile-root "$DSH_DESKTOP_PROFILE" --dump-config desktop-composed.yml
```

On Windows use the `.cmd` host-lock launcher and the installation's `resources\app.asar` path. `dump-desktop` authenticates the carrier and uses the app's bundled configuration APIs to compose the same bundle/profile/home layers, without starting a host. It writes the profile's empty loader anchor as the official dump API does. Preserve any composed output privately because user configuration may contain secrets; it is not a Release attachment.

`verify-dump` checks the injected Guard host-lock fields against the active graph (`verification_scope: guard_host_lock_fields`); it does not parse or validate every other entry in the composed configuration (`configuration_syntax: not_checked`). A supported lock readback cannot certify that the entire YAML is complete or that the host can load it. Keep the composed output private and require the official complete configuration parser and actual host loading as subsequent checks.

Require `supported` from `inspect` and `verify-dump`, and from `inject` when used. Keep Desktop stopped until all checks pass, then open the app when needed. Guard never edits the app archive or restarts the graphical app.

The official plugin market (`dshmarket`) can be installed into the same Desktop profile through the official management entry; its package name neither conflicts with the Desktop bundle tuple nor grants any trust. Installing or removing the market changes the profile's importer, so the previous Desktop lock stops matching (`host_lock_installed_graph_drift`) and must be rebuilt with the full four-step flow: `inspect`, then `inject`, then generate a NEW composed dump with `dump-desktop`, then verify that new dump with `verify-dump --dump-config <new file>`. `dump-desktop` only composes a configuration for readback; it never substitutes for `verify-dump`. Verify the dump generated after this rebuild — a dump captured before the market change no longer matches and must be discarded. Rebuild the lock on this machine; a lock or digest copied from another profile or machine is not valid evidence. You can quit and reopen Desktop manually. Guard cannot certify a Desktop restart requested by the market.

Desktop 升级顺序相同：先按前述流程只读预检，再停止应用，必要时将宿主升级至最低要求，再用应用附带的 CLI 安装 Guard。普通外部 CLI 无法管理保留的 Desktop profile。以应用的 `app.asar` 和实际 Desktop profile 路径执行 `inspect`、`inject`、`dump-desktop`、`verify-dump`，确认三项 JSON 回读均为 `supported` 后，核对完整组合配置，再打开应用并观察插件实际加载。Desktop 的 `verify-dump` 只核验 Guard 宿主锁字段，不验证其他 YAML 字段或完整宿主加载。随后仍须核对官方组合配置，并实际冷启动观察目标插件加载。`dump-desktop` 不启动宿主；配置输出可能包含私人信息，请留在本机。Guard 不修改应用归档，也不负责应用重启。官方插件市场（`dshmarket`）可以通过官方管理入口安装到同一 Desktop profile；其包名既不与 Desktop bundle 元组冲突，也不授予任何信任。安装或移除市场会改变 profile 的 importer，旧 Desktop 锁因此不再匹配（`host_lock_installed_graph_drift`），需要用完整四步流程重建：先 `inspect`，再 `inject`，然后用 `dump-desktop` 生成新的组合配置，最后用 `verify-dump --dump-config <新文件>` 校验这份新配置。`dump-desktop` 只负责生成配置供回读，不能替代 `verify-dump`。请校验本次重建后新生成的 dump——市场变化前捕获的旧 dump 已不匹配，应当丢弃。请在本机重建锁；从其他 profile 或其他机器复制的锁或摘要不构成有效证据。可以手动退出并重新打开 Desktop。Guard 仍无法认证插件市场发起的 Desktop 重启请求。

## Market and restart

Core compatibility does not certify the optional market restart adapter.
Market's current HTTP capability response and a matching disk manifest cannot
prove which provider bytes the service has loaded. Current DSH provides no
independent loaded-instance verifier, so this adapter remains unavailable.
An explicit restart requirement stays pending with a binding-unavailable
reason. Other guarded work continues; package apply proves disk state only.

A trusted embedding can supply a loaded-instance verifier to the version-2
service adapter. Its provider identity binds the actual version, integrity,
loaded tree, profile, origin and protocol. Its instance identity additionally
binds the process and boot. Only a persisted restart intent may connect the
expected old instance to a verified new instance of the same provider.
Provider replacement, arbitrary process drift and old version-1 credentials
cannot close that intent. These checks do not isolate a process from a
concurrently malicious process running as the same user.

## Acceptance records

Use the [native entrypoint](LOCAL_ACCEPTANCE.md) with explicit core targets
and a Web market version. Supplied daily target paths are read-only preflight
inputs. The driver creates its own isolated profiles, with no market in
Headless. Real market HTTP lifecycle checks and protocol unit fixtures are
separate from Guard adapter certification. Each native annex belongs to one
exact artifact and platform; publication is recorded on its GitHub Release.

## Rebinding compatible package versions

A newer DSH can satisfy the version requirement while the lock still describes the previous installation. Check the selected profile with `inspect`. If the report suggests `inspect_with_rebind_registry`, keep the host stopped and check the actual installation against the official registry. For an installed, selected Guard bundle, use the same profile and runtime arguments as above.

1. Run `inspect --rebind-registry` on a disposable profile copy first. For a dependency-free target, use `inspect-graph --rebind-registry` before installing. This verifies the official archives and runs bounded interface probes. Allow up to ten minutes for registry acquisition. If Node needs your configured HTTPS proxy, use `node --use-env-proxy /absolute/prepared-package/bin/dsh-completion-guard-host-lock.mjs` as the command for both online steps. Append the operation and profile arguments. Use the JavaScript file directly, bypassing shell and `.cmd` wrappers.
2. After checking the backup, run `inject --rebind-registry` on the actual profile. It verifies the actual graph again and writes the lock only on success. A registry timeout leaves compatibility undecided. If the check fails, keep Guard disabled while diagnosing the failure or restore the last verified host, Guard package and configuration together.
3. Run the normal dump and `verify-dump` commands without the registry flag. Desktop uses `dump-desktop`. These checks read the saved receipt and recheck the files, roots and dependency routes offline. A copied or modified lock cannot replace those checks.

升级 DSH 后，版本可能符合要求，旧锁却仍对应上一次安装。先检查每套配置的 `inspect` 结果。如果提示 `inspect_with_rebind_registry`，保持宿主关闭，按以下顺序操作。

1. 在已选中 Guard 的配置副本上先用 `inspect --rebind-registry` 对照官方包验证文件与接口。全新且没有外部依赖的配置可在安装前使用 `inspect-graph --rebind-registry`。联网获取最多需要十分钟。若需使用已配置的 HTTPS 代理，两次联网检查都用 `node --use-env-proxy /absolute/prepared-package/bin/dsh-completion-guard-host-lock.mjs`，后接操作和各入口的参数。请直接指定解包后的脚本，不能把 shell 或 `.cmd` 启动器传给 Node。
2. 核对备份后，在实际配置上用 `inject --rebind-registry` 重新检查，成功后写入新锁。下载超时表示核验未完成。核验失败时，保持 Guard 停用并排查原因，或将宿主、Guard 和配置一起恢复到上次通过核验的组合。
3. 按前文步骤导出配置并执行 `verify-dump`，两步均无须加联网参数。Desktop 用 `dump-desktop` 导出。工具会离线核对已保存的核验结果、实际文件、路径和依赖。

For signed Desktop, start with offline inspection. If you get a registry rebinding instruction, follow it against the actual signed app with the normal Desktop arguments. Keep the previously verified installation until the replacement passes.

For an unregistered clean vendor release on a supported platform and architecture, Guard can reuse the reviewed rewrite of the Electron launcher. Guard verifies the operating system's vendor signature, the package and launcher against npm, the Desktop manifest, and the code that selects the platform and architecture. It also verifies the actual import paths and binds the result to the profile's host lock. If another executable differs, the launcher no longer fits the reviewed rule, or an interface check fails, Guard refuses that installation until the affected part is reviewed.

签名 Desktop 先做离线检查。如果提示联网重绑，沿用 Desktop 参数，在实际签名应用上核验。新安装通过前，保留上次核验成功的安装。

尚未单独登记的官方签名版在受支持的平台和架构上，可以沿用已审核的 Electron 启动器改写。Guard 通过操作系统核验厂商签名，对照 npm 核对包身份及启动器，再检查 Desktop 清单和平台、架构选择代码。它还会追踪实际加载路径，并将核验结果绑到这套配置的宿主锁。若其他可执行文件存在差异、启动器超出已审核的改写范围，或接口检查失败，则暂停使用这套安装，直到相应内容通过审查。

The version floor admits later releases and RCs by SemVer precedence. A new version does not by itself prove that Guard can read its events or authorize its effects. Rebinding separates published installation identity from adapter qualification:

- Published identity is acquired from the official npm registry for each exact installed `name@version`. The registry integrity must agree with the installed lock, and the downloaded archive must reproduce that integrity. The archive supplies the manifest and module digests; local manifests and local lockfile SRI alone never establish provenance.
- Qualification is independent of version rows. Comments and formatting can retain reviewed program identity; unrelated unconsumed modules are allowed. Equivalence also checks ordered entry-selection fields and the consumed dependency graph. Changing `exports`, `main`, `imports` or an active dependency requires qualification of the actual selected entry, even when the old file remains intact. Changed programs must pass `guard-host-contract/v2` API and Session V4 behavior checks using actual bare package resolution in separate ESM/CJS Node processes. These check immutable, contiguous event snapshots, restore preservation/refusal, fork recovery and unknown tool outcomes, plus consumed service APIs. A contract failure refuses the affected implementation. Optional Goal failures disable Goal integration while independent core work remains available.
- The probe uses verified archives and exact installed dependency identities in a temporary directory. It receives no user environment or credentials, cannot write files or launch child processes, and has its network entrypoints disabled. It has bounded time/output and does not boot a host, run installation scripts or contact model providers. This is a finite contract check of official code, not certification of every possible host behavior.
- CJS and ESM behavior results are recorded separately. Critical adapter routes must agree on one authenticated target; auxiliary dependencies may use separately authenticated CJS/ESM files. When Node lacks ESM-through-`require` execution, CJS resolution is checked and its behavior remains explicitly unavailable.
- The lock refers to a qualification receipt in the profile's `.dsh-completion-guard/host-contracts/` directory. Keep that receipt with the profile backup. It records the verified files, dependency instances and Node startup conditions for that installation. If the receipt is missing or no longer matches, follow the registry checks to issue a new one for the actual profile. Offline readback checks the files and dependency routes again using the saved qualification.
- Route checks use actual startup conditions from command-line flags and `NODE_OPTIONS`, including custom conditions, disabled addons and `module-sync` availability. Changing these inputs creates a new binding. Custom loaders or ambiguous configuration are refused rather than approximated.
- A changed graph or trust description creates a new lock identity. Existing completion certificates and private authority records retain their old digest and cannot transfer. Reinject the lock, restart the profile under the user's control, and obtain new evidence.

Rebinding writes only its qualification receipt and, for `inject`, the managed lock configuration. It does not start DSH, install packages, publish, or mutate session history. Foreground/default-workdir interpretations retain their narrower reviewed-byte qualification. Native acceptance of a later DSH version remains separate from this source-level compatibility rule.

## 0.9.0 session modes / 会话模式

The automatic default introduced in 0.9.0 applies when a new root session has no explicit activation setting. Preserve old effective modes before replacing Guard, then use [activation inspect/adopt/verify](ACTIVATION_MIGRATION.md). Host-lock rebinding does not migrate modes or re-sign certificates. Existing bindings override defaults; explicit conflicts refuse. `standard` and persisted off/on retain their contracts. Missing modes remain unknown. Rollback and the current Windows storage capability gap are described in that guide.

0.9.0 引入的默认模式变化只适用于新建根会话，0.10.0 继续保留该规则。更换 Guard 前保存旧有效模式，再按迁移说明清点、采纳及核验。重绑宿主锁不迁移模式、不重签证书；已有绑定覆盖缺省，显式冲突拒绝。standard 及持久化 off/on 合同不变，缺失模式保持 unknown，回退及 Windows 存储能力缺口见该说明。

## Old-format migration refusals / 旧格式迁移拒绝

Before replacing the host or Guard, preserve old sources and use the [activation migration guide](ACTIVATION_MIGRATION.md). An official format refusal is a pending host-support boundary. `inventory` plus user-reviewed `select` permits readable rows to proceed while binding full coverage and excluded metadata; pass the same `--selection` to inspect/adopt/verify and distinguish `selected_complete` from whole inventory completion. Keep original logs and old-mode sources for pending rows; future host support requires a fresh scan and source/scope verification.

替换宿主或 Guard 前保留旧来源并按上述迁移说明清点。官方格式拒绝是 pending 的宿主支持边界；inventory 加用户审核的 select 可让可读项先行，同时绑定全库存与排除项元数据。inspect/adopt/verify 全程携带同一 --selection，selected_complete 不当作整库完成。pending 保留原日志及旧模式来源，等待官方支持后重新清点、核验来源和范围。
