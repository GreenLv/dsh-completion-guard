# Release acceptance / 发版验收

This page lists the checks to run. Check CI against the exact source commit. For a published package, match the commit and package SHA-256 in the [release for that version](https://github.com/GreenLv/dsh-completion-guard/releases) to the native reports for each platform.

本文列出验收要求。先核对源码提交对应的 CI 结果。核对已发布版本时，请查看[对应版本的发布记录](https://github.com/GreenLv/dsh-completion-guard/releases)，确认各平台实机报告中的源码提交和安装包 SHA-256 与该版本一致。

## 0.16.1 / DSH 0.4.0-rc.2 candidate contract

Verify that Guard refuses hosts below the new minimum. On each platform, test Web and Headless against their actual dependencies, including warm-process redirect, denial and recovery. Repeat all applicable historical cases, including the checks that keep Guard's own notices from authorizing work.

Check signed Desktop separately. Verify the reviewed Electron launcher rewrite for an unregistered clean vendor build. Refuse invalid signatures, incorrect platform or architecture, a changed launcher or platform-selection program and unauthorized executable differences. Check actual import paths and offline lock readback. Controlled fixtures can exercise the unregistered-build rule. Native results apply to the signed builds used in the run.

Use the same frozen package on macOS arm64 and Windows x64. Verify install and repeated install, lock inspection and rebuilding, startup, the loaded Guard instance, command registration, protected actions and cleanup. Include both Desktop repeat-install checks and check the Desktop lock after adding, removing and reinstalling the market plugin.

检查低于新下限的宿主会被拒绝。在两个平台上，分别核对 Web 与 Headless 实际加载的依赖，并检查暖进程中的路径变化、拒绝与恢复。重跑适用的历史案例，包括 Guard 自己的提示不能充当用户授权的检查。

签名 Desktop 单独验收。验证尚未登记的官方签名版能够复用已审核的 Electron 启动器改写，并拒绝无效签名、错误的平台或架构、改动的启动器或平台选择程序，以及未核验的可执行文件差异。核对实际加载路径和离线回读。用受控样例测未登记构建的规则，实机结果只适用于当次使用的签名构建。

macOS arm64 和 Windows x64 使用同一份冻结包。检查安装、重复安装、宿主锁检查与重绑、启动、实际加载的 Guard 实例、命令注册、受保护操作和清理。Desktop 须通过两层重复安装检查，并确认市场插件添加、移除和重新安装后的宿主锁状态。

## Native checks / 实机检查

Run `scripts/native_acceptance.py` from the source checkout on each platform. Use `--preflight` with the intended arguments and a new output path outside the checkout. Once it passes, repeat without `--preflight`. Keep each platform’s report with its package digest and record skipped checks separately.

- **Web and Headless** use `--gate-profile host_bound_v070`. Specify both host cohorts and the Web market version. The driver uses isolated profiles. Keep a backup of `cordis.patch.yml` before changing a [daily profile](HOST_LOCK_UPGRADE.md#upgrade-an-existing-profile).
- **Desktop** uses `--gate-profile desktop_bound` with the signed app’s physical `app.asar` and exact DSH version. Under `dsh-desktop-bound/v2`, repeating the Guard-only installation must preserve every tracked byte and the Guard package tree. After adding the test package, only JSON object key order in `node_modules/.modules.yaml` may change. Preserve failures from both checks. Record GUI observations and real model requests separately from backend checks.

在每个平台的源码仓库中运行 `scripts/native_acceptance.py`，先用正式参数和仓库外的新输出路径加 `--preflight` 预检。通过后去掉该参数执行。平台报告须注明安装包摘要和跳过的检查项。

- **Web 和 Headless** 使用 `--gate-profile host_bound_v070`，分别指定两个入口的宿主包集合，并指定 Web 的市场版本。验收脚本使用隔离配置。修改[日用配置](HOST_LOCK_UPGRADE.md#upgrade-an-existing-profile)前先备份 `cordis.patch.yml`。
- **Desktop** 使用 `--gate-profile desktop_bound`，指定签名应用的实际 `app.asar` 和准确的 DSH 版本。按 `dsh-desktop-bound/v2` 验收时，单独重复安装 Guard，所有跟踪文件及 Guard 安装目录须逐字节一致。加入测试包后再重复安装，仅允许 `node_modules/.modules.yaml` 中的 JSON 对象键顺序变化。保留两项检查的失败记录。图形界面和真实模型请求须另行验证。

## Earlier results / 历史结果

[Earlier acceptance records / 历版验收记录](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/LOCAL_ACCEPTANCE.md) · [Historical public cases / 公开样例历史覆盖情况](https://github.com/GreenLv/dsh-completion-guard/blob/v0.16.0/docs/HISTORICAL_INCIDENT_COVERAGE.md)

The September 2026 public cases covered a subset of incidents. For each candidate, use the maintained case registry to identify every applicable case and record its result against that candidate.

2026 年 9 月的公开样例只覆盖了部分历史问题。每次发版都要按维护中的案例清单逐项判断适用性，并记录本次候选版本的实际结果。
