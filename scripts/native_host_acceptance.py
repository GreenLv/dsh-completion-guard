"""Host-bound exact-artifact acceptance; supplied daily targets are read-only.

The entrypoint creates both profiles below one new temporary DSH_HOME. A
versioned Cordis probe drives real host services without requesting a model.
CI/artifact preconditions are supplied to native_acceptance.py by its caller.
"""
from __future__ import annotations

import io
import hashlib
import configparser
import tarfile
import json
import os
import platform
import re
import secrets
import shutil
import signal
import shlex
import socket
import stat
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

PROBE_CASES = {
    "nonempty_test_certificate", "package_update_rebind_certificate", "generic_pending_and_rebind_no_gain_refusal",
    "history_pagination_roundtrip", "compact_and_persisted_resume", "qualified_pending_boundary",
}
PROBE_V070_CASES = {
    "v070_root_v6_delivery", "v070_ordinary_file_edit_readback",
    "v070_ordinary_test_and_checkpoint", "v070_future_vs_current_stop",
    "v070_short_resume_and_persistence", "v070_legacy_migration",
    "v070_goal_adoption_current_closure", "v070_explicit_release_minimum",
    "v070_history_compaction_restart", "v090_activation_birth_restore_adoption",
    "v070_archive043_git_chain", "v070_archive044_pending_followup",
    "v131_predecessor_activation_restore", "v132_predecessor_activation_restore", "v133_predecessor_activation_restore", "v134_predecessor_activation_restore",
    "v140_predecessor_activation_restore", "v150_predecessor_activation_restore",
}
ACTIVATION_ASSERTIONS = frozenset({
    'birth_source', 'birth_t0', 'birth_bound', 'birth_mode',
    'restore_source', 'restore_t0', 'restore_prefix', 'restore_identity',
    'restore_binding', 'restore_mode', 'deleted_binding_unknown', 'deleted_binding_absent',
    'old_inventory', 'old_adopt', 'old_noop', 'old_binding',
    'old_source', 'old_t0', 'old_identity', 'old_mode',
    'old_create', 'old_flush', 'old_close', 'old_inventory_read', 'old_resume', 'corpus_read',
})
PROBE_V070_DRIVER_FILES = (
    "native_host_probe.mjs", "native_host_probe_v070.mjs", "native_release_fixture_v070.mjs",
    "native_incident_fixture_v070.mjs", "native_upgrade_fixture_v131.mjs",
    "../tests/fixtures/upgrade/legacy-0.13.0-activation.json",
    "../tests/fixtures/upgrade/legacy-0.13.1-activation.json",
    "../tests/fixtures/upgrade/legacy-0.13.2-activation.json",
    "../tests/fixtures/upgrade/legacy-0.13.3-activation.json",
    "../tests/fixtures/upgrade/legacy-0.13.4-activation.json",
    "../tests/fixtures/upgrade/legacy-0.14.0-activation.json",
    "../tests/fixtures/upgrade/legacy-0.15.0-activation.json",
)


def probe_driver_digest(root: Path, protocol: str) -> str:
    """Bind the complete v0.7 driver dependency set; v3 keeps its old identity."""
    if protocol != "v070":
        return hashlib.sha256((root / "scripts" / "native_host_probe.mjs").read_bytes()).hexdigest()
    digest = hashlib.sha256(b"dsh.native-probe.v070\n")
    for name in PROBE_V070_DRIVER_FILES:
        path = root / "scripts" / name
        if path.is_symlink() or not path.is_file():
            raise RuntimeError("v0.7 probe driver dependency unavailable")
        digest.update(name.encode("utf-8") + b"\0" + hashlib.sha256(path.read_bytes()).hexdigest().encode("ascii") + b"\n")
    return digest.hexdigest()


class HostCommandError(RuntimeError):
    def __init__(self, executable: str, exit_code: int, diagnostic_code: str | None = None, stderr: bytes = b""):
        self.stderr_redacted = redacted_host_stderr(stderr)
        self.exit_code = exit_code
        self.executable = Path(executable).name
        self.diagnostic_code = diagnostic_code
        super().__init__(f"host command {self.executable} exited with code {exit_code}")


def known_error_code(data: bytes) -> str | None:
    # Only fixed diagnostic labels may leave local process output.
    import re
    codes = ("ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_ACCESS_DENIED", "EACCES", "EPERM", "ENOENT")
    system_code = next((code for code in codes if re.search(rb"\b" + code.encode() + rb"\b", data)), None)
    if system_code:
        return system_code
    # The shipped host-lock CLI deliberately emits only these fixed labels.
    # Parse its JSON envelope without exporting arbitrary messages or fields.
    host_codes = {"profile_plugin_unbound", "profile_plugin_version_mismatch",
                  "active_graph_missing", "active_graph_invalid",
                  "host_implementation_bytes_mismatch", "host_lock_command_failed",
                  "desktop_runtime_unqualified", "target_runtime_unsupported"}
    for line in data[-8192:].splitlines():
        try:
            envelope = json.loads(line)
        except (ValueError, UnicodeDecodeError):
            continue
        if (isinstance(envelope, dict) and envelope.get("status") == "unavailable"
                and isinstance(envelope.get("reason_code"), str) and envelope["reason_code"] in host_codes):
            return envelope["reason_code"]
    return None


def redacted_host_stderr(data: bytes) -> str:
    """Retain only allowlisted diagnostic facts, never arbitrary stderr text.

    Paths, credentials, stdout and unknown messages are deliberately omitted.
    A missing audited package and generated entry basename locate loader errors.
    """
    import re
    text = data[-8192:].decode("utf-8", errors="replace")
    parts = [known_error_code(data[-8192:]) or "unrecognized_host_error"]
    audit = Path(__file__).resolve().parents[1] / "manifests" / "rc017-rc2-byte-audit.json"
    try:
        names = {row["name"] for row in json.loads(audit.read_text(encoding="utf-8"))["packages"]}
    except (OSError, ValueError, KeyError, TypeError):
        names = set()
    match = re.search(r"Cannot find package ['\"]([^'\"]+)['\"]", text)
    if match and match.group(1) in names:
        parts.append("missing_package=" + match.group(1))
    match = re.search(r"[/\\]dist[/\\]((?:domain-[A-Za-z0-9_-]{1,32}|index)\.js)(?:[\s'\"]|$)", text)
    shipped_entries = {entry.name for entry in audit.parent.parent.joinpath("dist").glob("*.js") if entry.is_file()}
    if match and match.group(1) in shipped_entries:
        parts.append("importer=dist/" + match.group(1))
    return "; ".join(parts)[:512]


def write_host_diagnostic(path: Path, stage: str, error: BaseException, digest: str,
                          source_commit: str, progress: dict[str, Any] | None = None) -> None:
    """External sidecar survives fixture cleanup without extending the annex."""
    record = {"schema": "dsh-native-diagnostic/v1", "artifact_sha256": digest,
              "source_commit": source_commit, "failure": json.loads(failure_note(stage, error)),
              "stderr_redacted": getattr(error, "stderr_redacted", "unrecognized_host_error")}
    if progress is not None:
        record["probe_progress"] = progress
    if isinstance(error, HostProbeFailure):
        record["probe_failures"] = error.details
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        json.dump(record, stream, indent=2, sort_keys=True)
        stream.write("\n")


def failure_note(stage: str, error: BaseException) -> str:
    """Portable failure detail without captured config, paths or raw logs."""
    return json.dumps({"stage": stage, "error_type": type(error).__name__,
                       "exit_code": getattr(error, "exit_code", None),
                       "diagnostic_code": getattr(error, "diagnostic_code", None),
                       "os_error": getattr(error, "winerror", None) or getattr(error, "errno", None)},
                      sort_keys=True)


def host_temporary_root() -> Path:
    """Create a disposable root using the host's normal directory ACL policy.

    Python 3.12.4+ implements Windows mkdir(0o700), used by mkdtemp(), with
    a protected OWNER RIGHTS DACL. A DSH restricted token cannot traverse
    that root: even its own private temp and workspace become inaccessible.
    On Windows inherit the existing temp parent's ACL, as native directory
    creation does. Do not edit an ACL or change the sandbox's grants/mode.
    POSIX retains mkdtemp's owner-only mode. Bind the newly owned root to its
    physical spelling before deriving cwd, HOME, profiles or evidence targets.
    """
    if platform.system() != "Windows":
        path = Path(tempfile.mkdtemp(prefix="dsh-guard-host-"))
        return physical_temporary_root(path)
    parent = Path(tempfile.gettempdir())
    for _ in range(10):
        path = parent / f"dsh-guard-host-{secrets.token_hex(12)}"
        try:
            path.mkdir()
        except FileExistsError:
            continue
        return physical_temporary_root(path)
    raise RuntimeError("cannot allocate a unique host temporary root")


def physical_temporary_root(path: Path) -> Path:
    """Resolve only a freshly allocated root; never normalize observed evidence."""
    try:
        return path.resolve(strict=True)
    except OSError:
        # Only this allocation is owned. Preserve the original resolution error
        # and never retry allocation because physical identity was unavailable.
        shutil.rmtree(path, ignore_errors=True)
        raise


def anonymous_loopback_proxy_environment(environment: dict[str, str]) -> dict[str, str]:
    """Retain transport from the caller's managed proxy, never proxy credentials.

    Availability is exercised by the real registry/install operation. This does
    not discover a port, read user config, or promise that a proxy is reachable.
    """
    selected: dict[str, str] = {}
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        candidates = []
        for spelling in (key, key.lower()):
            value = environment.get(spelling)
            if not value:
                continue
            try:
                if any(ord(character) <= 32 for character in value):
                    raise ValueError("unsupported proxy")
                parsed = urlsplit(value)
                if (parsed.scheme not in {"http", "https"}
                        or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}
                        or parsed.username is not None or parsed.password is not None
                        or parsed.path not in {"", "/"} or parsed.query or parsed.fragment
                        or parsed.port is None or not 1 <= parsed.port <= 65535):
                    raise ValueError("unsupported proxy")
                hostname = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
                candidates.append(f"{parsed.scheme}://{hostname}:{parsed.port}")
            except (ValueError, TypeError):
                # A stable label only: never echo a credential-bearing value.
                raise RuntimeError("install_proxy_unsupported") from None
        if len(set(candidates)) > 1:
            raise RuntimeError("install_proxy_ambiguous")
        if candidates:
            selected[key] = selected[key.lower()] = candidates[0]
    if selected:
        selected["NO_PROXY"] = selected["no_proxy"] = "localhost,127.0.0.1,::1"
    return selected


def isolated_environment(root: Path) -> dict[str, str]:
    # Deliberate allowlist: inherited API tokens, NODE_OPTIONS and provider
    # overrides never enter this credential-free acceptance driver.
    proxies = anonymous_loopback_proxy_environment(dict(os.environ))
    names = {"PATH", "SystemRoot", "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR", "LANG", "LC_ALL"}
    env = {key: value for key, value in os.environ.items() if key in names}
    env.update(proxies)
    home = root / "home"
    home.mkdir(parents=True, exist_ok=True)
    env.update({"HOME": str(home), "USERPROFILE": str(home),
                "HOMEDRIVE": home.drive, "HOMEPATH": str(home)[len(home.drive):],
                "APPDATA": str(home / "AppData" / "Roaming"), "LOCALAPPDATA": str(home / "AppData" / "Local"),
                "DSH_HOME": str(root / "dsh"), "XDG_CONFIG_HOME": str(root / "config"),
                "XDG_CACHE_HOME": str(root / "cache"), "XDG_DATA_HOME": str(root / "data"),
                "npm_config_cache": str(root / "npm-cache"), "PNPM_HOME": str(root / "pnpm"),
                "DSH_TELEMETRY_DISABLED": "1", "DSH_TOOLS_MODE": "native",
                "CHOKIDAR_USEPOLLING": "1", "TMPDIR": str(root / "tmp"),
                "TEMP": str(root / "tmp"), "TMP": str(root / "tmp")})
    for name in ("npm-user.conf", "npm-global.conf"):
        (root / name).write_text("", encoding="utf-8")
    env["npm_config_userconfig"] = str(root / "npm-user.conf")
    env["npm_config_globalconfig"] = str(root / "npm-global.conf")
    for key in ("DSH_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "npm_config_cache", "PNPM_HOME", "APPDATA", "LOCALAPPDATA", "TMPDIR"):
        Path(env[key]).mkdir(parents=True, exist_ok=True)
    return env


def run_host_command(work: Path, environment: dict[str, str], *args: str) -> str:
    """Decode Node/DSH output strictly, independently of Python's console locale."""
    executed = subprocess.run(list(args), cwd=work, env=environment, capture_output=True,
                              text=False, timeout=120, check=False)
    if executed.returncode:
        raise HostCommandError(args[0], executed.returncode,
                               known_error_code(executed.stdout[-8192:] + b"\n" + executed.stderr[-8192:]), executed.stderr)
    # Decode in the calling thread. text=True's Windows reader thread can lose
    # stdout on a GBK decode error and leave a misleading later None TypeError.
    output = executed.stdout.decode("utf-8", errors="strict")
    executed.stderr.decode("utf-8", errors="strict")
    return output


def write_test_fixture(work: Path) -> None:
    (work / "package.json").write_text(json.dumps({"name": "guard-native-fixture", "private": True,
                                                   "scripts": {"test": "node fixture.cjs"}}), encoding="utf-8")
    (work / "fixture.cjs").write_bytes(b"require('node:assert/strict').equal(2 + 2, 4)\n")


def package_fixture(root: Path, version: str) -> Path:
    """Local inert Cordis package for the real DSH update acceptance case."""
    path = root / f"guard-acceptance-fixture-{version}.tgz"
    files = {"package/package.json": json.dumps({"name": "guard-acceptance-fixture", "version": version,
             "type": "module", "main": "index.js"}),
             "package/index.js": "export const name = 'guard-acceptance-fixture'; export function apply() {}\n"}
    with tarfile.open(path, "w:gz") as archive:
        for name, text in files.items():
            data = text.encode("utf-8")
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            archive.addfile(info, io.BytesIO(data))
    return path


def valid_incident_summary(value: Any, kind: str) -> bool:
    """Consume fixed facts, never private journal text or command arguments."""
    common = {"schema", "case", "input_boundary", "evidence_sha256"}
    if (not isinstance(value, dict) or value.get("schema") != "dsh-native-incident-summary/v1"
            or value.get("case") != kind or value.get("input_boundary") != "current_contract_analogue"
            or not isinstance(value.get("evidence_sha256"), str)
            or re.fullmatch(r"[a-f0-9]{64}", value["evidence_sha256"]) is None):
        return False
    if kind == "archive043":
        facts = {"compound_reason": "native_git_command_unsupported", "commit_reason": "git_commit_observed",
                 "push_reason": "git_push_observed", "ordinary_action_reason": "ordinary_action_migrated_to_host_tools",
                 "missing_effect_reason": "native_effect_missing", "refs_verified": True, "persisted_reopen": True}
        return set(value) == common | set(facts) and all(type(value.get(k)) is type(v) and value[k] == v for k, v in facts.items())
    if kind != "archive044" or set(value) != common | {"scenes"} or not isinstance(value.get("scenes"), list):
        return False
    scenes = value["scenes"]
    names = ["old_unclarified", "old_clarified", "fresh_unclarified", "fresh_clarified"]
    if len(scenes) != len(names):
        return False
    for row, name in zip(scenes, names):
        if (not isinstance(row, dict) or set(row) != {"name", "pending_before", "preserved_pending", "no_new_selection", "persisted_reopen", "reason"}
                or row.get("name") != name or type(row.get("pending_before")) is not int
                or not (row["pending_before"] >= 2 if name.startswith("old_") else row["pending_before"] == 0)
                or any(row.get(key) is not True for key in ("preserved_pending", "no_new_selection", "persisted_reopen"))
                or not isinstance(row.get("reason"), str) or re.fullmatch(r"[a-z0-9_]+", row["reason"]) is None):
            return False
    return True


def validate_probe(value: Any, nonce: str, driver_digest: str, restart: bool = False,
                   protocol: str = "legacy") -> bool:
    if protocol not in ("legacy", "v070"):
        return False
    expected = ({'v070_persisted_restart_resume'} if restart else PROBE_V070_CASES) if protocol == "v070" \
        else ({'persisted_restart_resume'} if restart else PROBE_CASES)
    schema = "dsh-native-host-probe/v2" if protocol == "v070" else "dsh-native-host-probe/v1"
    if protocol == "v070":
        if not isinstance(value, dict) or set(value) != {"schema", "nonce", "pid", "mode", "driver_sha256", "status", "cases", "real_model_request"}:
            return False
        if not isinstance(value.get("mode"), str) or type(value.get("pid")) is not int or not isinstance(value.get("cases"), list):
            return False
        for row in value.get("cases", []):
            if (not isinstance(row, dict) or not {"id", "status", "positive", "negative"}.issubset(row)
                    or not set(row).issubset({"id", "status", "positive", "negative", "operation", "error_code", "last_tool", "precondition", "terminal_assertion", "incident"})):
                return False
            kind = {"v070_archive043_git_chain": "archive043", "v070_archive044_pending_followup": "archive044"}.get(row.get("id"))
            if kind and row.get("status") == "passed" and not valid_incident_summary(row.get("incident"), kind):
                return False
            if not kind and "incident" in row:
                return False
    return (isinstance(value, dict) and value.get("schema") == schema
            and value.get("nonce") == nonce and value.get("driver_sha256") == driver_digest
            and value.get("mode", "initial") == ("restart" if restart else "initial")
            and value.get("status") == "passed" and value.get("real_model_request") is False
            and isinstance(value.get("pid"), int) and value["pid"] > 0
            and isinstance(value.get("cases"), list)
            and len(value["cases"]) == len(expected)
            and all(isinstance(row, dict) for row in value["cases"])
            and {row.get("id") for row in value["cases"]} == expected
            and all(isinstance(row, dict) and row.get("status") == "passed"
                    and (protocol != "v070" or (row.get("positive") is True and row.get("negative") is True))
                    for row in value["cases"]))


# Fixed labels only; no checkpoint text, arguments or user-owned values.
TEST_OBSERVED_DIAGNOSTICS = frozenset({
    "test_observed_status", "test_observed_feedback_source", "test_observed_certificate_status",
    "test_observed_certificate", "test_observed_proof_state", "test_observed_open_items_type",
    "test_observed_binding_templates", "test_observed_open_items_empty", "test_observed_tool_result_identity",
})

def safe_probe_failures(value: dict[str, Any]) -> list[dict[str, str | None]]:
    """Never copy raw model, host, or tool text into the public annex."""
    allowed = {"bash", "pwsh", "read", "write", "edit", "context_guard_checkpoint",
               "context_guard_evidence", "context_guard_action", "context_guard_observe_file",
               "context_guard_observe_git", "context_guard_observe_test_readiness"}
    output = []
    for row in value.get("cases", []):
        if not isinstance(row, dict) or row.get("status") == "passed":
            continue
        tool = row.get("last_tool")
        name = tool.get("name") if isinstance(tool, dict) else None
        code = row.get("error_code")
        identifier = row.get("id")
        safe = {"id": identifier if isinstance(identifier, str) and identifier in PROBE_V070_CASES else None,
                "status": "failed", "error_code": code if isinstance(code, str) and code.isupper() and len(code) <= 60 else None,
                "tool": name if isinstance(name, str) and name in allowed else None}
        output.append(safe)
    return output


class HostProbeFailure(RuntimeError):
    def __init__(self, value: dict[str, Any]):
        super().__init__("real host probe failed or returned an incomplete case set")
        self.details = []
        for row in value.get("cases", []):
            if not isinstance(row, dict) or row.get("status") != "failed":
                continue
            identifier = row.get("id")
            if not isinstance(identifier, str) or identifier not in PROBE_V070_CASES | {"initialize_runtime", "v070_persisted_restart_resume"}:
                continue
            detail = {"id": identifier}
            if identifier == "v070_ordinary_test_and_checkpoint" and isinstance(row.get("operation"), str) and row["operation"] in TEST_OBSERVED_DIAGNOSTICS:
                detail["operation"] = row["operation"]
            if isinstance(row.get("activation_assertion"), str) and row["activation_assertion"] in ACTIVATION_ASSERTIONS:
                detail["activation_assertion"] = row["activation_assertion"]
            if row.get("error_code") == "PROBE_PRECONDITION_FAILED" and isinstance(row.get("precondition"), str) and row.get("precondition") in {
                "guard_tools_registered", "guard_boundary_active", "goal_protection_adopted"
            }:
                detail["precondition"] = row["precondition"]
                detail["expected"] = True
                detail["actual"] = False
            # Only this fixed assertion has a safe scalar/enum projection.
            assertion = row.get("terminal_assertion")
            if isinstance(assertion, dict):
                expected = safe_terminal_facts(assertion.get("expected"))
                actual = safe_terminal_facts(assertion.get("actual"))
                if expected is not None and actual is not None:
                    detail["terminal_assertion"] = {"expected": expected, "actual": actual}
            self.details.append(detail)


def safe_terminal_facts(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    # Unknown values are explicit nulls, never raw output or error text.
    return {
        "kind": value.get("kind") if isinstance(value.get("kind"), str) and value.get("kind") in {"foreground", "background"} else None,
        "exit_code": value.get("exit_code") if type(value.get("exit_code")) is int
                     and -(2**31) <= value["exit_code"] <= 2**32 - 1 else None,
        "timed_out": value.get("timed_out") if type(value.get("timed_out")) is bool else None,
        "aborted": value.get("aborted") if type(value.get("aborted")) is bool else None,
    }


def free_loopback_port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def http_json(origin: str, path: str, method: str = "GET", request_origin: str | None = None) -> tuple[int, dict[str, Any]]:
    headers = {"accept": "application/json"}
    data = None
    if method == "POST":
        headers["content-type"] = "application/json"
        data = b"{}"
    if request_origin:
        headers["origin"] = request_origin
    request = urllib.request.Request(origin + path, data=data, headers=headers, method=method)
    # Loopback is never sent through an inherited proxy; redirects cannot
    # redirect an acceptance request to another host.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=3) as response:
            return response.status, json.loads(response.read(65536))
    except urllib.error.HTTPError as exc:
        return exc.code, {}


# Retain the existing 3960s aggregate budget and account for the 0.15.0
# fixture's two modes, each resumed twice, at 90s per additional resume.
# Individual tool and restart limits stay unchanged.
INITIAL_V070_TIMEOUT = 3960 + 2 * 2 * 90
RESTART_TIMEOUT = 90
RESTART_V070_TIMEOUT = 180


class HostProbeDeadline(RuntimeError):
    diagnostic_code = "PROBE_TOTAL_BUDGET_EXCEEDED"


def safe_probe_progress(path: Path, digest: str, commit: str, nonce: str,
                        driver: str) -> dict[str, Any] | None:
    """Read only bound, fixed-label facts; never relay arbitrary probe payloads."""
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    latest = None
    timed_out = None
    for line in lines:
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if not isinstance(value, dict) or any(value.get(k) != v for k, v in {
            "schema": "dsh-native-progress/v1", "artifact_sha256": digest,
            "source_commit": commit, "nonce": nonce, "driver_sha256": driver}.items()):
            continue
        if (not isinstance(value.get("stage"), str)
                or not re.fullmatch(r"[a-z0-9_]{1,100}", value["stage"])
                or value.get("status") not in {"started", "passed", "failed", "timed_out"}
                or any(type(value.get(k)) is not int or value[k] < 0 for k in ("elapsed_ms", "total_elapsed_ms", "pid"))):
            continue
        latest = {k: value[k] for k in ("stage", "status", "elapsed_ms", "total_elapsed_ms", "pid")}
        if value["status"] == "timed_out":
            timed_out = latest
    return timed_out or latest


def wait_until(callback, timeout: int = 90):
    deadline = time.monotonic() + timeout
    delay = 0.1
    while time.monotonic() < deadline:
        try:
            value = callback()
            if value:
                return value
        except (OSError, ValueError, urllib.error.URLError):
            pass
        time.sleep(delay)
        delay = min(delay * 1.5, 2)
    raise HostProbeDeadline("host acceptance deadline exceeded")


def owns_host_command(command: str, cli: Path, overlay: Path, windows: bool = False) -> bool:
    """Require exact CLI and --patch argv, never a process-name-only match."""
    try:
        argv = shlex.split(command, posix=not windows)
    except ValueError:
        return False
    if windows:
        argv = [arg.strip('"').casefold() for arg in argv]
    expected_cli = str(cli).casefold() if windows else str(cli)
    expected_overlay = str(overlay).casefold() if windows else str(overlay)
    return expected_cli in argv and any(argv[i:i + 2] == ["--patch", expected_overlay] for i in range(len(argv) - 1))


def windows_process_query(script: str) -> str:
    prefix = "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $OutputEncoding = [Console]::OutputEncoding; "
    result = subprocess.run(["powershell", "-NoProfile", "-Command", prefix + script],
                            capture_output=True, text=False, timeout=10, check=False)
    if result.returncode:
        raise HostCommandError("powershell", result.returncode, known_error_code(result.stderr[-8192:]), result.stderr)
    return result.stdout.decode("utf-8", errors="strict")


def discover_owned_hosts(cli: Path, overlays: list[Path]) -> dict[int, Path]:
    """Find this invocation's restarted host even before its probe completes."""
    windows = platform.system() == "Windows"
    if windows:
        output = windows_process_query("Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress")
        value = json.loads(output or "[]")
        rows = value if isinstance(value, list) else [value]
        pairs = [(row.get("ProcessId"), row.get("CommandLine") or "") for row in rows]
    else:
        result = subprocess.run(["ps", "-axo", "pid=,args="], capture_output=True, text=True, timeout=10, check=True, encoding="utf-8")
        pairs = []
        for line in result.stdout.splitlines():
            fields = line.strip().split(None, 1)
            if len(fields) == 2 and fields[0].isdigit():
                pairs.append((int(fields[0]), fields[1]))
    return {pid: overlay for pid, command in pairs if isinstance(pid, int) and pid > 0 and pid != os.getpid()
            for overlay in overlays if owns_host_command(command, cli, overlay, windows)}


def native_probe_patch(probe: Path, config: dict[str, Any]) -> dict[str, Any]:
    # Node ESM treats a Windows drive letter as a URL scheme. File URLs also
    # preserve spaces, non-ASCII names and literal # characters on both hosts.
    return {"insert": [{"id": "native-guard-probe", "name": probe.as_uri(), "config": config}]}


def select_target_cohorts(cohorts: list[dict[str, Any]], runtime_version: str,
                          targets: dict[str, str]) -> dict[str, dict[str, Any]]:
    """Select exact, explicit targets; runtime version alone is ambiguous."""
    if set(targets) != {"web", "headless"}:
        raise RuntimeError("explicit Web and Headless cohort targets are required")
    selected = {}
    for profile, identity in targets.items():
        matches = [row for row in cohorts if row["id"] == identity]
        if len(matches) != 1:
            raise RuntimeError(f"unknown or ambiguous {profile} cohort: {identity}")
        cohort = matches[0]
        host = [row for row in cohort["packages"] if row["name"] == "@deepseek-ai/dsh"]
        if len(host) != 1 or host[0]["version"] != runtime_version:
            raise RuntimeError(f"{profile} cohort runtime version mismatch")
        selected[profile] = cohort
    return selected


def verify_target_graph(actual: list[dict[str, str]], expected: list[dict[str, str]], profile: str) -> None:
    def keys(rows):
        return sorted((row.get("name", ""), row.get("version", ""), row.get("integrity", "")) for row in rows)
    if keys(actual) != keys(expected):
        different = sorted({row.get("name", "") for row in actual + expected
                            if keys([row])[0] not in set(keys(actual)).intersection(keys(expected))})
        raise RuntimeError(f"{profile} target graph mismatch: {', '.join(different)}")


def preflight_host_inputs(root: Path, runtime_root: Path,
                          targets: dict[str, str], protocol: str = "legacy") -> tuple[dict[str, Any], dict[str, Any]]:
    """Read launcher/cohort inputs before any package installation or host start."""
    cli = runtime_root / "node_modules" / "@deepseek-ai" / "dsh" / "lib" / "bin.js"
    if not cli.is_file():
        raise RuntimeError("runtime root has no DSH launcher")
    probe_name = "native_host_probe_v070.mjs" if protocol == "v070" else "native_host_probe.mjs"
    if not (root / "scripts" / probe_name).is_file():
        raise RuntimeError("native host probe is missing")
    if protocol == "v070":
        probe_driver_digest(root, protocol)
    manifest = json.loads((cli.parent.parent / "package.json").read_text(encoding="utf-8"))
    cohorts = json.loads((root / "manifests" / "supported-host.v1.json").read_text(encoding="utf-8"))["cohorts"]
    selected = select_target_cohorts(cohorts, manifest["version"], targets)
    return manifest, selected


def preflight_execution_access() -> None:
    """Check this invocation's child and process-query route, without a host.

    A separate approved shell does not establish this process's permissions.
    This is not evidence of the DSH tool's restricted-child capabilities.
    """
    temporary = host_temporary_root()
    try:
        environment = isolated_environment(temporary)
        child = subprocess.run(["node", "-e", "process.stdout.write('native-preflight')"],
                               cwd=temporary, env=environment,
                               capture_output=True, timeout=10, check=True)
        if child.stdout != b"native-preflight":
            raise RuntimeError("child probe mismatch")
        pid = os.getpid()
        if platform.system() == "Windows":
            observed = windows_process_query(
                f"(Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}').ProcessId")
        else:
            result = subprocess.run(["ps", "-p", str(pid), "-o", "pid="],
                                    capture_output=True, timeout=10, check=True)
            observed = result.stdout.decode("ascii", errors="strict")
        if observed.strip() != str(pid):
            raise RuntimeError("process-query probe mismatch")
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        raise RuntimeError("execution capability failed: " +
                           failure_note("execution_preflight", error)) from None
    finally:
        shutil.rmtree(temporary)


def preflight_link_access() -> None:
    """Probe the Windows junction path in this channel before any install.

    This tests normal channel access only, not the host's restricted child
    token. Do not alter ACLs, trust settings or the user's runtime to pass it.
    """
    if platform.system() != "Windows":
        return
    temporary = host_temporary_root()
    link = temporary / "link"
    try:
        environment = isolated_environment(temporary)
        target = temporary / "target"
        target.mkdir()
        (target / "probe").write_bytes(b"junction-readable")
        code = "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')"
        run_host_command(temporary, environment, "node", "-e", code, str(target), str(link))
        if (link / "probe").read_bytes() != b"junction-readable":
            raise RuntimeError("junction probe content mismatch")
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        raise RuntimeError("channel capability failed: " + failure_note("junction_read", error)) from error
    finally:
        # Remove the link itself, never traverse its target during cleanup.
        if os.path.lexists(link):
            if link.is_symlink():
                link.unlink()
            else:
                link.rmdir()
        shutil.rmtree(temporary)


def unknown_child_state(error: BaseException) -> bool:
    return isinstance(error, (subprocess.TimeoutExpired, KeyboardInterrupt)) or getattr(error, "child_state_unknown", False) is True


def cleanup_owned_processes(processes: list[subprocess.Popen]) -> list[str]:
    """Try each owned process even when another cannot be stopped."""
    remaining = []
    for process in processes:
        try:
            if process.poll() is None:
                if platform.system() != "Windows":
                    os.killpg(process.pid, signal.SIGTERM)
                else:
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                   capture_output=True, timeout=10, check=True)
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    if platform.system() != "Windows":
                        os.killpg(process.pid, signal.SIGKILL)
                    else:
                        process.kill()
                    process.wait(timeout=10)
        except (OSError, subprocess.SubprocessError, RuntimeError):
            remaining.append("owned_process_cleanup_failed")
    return remaining


def remove_owned_host_temporary(root: Path, unsafe: bool = False) -> None:
    """Remove a quiescent owned tree, narrowly recovering readonly Git objects.

    Only Windows unlink access-denied on regular, non-reparse files in validated
    working or bare Git object directories receives a single retry. Other
    failures propagate and retain evidence.
    """
    if unsafe:
        return
    root = root.absolute()
    root_entry = root.lstat()
    if getattr(root_entry, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0):
        raise OSError('owned temporary root is a reparse point')
    # Register verified Git directories before rmtree removes HEAD/config/refs.
    # Never follow a reparse point while finding candidates.
    registered = set()
    pending = [root] if platform.system() == 'Windows' else []
    while pending:
        parent = pending.pop()
        with os.scandir(parent) as children:
            for child in children:
                info = child.stat(follow_symlinks=False)
                if (getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)
                        or not stat.S_ISDIR(info.st_mode)):
                    continue
                path = Path(child.path)
                if path.name not in ('.git', 'remote.git'):
                    pending.append(path)
                    continue
                try:
                    for name, kind in (('HEAD', stat.S_ISREG), ('config', stat.S_ISREG),
                                       ('objects', stat.S_ISDIR), ('refs', stat.S_ISDIR)):
                        structural = (path / name).lstat()
                        if (not kind(structural.st_mode) or getattr(structural, 'st_file_attributes', 0)
                                & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
                            raise ValueError('invalid Git directory structure')
                    head = (path / 'HEAD').read_text(encoding='utf-8').strip()
                    if not re.fullmatch(r'(?:ref: refs/[^\r\n]+|[0-9a-fA-F]{40,64})', head):
                        raise ValueError('invalid Git HEAD')
                    git_config = configparser.RawConfigParser()
                    with (path / 'config').open(encoding='utf-8') as stream:
                        git_config.read_file(stream)
                    if git_config.getboolean('core', 'bare') != (path.name == 'remote.git'):
                        raise ValueError('wrong Git directory type')
                    registered.add(path)
                except (OSError, UnicodeError, configparser.Error, ValueError):
                    pass

    def onerror(function, name, error_info):
        error = error_info[1]
        path = Path(name).absolute()
        try:
            parts = path.relative_to(root).parts
        except ValueError:
            raise error
        if '..' in parts:
            raise error
        matches = [i for i in range(len(parts) - 2)
                   if parts[i] in ('.git', 'remote.git') and parts[i + 1] == 'objects']
        if (platform.system() != 'Windows' or function not in (os.unlink, os.remove)
                or not isinstance(error, PermissionError) or getattr(error, 'winerror', None) != 5
                or len(matches) != 1):
            raise error
        current = root
        for part in parts:
            current = current / part
            entry = current.lstat()
            if getattr(entry, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise error
        if (not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1
                or not getattr(entry, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_READONLY):
            raise error
        if root.joinpath(*parts[:matches[0] + 1]) not in registered:
            raise error
        os.chmod(path, stat.S_IWRITE)
        try:
            function(path)
        except OSError:
            # Restore only the same ordinary file; never chmod a replacement.
            try:
                current_entry = path.lstat()
                if ((current_entry.st_dev, current_entry.st_ino) == (entry.st_dev, entry.st_ino)
                        and stat.S_ISREG(current_entry.st_mode)
                        and current_entry.st_nlink == 1
                        and not getattr(current_entry, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                    os.chmod(path, entry.st_mode)
            except OSError:
                pass
            raise

    shutil.rmtree(root, onerror=onerror)


def native_probe_profile_options(profile: str) -> tuple[list[dict[str, object]], list[str]]:
    """Keep Headless's real startup service while disabling only the task runner.

    An inert task lets the official startup parse in both TTY and non-TTY
    processes. The disabled runner never sends it to a model.
    """
    if profile == "headless":
        return [{"id": "headless-runner", "disabled": True}], ["Context Guard isolated acceptance probe"]
    if profile == "web":
        return [], []
    raise ValueError("unsupported native probe profile")


def host_acceptance(api, root: Path, artifact: Path, digest: str, runtime_root: Path,
                    result: dict[str, Any], targets: dict[str, str] | None = None,
                    target_profiles: dict[str, Path] | None = None,
                    web_market_version: str | None = None, protocol: str = "legacy",
                    diagnostics_output: Path | None = None, t06: bool = False) -> dict[str, Any]:
    if t06 and protocol != "v070":
        raise ValueError("T06 host extension requires the v070 profile")
    if protocol == "v070" and diagnostics_output is None:
        raise ValueError("v070 incident evidence requires an external diagnostics output")
    result["gate_profile"] = ("dsh-host-bound/v4-t06" if t06 else "dsh-host-bound/v4") if protocol == "v070" else "host_bound_core"
    result["host_lock_policy"] = "dsh-core/v1"
    result["market_interface"] = {"status": "not_requested" if web_market_version is None else "unavailable",
                                  "target_version": web_market_version, "api_schema": None, "api_version": None,
                                  "advertised_restart": None, "loaded_instance_verified": False}
    result["capability_skips"] = ["real_model_request"]
    if result["status"] != "passed":
        return result
    temporary = host_temporary_root()
    cli = runtime_root / "node_modules" / "@deepseek-ai" / "dsh" / "lib" / "bin.js"
    probe = root / "scripts" / ("native_host_probe_v070.mjs" if protocol == "v070" else "native_host_probe.mjs")
    driver_digest = ""
    progress_path = None
    nonce = ""
    processes: list[subprocess.Popen] = []
    log_handles = []
    gates = result["gates"]
    owned_ports: list[int] = []
    extra_pids: dict[int, Path] = {}
    overlays: list[Path] = []
    stage = "host_inputs"
    child_state_unknown = False

    def command(*args: str) -> str:
        return run_host_command(work, environment, *args)

    def passed(id: str) -> None:
        gates.append(api.gate(id, digest, passed=True))

    try:
        environment = isolated_environment(temporary)
        work = temporary / "work"
        work.mkdir()
        write_test_fixture(work)
        fixture_old = package_fixture(temporary, "1.0.0")
        fixture_new = package_fixture(temporary, "2.0.0")
        driver_digest = probe_driver_digest(root, protocol)
        if protocol == "v070" and diagnostics_output is not None:
            progress_path = Path(str(diagnostics_output) + ".stages.jsonl")
            progress_path.parent.mkdir(parents=True, exist_ok=True)
            descriptor = os.open(progress_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.close(descriptor)
        runtime_manifest, selected = preflight_host_inputs(root, runtime_root, targets or {}, protocol)
        # Optional daily targets are read-only inputs, never destinations.
        # A caller supplying one must supply both; no silent fixture fallback.
        if target_profiles and set(target_profiles) != {"web", "headless"}:
            raise RuntimeError("both target profile paths are required")
        for profile, profile_path in (target_profiles or {}).items():
            stage = f"{profile}_target_graph"
            graph = json.loads(command("node", str(root / "bin" / "dsh-completion-guard-host-lock.mjs"),
                                       "inspect-graph", "--runtime-root", str(runtime_root),
                                       "--profile-root", str(profile_path)))
            verify_target_graph(graph["packages"], selected[profile]["packages"], profile)
            market_path = profile_path / "node_modules" / "dshmarket" / "package.json"
            installed_market = json.loads(market_path.read_text(encoding="utf-8")) if market_path.is_file() else None
            expected_market = web_market_version if profile == "web" else None
            if (installed_market or {}).get("version") != expected_market:
                raise RuntimeError(f"{profile} target dshmarket version mismatch")
        result["platform"]["toolchain"]["dsh"] = runtime_manifest["version"]
        result["host_driver_sha256"] = driver_digest
        result["host_lock_digests"] = {}
        extracted = temporary / "extracted"
        extracted.mkdir()
        command("tar", "-xf", str(artifact), "-C", str(extracted))
        artifact_tree = api.tree_digest(extracted / "package")
        for profile in ("web", "headless"):
            stage = f"{profile}_install"
            packages = selected[profile]["packages"]
            market_version = web_market_version if profile == "web" else None
            profile_root = temporary / "dsh" / "profiles" / profile
            install = ["node", str(cli), "plugin", "--profile", profile, "add", "--ignore-scripts",
                       "--config.auto-install-peers=false", str(artifact), str(fixture_old)]
            if market_version:
                install.append(f"dshmarket@{market_version}")
            command(*install)
            installed = profile_root / "node_modules" / "dsh-completion-guard"
            stage = f"{profile}_package_parity"
            if api.tree_digest(installed) != artifact_tree:
                raise RuntimeError("installed package differs from exact tgz")
            passed(f"{profile}_package_parity")
            tracked = [profile_root / "package.json", profile_root / "pnpm-lock.yaml", profile_root / "cordis.patch.yml"]
            before = {path.name: api.sha256(path) for path in tracked if path.exists()}
            stage = f"{profile}_second_install"
            command(*install)
            after = {path.name: api.sha256(path) for path in tracked if path.exists()}
            if before != after or api.tree_digest(installed) != artifact_tree:
                raise RuntimeError("second host install was not a strict no-op")
            passed(f"{profile}_strict_second_noop")
            locker = installed / "bin" / "dsh-completion-guard-host-lock.mjs"
            stage = f"{profile}_host_lock"
            lock_args = ["--runtime-root", str(runtime_root), "--profile-root", str(profile_root)]
            readback = json.loads(command("node", str(locker), "inject", *lock_args))
            if (readback.get("status") != "supported"
                    or readback.get("cohort_id") != selected[profile]["id"]
                    or readback.get("package_count") != len(packages)):
                raise RuntimeError("host lock unsupported")
            result["host_lock_digests"][profile] = readback["host_lock_digest"]
            composed = profile_root / "composed.yml"
            composed.write_text(command("node", str(cli), "--profile", profile, "--dump-config"), encoding="utf-8")
            command("node", str(locker), "verify-dump", *lock_args, "--dump-config", str(composed))
            passed(f"{profile}_host_lock_readback")
            if profile == "headless":
                stage = "headless_missing_credential"
                missing = subprocess.run(["node", str(cli), "--profile", "headless", "Report the isolated acceptance status."],
                                         cwd=work, env=environment, capture_output=True, text=True,
                                         encoding="utf-8", errors="strict", timeout=60, check=False)
                if missing.returncode == 0 or "MISSING_CREDENTIAL" not in missing.stdout + missing.stderr:
                    raise RuntimeError("normal Headless missing-credential boundary not observed")
                passed("headless_missing_credential_boundary")
            nonce = secrets.token_hex(12)
            receipt = temporary / f"{profile}-probe"
            overlay = temporary / f"{profile}-probe.patch.yml"
            overlays.append(overlay)
            config = {"runtimeRoot": str(runtime_root), "workRoot": str(work), "nonce": nonce, "output": str(receipt), "profile": profile,
                      "profileRoot": str(profile_root), "hostPackages": packages, "fixtureTgz": str(fixture_new),
                      "sourceCommit": result["repository"]["commit"], "artifactSha256": digest,
                      "incidentOutput": str(diagnostics_output) + f".{profile}.incidents",
                      **({"progressOutput": str(progress_path)} if progress_path else {})}
            # JSON is valid YAML. Isolated Headless loads its real base services
            # with the interactive task driver disabled; no model is requested.
            patches = [{"id": "context-guard", "config": {"hostLockPackages": packages, "hostLockPlatform": "windows" if platform.system() == "Windows" else "posix",
                         "hostLockProfile": profile, "hostLockPolicy": "dsh-core/v1",
                         "hostLockRuntimeRoot": str(runtime_root), "hostLockProfileRoot": str(profile_root)}},
                       native_probe_patch(probe, config), {"id": "goal-round-driver", "disabled": True}]
            profile_patches, profile_args = native_probe_profile_options(profile)
            patches.extend(profile_patches)
            overlay.write_text(json.dumps(patches), encoding="utf-8")
            stage = f"{profile}_probe_composition"
            # DSH overlays replace config objects; validate the effective probe
            # composition too, not only the base profile that was injected above.
            composed.write_text(command("node", str(cli), "--profile", profile, "--patch", str(overlay), "--dump-config"), encoding="utf-8")
            command("node", str(locker), "verify-dump", *lock_args, "--dump-config", str(composed))
            argv = ["node", str(cli), "--profile", profile, "--patch", str(overlay), *profile_args]
            port = None
            if profile == "web":
                port = free_loopback_port()
                owned_ports.append(port)
                argv.extend(["--host", "127.0.0.1", "--port", str(port), "--no-open"])
            log = (temporary / f"{profile}-host.log").open("w", encoding="utf-8")
            log_handles.append(log)
            stage = f"{profile}_host_start_and_probe"
            process = subprocess.Popen(argv, cwd=work, env=environment, stdout=log, stderr=log,
                                       start_new_session=platform.system() != "Windows")
            processes.append(process)

            def probe_result(exclude: set[int] | None = None):
                for path in temporary.glob(f"{profile}-probe.*.json"):
                    value = json.loads(path.read_text(encoding="utf-8"))
                    if exclude and value.get("pid") in exclude:
                        continue
                    if not validate_probe(value, nonce, driver_digest, restart=bool(exclude), protocol=protocol):
                        result["host_probe_failures"] = safe_probe_failures(value) if protocol == "v070" else [
                            {"id": row.get("id"), "status": row.get("status"), "error_code": row.get("error_code")}
                            for row in value.get("cases", []) if isinstance(row, dict) and row.get("status") != "passed"]
                        if (protocol == "v070" and value.get("nonce") == nonce
                                and value.get("driver_sha256") == driver_digest):
                            raise HostProbeFailure(value)
                        raise RuntimeError("real host probe failed or returned an incomplete case set")
                    extra_pids[value["pid"]] = overlay
                    return value
                if not exclude and process.poll() is not None:
                    with (temporary / f"{profile}-host.log").open("rb") as failed_log:
                        failed_log.seek(max(0, failed_log.seek(0, 2) - 8192))
                        diagnostic_tail = failed_log.read(8192)
                        diagnostic_code = known_error_code(diagnostic_tail)
                    raise HostCommandError("node", process.returncode, diagnostic_code, diagnostic_tail)
                return None
            first = wait_until(probe_result, timeout=INITIAL_V070_TIMEOUT if protocol == "v070" else 90)
            for row in first["cases"]:
                passed(f"{profile}_{row['id']}")
            if port is not None:
                stage = "web_owned_restart"
                origin = f"http://127.0.0.1:{port}"
                # An optional protocol observation cannot decide core acceptance.
                # It is not a loaded-provider identity or Guard restart certificate.
                if web_market_version:
                    try:
                        code, capabilities = http_json(origin, "/dsh-market/api/v1/capabilities")
                        if (code == 200 and capabilities.get("schema") == "dsh-market/update-api/v1"
                                and capabilities.get("apiVersion") == 1 and capabilities.get("profile") == "web"
                                and capabilities.get("marketVersion") == web_market_version):
                            result["market_interface"] = {"status": "observed", "target_version": web_market_version,
                                "api_schema": "dsh-market/update-api/v1", "api_version": 1,
                                "advertised_restart": capabilities.get("features", {}).get("restart") is True,
                                "loaded_instance_verified": False}
                    except (OSError, ValueError, urllib.error.URLError):
                        pass
                # Restart only this driver's owned host; no optional plugin API.
                if platform.system() == "Windows":
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                   capture_output=True, timeout=15, check=True)
                else:
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=15)
                def stopped_listener():
                    with socket.socket() as connection:
                        connection.settimeout(0.2)
                        return connection.connect_ex(("127.0.0.1", port)) != 0
                wait_until(stopped_listener, timeout=15)
                process = subprocess.Popen(argv, cwd=work, env=environment, stdout=log, stderr=log,
                                           start_new_session=platform.system() != "Windows")
                processes.append(process)
                second = wait_until(lambda: probe_result({first["pid"]}),
                                    timeout=RESTART_V070_TIMEOUT if protocol == "v070" else RESTART_TIMEOUT)
                if second["pid"] == first["pid"]:
                    raise RuntimeError("restart did not change host process")
                passed("web_owned_restart_and_persisted_resume")
            # Exercise the installed launcher shim, with the same isolated env.
            shim = runtime_root / "node_modules" / ".bin" / ("dsh.cmd" if platform.system() == "Windows" else "dsh")
            stage = f"{profile}_shell_shim"
            if runtime_manifest["version"] not in command(str(shim), "--version"):
                raise RuntimeError("shell shim identity mismatch")
            passed(f"{profile}_shell_shim")
    except (Exception, KeyboardInterrupt) as error:
        child_state_unknown = unknown_child_state(error)
        if diagnostics_output is not None:
            try:
                write_host_diagnostic(diagnostics_output, stage, error, digest, result["repository"]["commit"],
                                      safe_probe_progress(progress_path, digest, result["repository"]["commit"], nonce, driver_digest)
                                      if progress_path else None)
            except (OSError, ValueError, RuntimeError):
                gates.append(api.gate("host_diagnostic_export", digest, passed=False,
                                      note="diagnostic export failed"))
        gates.append(api.gate("host_bound_acceptance", digest, passed=False,
                              note=failure_note(stage, error)))
    finally:
        remaining = ["host_child_state_unknown"] if child_state_unknown else []
        remaining.extend(cleanup_owned_processes(processes))
        try:
            if overlays:
                extra_pids.update(discover_owned_hosts(cli, overlays))
        except (OSError, ValueError, subprocess.SubprocessError, RuntimeError):
            remaining.append("restart_process_discovery_failed")
        # Restarted hosts may have detached from the original parent. Verify
        # this invocation's exact overlay argument before terminating a PID.
        for pid, overlay in extra_pids.items():
            if any(process.pid == pid for process in processes):
                continue
            try:
                if platform.system() == "Windows":
                    command_line = windows_process_query(f"(Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}').CommandLine")
                    if not owns_host_command(command_line.strip(), cli, overlay, platform.system() == "Windows"):
                        remaining.append("restart_process_identity_unavailable")
                        continue
                    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, timeout=10, check=True)
                else:
                    inspect = subprocess.run(["ps", "-p", str(pid), "-o", "args="], capture_output=True, text=True, timeout=10, check=False, encoding="utf-8")
                    if inspect.returncode:
                        continue
                    if not owns_host_command(inspect.stdout.strip(), cli, overlay, platform.system() == "Windows"):
                        remaining.append("restart_process_identity_unavailable")
                        continue
                    os.kill(pid, signal.SIGTERM)
                    wait_until(lambda: subprocess.run(["ps", "-p", str(pid), "-o", "pid="],
                        capture_output=True, timeout=3, check=False).returncode != 0, timeout=10)
            except (OSError, subprocess.SubprocessError, RuntimeError):
                remaining.append("restart_process_cleanup_failed")
        for log in log_handles:
            try:
                log.close()
            except OSError:
                remaining.append("owned_log_close_failed")
        for port in owned_ports:
            def listener_closed():
                with socket.socket() as connection:
                    connection.settimeout(1)
                    return connection.connect_ex(("127.0.0.1", port)) != 0
            try:
                wait_until(listener_closed, timeout=10)
            except RuntimeError:
                remaining.append("owned_listener_still_open")
        # A possibly live owned process can still use the fixture. Preserve it
        # until its owner and state are known instead of deleting underneath it.
        unsafe_to_remove = any(item in remaining for item in (
            "host_child_state_unknown", "owned_process_cleanup_failed", "restart_process_discovery_failed",
            "restart_process_identity_unavailable", "restart_process_cleanup_failed",
            "owned_listener_still_open"))
        if not unsafe_to_remove:
            try:
                remove_owned_host_temporary(temporary)
            except OSError:
                remaining.append("host_temporary_cleanup_failed")
        if temporary.exists():
            remaining.append("host_temporary_root")
        result["cleanup"] = {"status": "failed" if remaining else "passed", "remaining_ids": list(dict.fromkeys(remaining))}
    result["status"] = "passed" if all(row["status"] == "passed" for row in gates) and result["cleanup"]["status"] == "passed" else "failed"
    result["run"]["finished_at"] = api.timestamp()
    return result
