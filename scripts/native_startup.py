#!/usr/bin/env python3
"""Minimal native startup drill for Headless and Desktop before freeze.

This is a pre-freeze smoke check only. It uses the real isolated runtime,
official isolated environment, inert probe over the real createProbeAgent path
and the signed Desktop init/backend host runner. It never installs Guard,
builds a tgz, launches the graphical shell, requests a model or touches daily
profiles. A passing receipt is not complete native acceptance.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import platform
import re
import secrets
import subprocess
from pathlib import Path
from typing import Any

MODES = ("headless", "desktop")
SCHEMA = "dsh-native-startup/v1"
PROBE_SCHEMA = "dsh-native-startup-probe/v1"
DRIVER_SCHEMA = "dsh-desktop-driver/v1"
STARTUP_DRIVER_FILES = ("native_acceptance.py", "native_startup.py", "native_host_acceptance.py",
                        "native_startup_probe.mjs", "native_host_probe.mjs")
DESKTOP_STARTUP_DRIVER_FILES = ("native_desktop_acceptance.py", "native_desktop_tools.mjs", "native_profile_preservation.mjs")
HEADLESS_TIMEOUT = 120
DESKTOP_TIMEOUT = 150
MAX_RECEIPT_BYTES = 1024 * 1024


def _load(name: str, filename: str) -> Any:
    path = Path(__file__).resolve().with_name(filename)
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


desktop = _load("native_startup_desktop_helpers", "native_desktop_acceptance.py")
host = desktop.host


class StartupError(RuntimeError):
    def __init__(self, message: str, diagnostic_code: str | None = None):
        super().__init__(message)
        self.diagnostic_code = diagnostic_code


class StartupLost(StartupError):
    child_state_unknown = True


def startup_probe_digest(root: Path, mode: str = "headless") -> str:
    """Bind the actual probe/createProbeAgent path (and Desktop runner)."""
    if mode not in MODES:
        raise ValueError("unsupported startup mode")
    names = STARTUP_DRIVER_FILES + (DESKTOP_STARTUP_DRIVER_FILES if mode == "desktop" else ())
    digest = hashlib.sha256(b"dsh.native-startup-probe/v1\n")
    for name in names:
        path = root / "scripts" / name
        if path.is_symlink() or not path.is_file():
            raise RuntimeError("startup probe driver dependency unavailable")
        digest.update(name.encode("utf-8") + b"\0" +
                      hashlib.sha256(path.read_bytes()).hexdigest().encode("ascii") + b"\n")
    return digest.hexdigest()


def validate_startup_probe(value: Any, nonce: str, pid: int, mode: str,
                           driver_digest: str) -> bool:
    expected_keys = {"schema", "nonce", "pid", "mode", "profile", "status",
                     "real_model_request", "cleanup", "error_code", "driver_sha256"}
    return (isinstance(value, dict) and set(value) == expected_keys
            and isinstance(nonce, str) and re.fullmatch(r"[0-9a-f]{24}", nonce) is not None
            and type(pid) is int and pid > 0
            and value.get("schema") == PROBE_SCHEMA
            and value.get("nonce") == nonce
            and type(value.get("pid")) is int and value.get("pid") == pid
            and value.get("mode") == mode and value.get("profile") == mode
            and value.get("status") == "passed"
            and value.get("cleanup") == "passed"
            and value.get("real_model_request") is False
            and value.get("error_code") is None
            and value.get("driver_sha256") == driver_digest)


def validate_desktop_driver(value: Any, runner_pid: int | None = None) -> bool:
    if (not isinstance(value, dict)
            or set(value) != {"schema", "ready", "fatal", "shutdown_acknowledged",
                              "exit_code", "signal", "pid"}
            or value.get("schema") != DRIVER_SCHEMA
            or value.get("ready") is not True or value.get("fatal") is not False
            or value.get("shutdown_acknowledged") is not True
            or type(value.get("exit_code")) is not int or value.get("exit_code") != 0
            or value.get("signal") is not None
            or type(value.get("pid")) is not int or value.get("pid") <= 0):
        return False
    if runner_pid is not None and value["pid"] == runner_pid:
        return False
    return True


def _read_receipt(path: Path) -> Any:
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_RECEIPT_BYTES:
        raise StartupError("startup receipt missing or unsafe", "STARTUP_OUTPUT_INVALID")
    def unique(items):
        if len(dict(items)) != len(items):
            raise ValueError("duplicate receipt key")
        return dict(items)

    try:
        return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)
    except (OSError, UnicodeError, ValueError):
        raise StartupError("startup receipt unreadable", "STARTUP_OUTPUT_INVALID") from None


def preflight_startup_inputs(root: Path, runtime_root: Path, mode: str, cohort: str) -> str:
    """Check real runtime/version/platform inputs without installing or booting."""
    if mode not in MODES:
        raise RuntimeError("startup requires one mode: headless or desktop")
    if not isinstance(cohort, str) or not cohort:
        raise RuntimeError("startup cohort version is required")
    if mode == "headless":
        system = platform.system()
        if system not in ("Darwin", "Linux", "Windows"):
            raise RuntimeError("headless startup platform is unsupported")
        manifest, selected = host.preflight_host_inputs(
            root, runtime_root, {"web": cohort, "headless": cohort}, "legacy")
        headless = selected.get("headless") if isinstance(selected, dict) else None
        if not isinstance(headless, dict):
            raise RuntimeError("headless startup cohort unavailable")
        platform_key = "windows" if system == "Windows" else "posix"
        accepted = headless.get("acceptedPlatforms")
        if not isinstance(accepted, list) or platform_key not in accepted:
            raise RuntimeError("headless startup platform mismatch")
        if manifest.get("version") not in headless.get("supportedGoalVersions", []):
            raise RuntimeError("headless startup runtime version mismatch")
        host.preflight_execution_access()
        host.preflight_link_access()
        return manifest["version"]
    desktop.preflight_desktop_inputs(root, runtime_root, cohort)
    return cohort


def startup_command(root: Path, runtime: Path, temporary: Path, environment: dict[str, str],
                    config: dict[str, Any]) -> list[str]:
    mode = config["mode"]
    patch = host.native_probe_patch(root / "scripts/native_startup_probe.mjs", config)
    overlay = temporary / "startup.patch.json"
    if mode == "headless":
        cli = runtime / "node_modules/@deepseek-ai/dsh/lib/bin.js"
        options, task = host.native_probe_profile_options(mode)
        patches = [patch, {"id": "goal-round-driver", "disabled": True}, *options]
        overlay.write_text(json.dumps(patches), encoding="utf-8")
        return ["node", str(cli), "--profile", mode, "--patch", str(overlay), *task]

    helper = root / "scripts/native_desktop_tools.mjs"
    profile = temporary / "dsh/profiles/desktop"
    overlay.write_text(json.dumps(patch), encoding="utf-8")
    desktop.assert_slot_available()
    for action in (["init", str(runtime), str(profile)],
                   ["startup-probe", str(runtime), str(profile), str(overlay)]):
        host.run_host_command(temporary, {**environment, "ELECTRON_RUN_AS_NODE": "1"},
                              *desktop.electron_command(runtime, helper, *action))
    return ["node", str(helper), "host", str(runtime), str(profile), str(temporary / "desktop")]


def verify_session(temporary: Path, config: dict[str, Any], pid: int) -> None:
    base = Path(config["output"])
    expected = temporary / f"{base.name}.{pid}.json"
    matches = list(temporary.glob(base.name + ".*.json"))
    if not matches:
        raise StartupLost("session receipt missing", "STARTUP_OUTPUT_MISSING")
    if matches != [expected]:
        raise StartupError("session receipt mismatch", "STARTUP_OUTPUT_MISMATCH")
    value = _read_receipt(expected)
    if not validate_startup_probe(value, config["nonce"], pid, config["mode"], config["driverSha256"]):
        if isinstance(value, dict) and value.get("cleanup") == "failed":
            raise StartupLost("session disposal failed", "STARTUP_CLEANUP_FAILED")
        raise StartupError("session creation or receipt invalid", "STARTUP_PROBE_FAILED")


def rehearse(root: Path, runtime: Path, mode: str, cohort: str, commit: str,
             preflight: bool = False) -> dict[str, Any]:
    """One disposable host, no Guard install, transfer intent or acceptance gates."""
    result = {"schema": SCHEMA, "mode": mode, "source_commit": commit,
              "platform": platform.system(), "cohort": cohort, "status": "failed",
              "full_acceptance": False, "real_model_request": False, "failure": None}
    temporary = process = None
    remaining = []
    stage = "input_checks"
    try:
        digest = startup_probe_digest(root, mode)
        result["startup_driver_sha256"] = digest
        result["version"] = preflight_startup_inputs(root, runtime, mode, cohort)
        if preflight:
            result["status"] = "passed"
            return result
        stage = "prepare"
        temporary = host.host_temporary_root()
        environment = host.isolated_environment(temporary)
        work = temporary / "work"
        work.mkdir()
        config = {"nonce": secrets.token_hex(12), "mode": mode, "profile": mode,
                  "workRoot": str(work), "output": str(temporary / f"{mode}.probe"),
                  "driverSha256": digest}
        argv = startup_command(root, runtime, temporary, environment, config)
        stage = "host_start"
        process = subprocess.Popen(argv, cwd=work, env=environment, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   start_new_session=platform.system() != "Windows")
        stage = "host_wait"
        code = process.wait(timeout=HEADLESS_TIMEOUT if mode == "headless" else DESKTOP_TIMEOUT)
        pid = process.pid
        if mode == "desktop":
            stage = "desktop_handshake"
            # The runner and the signed backend are different processes.
            try:
                driver = _read_receipt(temporary / "desktop.driver.json")
            except (StartupError, OSError) as error:
                raise StartupLost("driver receipt unavailable", "STARTUP_DRIVER_INVALID") from error
            if not validate_desktop_driver(driver, pid):
                if (not isinstance(driver, dict) or driver.get("shutdown_acknowledged") is not True
                        or type(driver.get("exit_code")) is not int or driver["exit_code"] != 0
                        or driver.get("signal") is not None):
                    raise StartupLost("shutdown unconfirmed", "STARTUP_DRIVER_SHUTDOWN_FAILED")
                raise StartupError("invalid Desktop handshake", "STARTUP_DESKTOP_HANDSHAKE_FAILED")
            pid = driver["pid"]
            result["desktop"] = {"ready": True, "shutdown_acknowledged": True}
        stage = "session"
        verify_session(temporary, config, pid)
        stage = "host_exit"
        if code != 0:
            raise StartupError("nonzero host exit", "STARTUP_EXIT_NONZERO")
        result["session"] = {"pid": pid, "created": True, "disposed": True}
    except (Exception, KeyboardInterrupt) as error:
        result["failure"] = json.loads(host.failure_note(stage, error))
        if host.unknown_child_state(error):
            remaining.append("child_state_unknown")
    finally:
        if process is not None:
            remaining.extend(host.cleanup_owned_processes([process]))
            try:
                if mode == "desktop":
                    desktop.assert_slot_available()
                elif host.discover_owned_hosts(Path(argv[1]), [temporary / "startup.patch.json"]):
                    remaining.append("headless_still_running")
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                remaining.append("host_cleanup_unconfirmed")
        if temporary is not None:
            try:
                host.remove_owned_host_temporary(temporary, unsafe=bool(remaining))
            except OSError:
                remaining.append("temporary_cleanup_failed")
            if temporary.exists():
                remaining.append("temporary_root")
        result["cleanup"] = {"status": "failed" if remaining else "passed", "remaining_ids": remaining}
    if result["failure"] is None:
        if remaining:
            result["failure"] = {"stage": "cleanup", "diagnostic_code": "STARTUP_CLEANUP_FAILED"}
        else:
            result["status"] = "passed"
    return result
