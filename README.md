# DSH Completion Guard

[简体中文](README.zh-CN.md)

DSH Completion Guard is a DeepSeek Harness plugin for long or resumed tasks. It keeps track of what you asked for, what you ruled out, and what still needs checking.

If you ask DSH to edit a file and run its tests, Guard looks for a saved result for that file and those tests before certifying completion.

![Task requirements and matching evidence are checked before completion is certified](https://raw.githubusercontent.com/GreenLv/dsh-completion-guard/650a952a7d44d4be2b9019dadc2f11e5104ff06e/assets/social/completion-guard-hero.png)

## Install or upgrade

Guard 0.14.0 requires DSH `0.3.0-rc.2` or later. If your host is older, follow the [upgrade steps](docs/HOST_LOCK_UPGRADE.md) before installing Guard. Each Web, Headless or Desktop profile must pass its own checks, including on newer hosts. Use Node.js `^24.22.3 || >=26.13.1`, Cordis `>=4.2.0` and pnpm `>=11`.

- **First installation.** Follow the [installation guide](docs/GETTING_STARTED.md) for the profile you use. Complete its read-only pre-install checks for an existing profile before stopping the host. A fresh profile has no old block to check. Install Guard, write the **host lock** that records the packages and locations the profile loads, then verify the resulting configuration before starting DSH.
- **Upgrade with existing Guard sessions.** Complete the profile’s read-only pre-install checks, then stop the processes that write session data. Before replacing DSH or Guard, keep the old installation, your activation and policy settings, and the records that establish each session's mode. Follow the [migration guide](docs/ACTIVATION_MIGRATION.md) to check the active storage directory and freeze the session inventory. Use a separately prepared new reader if the old host is below the minimum version. After installing, rebuild and verify the host lock. Valid existing mode bindings are retained, including verified `0.13.4` bindings. Adopt old modes only for sessions that need migration, then verify before restarting. Old locks and completion certificates do not authorize new tasks.

See the [dependency advisories](docs/DEPENDENCY_SCAN.md) for known issues in development dependencies.

## Start a task or return to one

When reopening a session, wait for “载入历史” (loading history) to finish if it appears. DSH reads the saved history and Guard rebuilds its checklist, which can take time even on a later visit. Then run `/context-guard status`.

- A new session started from scratch normally shows `armed`. Guard waits for your first message or attachment, then starts tracking requirements in that same step. This default is called `always`.
- With explicit `activation: opt-in`, run `/context-guard on` to start tracking.
- An existing session keeps its verified initial mode and its saved on/off state. If the settings disagree with its saved mode, or the binding is missing or damaged, Guard reports the problem and withholds certification. Follow the [configuration guide](docs/GETTING_STARTED.md#choose-the-default-for-new-sessions) to change the default for new sessions.

Ask DSH to do your task as usual. When a result is missing or refers to the wrong file, command, or other target, Guard leaves that check open. Use `/context-guard status` to see what remains, `/context-guard diagnose` to understand a completion verdict, and `/context-guard off` or `on` to change protection for the current session. See the [command reference](docs/GETTING_STARTED.md#session-commands) for the other controls.

## What Guard can verify

Guard checks recorded results, and can hold open the Goal completion path it guards while required evidence is missing. If a task asks you to inspect an image, a successful tool call alone cannot establish what appeared. An investigation can end with a written answer even when Guard has no way to certify its findings.

When a PTC root exposes only `run_code`, an outer successful result or an unverifiable Goal definition cannot certify the guarded Goal. Multi-file edits and moves through `apply_patch` also keep private directories protected. When the host switches tool registration, sessions or workspaces, Guard retains existing authorizations and refusals.

DSH runs the tools and controls permissions. Guard starts with its `standard` policy. For stricter verification or an explicit release contract, see [completion policies](docs/GETTING_STARTED.md#completion-policies). Guard keeps size-limited, redacted records. See [privacy and stored data](docs/PRIVACY.md) for what those records contain.

## Documentation

- [Installation and first load](docs/GETTING_STARTED.md), [old-session migration and rollback](docs/ACTIVATION_MIGRATION.md)
- [Changelog](CHANGELOG.md), [host compatibility](docs/COMPATIBILITY.md), [distribution](docs/distribution.md)
- [Documentation index](docs/README.md) for architecture, tests, acceptance records and the relationship to Codex Context Guard

## npm download history

![Cumulative npm downloads for the old and current package names](https://raw.githubusercontent.com/GreenLv/dsh-completion-guard/stats/npm-downloads.svg)

The chart separates the two npm package names and marks the August 2026 rename. Counts measure registry downloads. See the [source data](https://raw.githubusercontent.com/GreenLv/dsh-completion-guard/stats/npm-downloads.json) and [collection status](https://raw.githubusercontent.com/GreenLv/dsh-completion-guard/stats/refresh-status.json).
