# Release acceptance / 发版验收

This page lists the checks to run. Check CI against the exact source commit. For a published package, match the commit and package SHA-256 in the [release for that version](https://github.com/GreenLv/dsh-completion-guard/releases) to the native reports for each platform.

本文列出验收要求。先核对源码提交对应的 CI 结果。核对已发布版本时，请查看[对应版本的发布记录](https://github.com/GreenLv/dsh-completion-guard/releases)，确认各平台实机报告中的源码提交和安装包 SHA-256 与该版本一致。

## 0.16.0 / DSH 0.4.0-rc.1 candidate contract

Check refusal below the new minimum. Verify that dependency checks follow the actual importing package and can distinguish resolved instances of the same package name. Exercise nested imports, CJS and ESM routes, tampered or missing packages and stale lock receipts. Check that Guard's notices carry their own source and cannot act as user authorization. Re-run all applicable historical cases against the candidate.

Use the same frozen package on macOS arm64 and Windows x64. Check Web and Headless independent installation, repeated installation without writes, lock rebuild and offline readback, startup, protected actions and cleanup. Exercise the warm-process redirect, deny and recovery controls on both CLI profiles. Verify the signed Desktop separately, including both no-op checks and lock changes when the market plugin is installed, removed and reinstalled. Record the loaded instance and real commands independently of the card's compatibility label.

检查新下限以下的宿主会被拒绝。核对依赖时，按发起加载的包区分实际解析到的同名依赖。覆盖嵌套加载、CJS 和 ESM 路径、被改动或缺失的包及旧锁收据。检查 Guard 提示保留自己的来源，不能当作用户授权。用本候选重跑适用的历史案例。

macOS arm64 和 Windows x64 必须使用同一份冻结包。Web 与 Headless 独立验证安装、再次安装无写入、重绑后离线核验、启动、受保护操作和清理，并分别检查暖进程中的依赖重定向、拒绝及恢复。签名 Desktop 另测两层重复安装检查，核对市场插件安装、移除和重装时的锁变化。实际加载的实例与命令单独记录。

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
