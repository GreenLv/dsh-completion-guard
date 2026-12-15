#!/usr/bin/env python3
"""Run portable exact-tgz acceptance and emit native-acceptance/v2 JSON."""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import urlsplit

HEX40 = re.compile(r"^[0-9a-f]{40}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
IDENTIFIER = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


class NativeRunError(RuntimeError):
    """Raised when an exact portable acceptance input is unsafe."""


class NativeTimeout(NativeRunError):
    """A child timed out; descendants and their writes may still be active."""
    child_state_unknown = True


def run(root: Path, *args: str, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            list(args), cwd=root, env=env, text=True, capture_output=True, check=False,
            encoding="utf-8", timeout=300,
        )
    except subprocess.TimeoutExpired as exc:
        raise NativeTimeout(f"command timed out ({Path(args[0]).name}); descendant state unknown") from exc
    if result.returncode:
        detail = (result.stdout + result.stderr).strip()
        raise NativeRunError(f"command failed ({args[0]}): {detail[-1000:]}")
    return result


def resolve_executable(command: str) -> str:
    """Resolve platform launchers such as Windows ``npm.cmd`` exactly once."""
    resolved = shutil.which(command)
    if resolved is None:
        raise NativeRunError(f"executable not found: {command}")
    return resolved


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def normalize_repository_url(raw: str) -> str:
    value = raw.strip()
    match = re.fullmatch(r"git@github\.com:([^/]+)/([^/]+?)(?:\.git)?", value)
    if match:
        return f"https://github.com/{match.group(1)}/{match.group(2)}.git"
    if value.startswith("https://") and "@" not in value.partition("//")[2].partition("/")[0]:
        return value
    raise NativeRunError("origin must be credential-free GitHub HTTPS or SSH")


def safe_tar_entries(output: str) -> list[str]:
    entries: list[str] = []
    for raw in output.splitlines():
        stripped = raw.strip()
        is_directory = stripped.endswith("/")
        value = stripped.rstrip("/")
        if not value:
            continue
        path = PurePosixPath(value)
        if path.is_absolute() or ".." in path.parts or path.parts[0] != "package":
            raise NativeRunError("artifact contains an unsafe or non-package path")
        if not is_directory:
            entries.append(value)
    if not entries or len(entries) != len(set(entries)):
        raise NativeRunError("artifact inventory is empty or contains duplicate paths")
    return sorted(entries)


def tree_digest(root: Path) -> str:
    records: list[tuple[str, str]] = []
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise NativeRunError("installed package contains a symlink")
        if path.is_file():
            records.append((path.relative_to(root).as_posix(), sha256(path)))
    if not records:
        raise NativeRunError("installed package tree is empty")
    return hashlib.sha256(
        json.dumps(records, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def gate(gate_id: str, artifact_sha256: str, *, passed: bool, note: str | None = None) -> dict[str, Any]:
    return {
        "id": gate_id,
        "required": True,
        "status": "passed" if passed else "failed",
        "subject": {"kind": "artifact", "id": artifact_sha256},
        "exit_code": 0 if passed else 1,
        "note": note,
        "evidence": {
            "mode": "executed",
            "source_result_sha256": None,
            "source_gate_id": None,
            "invalidation_reason": "artifact_changed",
        },
    }


def verify_exact_source(root: Path, source_commit: str) -> None:
    if not HEX40.fullmatch(source_commit):
        raise NativeRunError("source commit must be a full lowercase SHA-1")
    head = run(root, "git", "rev-parse", "HEAD").stdout.strip()
    if head != source_commit:
        raise NativeRunError("source commit is not the exact checked-out HEAD")
    status = run(
        root, "git", "status", "--porcelain=v1", "--untracked-files=all"
    ).stdout.strip()
    if status:
        raise NativeRunError(
            "repository state must be clean, including staged, unstaged, and untracked files"
        )


def transfer_receipt(result: dict[str, Any], transport_url: str) -> dict[str, Any]:
    artifact = result["artifact"]
    repository = result["repository"]
    acknowledged = timestamp()
    return {
        "schema": "artifact-transfer-receipt/v1",
        "status": "passed",
        "repository": repository,
        "artifact": {
            "filename": artifact["filename"],
            "sha256": artifact["sha256"],
            "size_bytes": artifact["size_bytes"],
            "source_commit": artifact["git_head"],
        },
        "transport": {
            "kind": "ci_artifact",
            "url": transport_url,
            "uploaded_sha256": artifact["sha256"],
            "downloaded_sha256": artifact["sha256"],
        },
        "receiver": {
            "platform": result["platform"]["os"],
            "acknowledged_at": acknowledged,
            "artifact_sha256": artifact["sha256"],
            "source_commit": repository["commit"],
        },
        "run": {"started_at": result["run"]["started_at"], "finished_at": acknowledged},
        "unperformed_actions": ["native_execution", "tag", "package_publish", "release"],
    }


def portable_acceptance(
    root: Path, artifact: Path, expected_sha256: str, source_commit: str, run_url: str | None
) -> dict[str, Any]:
    started = timestamp()
    gates: list[dict[str, Any]] = []
    artifact_digest = sha256(artifact)
    # Collect non-mutating metadata before allocating a fixture. A later
    # command failure must not prevent the failed terminal result from being
    # returned after owned-resource cleanup.
    version_output = run(root, "node", "--version").stdout.strip()
    repository_url = normalize_repository_url(run(root, "git", "remote", "get-url", "origin").stdout)
    temporary = Path(tempfile.mkdtemp(prefix="dsh-completion-guard-native-"))
    cleanup_status = "passed"
    remaining: list[str] = []
    child_state_unknown = False
    file_count = 0
    try:
        if artifact_digest != expected_sha256:
            raise NativeRunError("artifact SHA-256 does not match the expected digest")
        verify_exact_source(root, source_commit)
        listing = run(root, "tar", "-tf", str(artifact)).stdout
        entries = safe_tar_entries(listing)
        file_count = len(entries)
        gates.append(gate("package_inventory", artifact_digest, passed=True))

        extract_root = temporary / "extract"
        extract_root.mkdir()
        run(root, "tar", "-xf", str(artifact), "-C", str(extract_root))
        manifest = json.loads((extract_root / "package" / "package.json").read_text(encoding="utf-8"))
        if manifest.get("name") != "dsh-completion-guard" or manifest.get("gitHead") != source_commit:
            raise NativeRunError("package manifest name or gitHead does not match the candidate")
        gates.append(gate("manifest_identity", artifact_digest, passed=True))

        app = temporary / "app"
        app.mkdir()
        environment = os.environ.copy()
        environment["npm_config_cache"] = str(temporary / "npm-cache")
        npm = resolve_executable("npm")
        (app / "package.json").write_text('{"name":"native-check","private":true}\n', encoding="utf-8")
        npm_args = (
            npm, "install", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", str(artifact)
        )
        run(app, *npm_args, env=environment)
        installed = app / "node_modules" / "dsh-completion-guard"
        first_digest = tree_digest(installed)
        if first_digest != tree_digest(extract_root / "package"):
            raise NativeRunError("installed package tree differs from the exact artifact")
        gates.append(gate("package_parity", artifact_digest, passed=True))
        gates.append(gate("isolated_install", artifact_digest, passed=True))
        run(app, *npm_args, env=environment)
        if tree_digest(installed) != first_digest:
            raise NativeRunError("second install changed installed package bytes")
        gates.append(gate("strict_second_noop", artifact_digest, passed=True))
        for script in sorted(installed.rglob("*")):
            if script.is_file() and script.suffix in {".js", ".mjs", ".cjs"}:
                run(app, "node", "--check", str(script))
        gates.append(gate("installed_syntax", artifact_digest, passed=True))
    except (Exception, KeyboardInterrupt) as exc:
        child_state_unknown = isinstance(exc, (NativeTimeout, KeyboardInterrupt))
        print(f"[FAIL] portable_acceptance: {type(exc).__name__}", file=sys.stderr)
        gates.append(gate(
            "portable_acceptance", artifact_digest, passed=False,
            note="portable gate failed; inspect the platform-local log",
        ))
    finally:
        if child_state_unknown:
            cleanup_status = "failed"
            remaining.append("portable_child_state_unknown")
        else:
            shutil.rmtree(temporary, ignore_errors=True)
        if temporary.exists():
            cleanup_status = "failed"
            remaining.append("portable_temporary_root")

    passed = all(item["status"] == "passed" for item in gates) and cleanup_status == "passed"
    return {
        "schema": "native-acceptance/v2",
        "status": "passed" if passed else "failed",
        "product": "dsh_completion_guard",
        "gate_profile": "portable_artifact",
        "repository": {"url": repository_url, "commit": source_commit},
        "runtime_tree_sha256": None,
        "artifact": {
            "filename": artifact.name,
            "sha256": artifact_digest,
            "size_bytes": artifact.stat().st_size,
            "file_count": max(file_count, 1),
            "git_head": source_commit,
        },
        "platform": {
            "os": {"Darwin": "macos", "Windows": "windows"}.get(platform.system(), "linux"),
            "shell": "python-subprocess",
            "toolchain": {"python": platform.python_version(), "node": version_output},
        },
        "gates": gates,
        "cleanup": {"status": cleanup_status, "remaining_ids": remaining},
        "run": {"started_at": started, "finished_at": timestamp(), "run_url": run_url},
        "unperformed_actions": ["commit", "push", "tag", "package_publish", "release", "public_promotion"],
    }


def check_output_path(output: Path, repo_root: Path) -> None:
    if output.exists() or output.is_symlink():
        raise NativeRunError("output already exists; keep it and choose a new result path")
    if output.resolve().is_relative_to(repo_root.resolve()):
        raise NativeRunError("output must be outside the source repository")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryFile(dir=output.parent) as probe:
        probe.write(b"result-path-check")
        probe.flush()


def write_result(output: Path, result: dict[str, Any]) -> None:
    payload = json.dumps(result, indent=2, sort_keys=True) + "\n"
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
        stream.write(payload)


def preflight_inputs(args: argparse.Namespace) -> Any:
    """Validate local inputs; never install a package or start a host/model."""
    root = args.repo_root.resolve()
    verify_exact_source(root, args.source_commit)
    normalize_repository_url(run(root, "git", "remote", "get-url", "origin").stdout)
    if sha256(args.artifact) != args.artifact_sha256:
        raise NativeRunError("artifact SHA-256 does not match the expected digest")
    with tarfile.open(args.artifact, "r:gz") as archive:
        safe_tar_entries("\n".join(member.name for member in archive.getmembers()))
        member = archive.getmember("package/package.json")
        if not member.isfile() or member.size > 1024 * 1024:
            raise NativeRunError("artifact package manifest must be a bounded regular file")
        with archive.extractfile(member) as stream:
            manifest = json.load(stream)
        if manifest.get("name") != "dsh-completion-guard" or manifest.get("gitHead") != args.source_commit:
            raise NativeRunError("package manifest name or gitHead does not match the candidate")
    for command in ("node", "npm", "tar"):
        resolve_executable(command)
    if args.gate_profile == "portable_artifact":
        return None
    if args.gate_profile == "desktop_bound":
        helper = Path(__file__).with_name("native_desktop_acceptance.py")
        spec = importlib.util.spec_from_file_location("native_desktop_acceptance", helper)
        assert spec and spec.loader
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.preflight_desktop_inputs(root, args.runtime_root.resolve(), args.desktop_cohort)
        return module
    helper = Path(__file__).with_name("native_host_acceptance.py")
    spec = importlib.util.spec_from_file_location("native_host_acceptance", helper)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.preflight_host_inputs(root, args.runtime_root.resolve(),
                                 {"web": args.web_cohort, "headless": args.headless_cohort},
                                 "v070" if args.gate_profile == "host_bound_v070" else "legacy")
    for profile in (args.target_web_profile, args.target_headless_profile):
        if profile is not None and not profile.is_dir():
            raise NativeRunError("target profile directory is missing")
    module.preflight_execution_access()
    module.preflight_link_access()
    return module


def recover_transfer(args: argparse.Namespace) -> None:
    """Recreate only a missing transfer receipt from a bound saved result.

    This readback never installs or starts anything. A result for another
    artifact, checkout, or repository cannot authorize a transfer claim.
    """
    if args.preflight or not args.transfer_receipt or not args.transport_url:
        raise NativeRunError("transfer recovery requires a saved result, new receipt path, and transport URL")
    url = urlsplit(args.transport_url)
    if url.scheme != "https" or not url.hostname or url.username or url.password:
        raise NativeRunError("a transfer receipt requires a credential-free HTTPS transport URL")
    root = args.repo_root.resolve()
    result_path = args.output
    if (result_path.is_symlink() or not result_path.is_file() or result_path.stat().st_size > 4 * 1024 * 1024
            or result_path.resolve().is_relative_to(root)):
        raise NativeRunError("saved result must be a bounded regular file outside the source repository")
    if result_path.resolve() == args.transfer_receipt.resolve():
        raise NativeRunError("acceptance and transfer receipt need different output paths")
    intent_path = result_path.with_name(result_path.name + ".transfer-intent.json")
    if (intent_path.is_symlink() or not intent_path.is_file() or intent_path.stat().st_size > 16 * 1024
            or intent_path.resolve().is_relative_to(root)):
        raise NativeRunError("the original bound transfer intent is unavailable")
    intent = json.loads(intent_path.read_text(encoding="utf-8"))
    expected_intent = {"schema": "dsh-native-transfer-intent/v1", "artifact_sha256": args.artifact_sha256,
                       "source_commit": args.source_commit, "filename": args.artifact.name,
                       "transport_url": args.transport_url,
                       "platform": {"Darwin": "macos", "Windows": "windows"}.get(platform.system(), "linux")}
    if intent != expected_intent:
        raise NativeRunError("the original transfer intent does not match this recovery")
    check_output_path(args.transfer_receipt, root)
    verify_exact_source(root, args.source_commit)
    origin = normalize_repository_url(run(root, "git", "remote", "get-url", "origin").stdout)
    result = json.loads(result_path.read_text(encoding="utf-8"))
    artifact = result.get("artifact", {}) if isinstance(result, dict) else {}
    repository = result.get("repository", {}) if isinstance(result, dict) else {}
    platform_record = result.get("platform", {}) if isinstance(result, dict) else {}
    run_record = result.get("run", {}) if isinstance(result, dict) else {}
    if (not isinstance(artifact, dict) or not isinstance(repository, dict)
            or not isinstance(platform_record, dict) or not isinstance(run_record, dict)
            or result.get("schema") != "native-acceptance/v2" or result.get("product") != "dsh_completion_guard"
            or result.get("status") not in {"passed", "failed"}
            or set(repository) != {"url", "commit"} or repository.get("commit") != args.source_commit or repository.get("url") != origin
            or artifact.get("git_head") != args.source_commit or artifact.get("sha256") != args.artifact_sha256
            or artifact.get("filename") != args.artifact.name or artifact.get("size_bytes") != args.artifact.stat().st_size
            or sha256(args.artifact) != args.artifact_sha256
            or platform_record.get("os") != {"Darwin": "macos", "Windows": "windows"}.get(platform.system(), "linux")
            or not isinstance(run_record.get("started_at"), str)):
        raise NativeRunError("saved result does not match the exact source and artifact")
    try:
        started = datetime.fromisoformat(run_record["started_at"].replace("Z", "+00:00"))
        if started.tzinfo is None or started > datetime.now(timezone.utc):
            raise ValueError("missing timezone or future start")
    except (TypeError, ValueError):
        raise NativeRunError("saved result has an invalid start time") from None
    with tarfile.open(args.artifact, "r:gz") as archive:
        members = archive.getmembers()
        safe_tar_entries("\n".join(member.name for member in members))
        manifest = archive.getmember("package/package.json")
        if not manifest.isfile() or manifest.size > 1024 * 1024:
            raise NativeRunError("artifact package manifest must be a bounded regular file")
        with archive.extractfile(manifest) as stream:
            metadata = json.load(stream)
        if (metadata.get("name") != "dsh-completion-guard" or metadata.get("gitHead") != args.source_commit
                or artifact.get("file_count") != len([member for member in members if member.isfile()])):
            raise NativeRunError("artifact inventory or embedded identity differs from saved result")
    write_result(args.transfer_receipt, transfer_receipt(result, args.transport_url))


def startup_main(argv: Sequence[str]) -> int:
    """Keep source-only arguments and receipts out of the artifact protocol."""
    parser = argparse.ArgumentParser(description="Rehearse one isolated host before packing.", allow_abbrev=False)
    parser.add_argument("--startup", required=True, action="append", choices=("headless", "desktop"))
    parser.add_argument("--runtime-root", required=True, type=Path)
    parser.add_argument("--repo-root", type=Path, default=Path.cwd())
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--preflight", action="store_true", help="only check inputs and execution access")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--headless-cohort", metavar="CORE_ID")
    group.add_argument("--desktop-cohort", metavar="DSH_VERSION")
    args = parser.parse_args(argv)
    if len(args.startup) != 1:
        parser.error("select one startup mode")
    mode = args.startup[0]
    cohort = args.headless_cohort if mode == "headless" else args.desktop_cohort
    if not cohort or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,127}", cohort):
        parser.error(f"--startup {mode} requires a valid --{mode}-cohort")
    root = args.repo_root.resolve()
    if root != Path(__file__).resolve().parents[1]:
        parser.error("run the startup driver from the source checkout being tested")
    output = args.output.absolute()
    try:
        check_output_path(output, root)
        verify_exact_source(root, args.source_commit)
        resolve_executable("node")
        spec = importlib.util.spec_from_file_location("native_startup", root / "scripts/native_startup.py")
        assert spec and spec.loader
        startup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(startup)
        result = startup.rehearse(root, args.runtime_root.resolve(), mode, cohort,
                                  args.source_commit, args.preflight)
        if args.preflight:
            if result["status"] != "passed":
                parser.error(json.dumps(result["failure"]))
            print("native_preflight=passed; input_checks_only; startup_not_run; acceptance_not_run")
            return 0
        write_result(output, result)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        parser.error(str(exc))
    print(f"native_startup={result['status']}; acceptance_not_run")
    return 0 if result["status"] == "passed" else 1


def main(argv: Sequence[str] | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if any(arg.partition("=")[0] == "--startup" for arg in argv):
        return startup_main(argv)
    parser = argparse.ArgumentParser(description=__doc__, epilog=(
        "For a source-only rehearsal, see --startup headless --help or --startup desktop --help."))
    parser.add_argument("--artifact", type=Path, required=True)
    parser.add_argument("--artifact-sha256", required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--preflight", action="store_true",
                        help="check local inputs and output paths without installing or starting hosts")
    parser.add_argument("--repo-root", type=Path, default=Path.cwd())
    parser.add_argument("--t06", action="store_true", help="include owned held-handle cleanup fixture")
    parser.add_argument("--run-url")
    parser.add_argument("--gate-profile", choices=("portable_artifact", "host_bound", "host_bound_v070", "desktop_bound"), default="portable_artifact")
    parser.add_argument("--runtime-root", type=Path)
    parser.add_argument("--web-cohort")
    parser.add_argument("--web-market-version", help="exact target version, or none")
    parser.add_argument("--headless-cohort")
    parser.add_argument("--desktop-cohort", help="exact Desktop DSH version, required for desktop_bound")
    parser.add_argument("--target-web-profile", type=Path)
    parser.add_argument("--target-headless-profile", type=Path)
    parser.add_argument("--transfer-receipt", type=Path)
    parser.add_argument("--transport-url")
    parser.add_argument("--recover-transfer", action="store_true",
                        help="write a missing transfer receipt from the existing --output; never rerun acceptance")
    args = parser.parse_args(argv)
    # Child hosts run inside disposable work directories. Bind result paths to
    # the invoking cwd before deriving sidecars or crossing that cwd boundary.
    # absolute() preserves a final symlink for check_output_path to reject.
    args.output = args.output.absolute()
    if args.transfer_receipt is not None:
        args.transfer_receipt = args.transfer_receipt.absolute()
    if not HEX64.fullmatch(args.artifact_sha256) or not HEX40.fullmatch(args.source_commit):
        parser.error("artifact SHA-256 and source commit must be full lowercase digests")
    if args.recover_transfer:
        try:
            recover_transfer(args)
        except (OSError, ValueError, KeyError, AttributeError, tarfile.TarError, RuntimeError) as exc:
            parser.error(str(exc))
        print("native_transfer_recovered=passed; acceptance_not_run")
        return 0
    if args.gate_profile != "portable_artifact" and args.runtime_root is None:
        parser.error("host_bound requires --runtime-root pointing to the audited DSH installation")
    if args.gate_profile in ("host_bound", "host_bound_v070") and not (args.web_cohort and args.headless_cohort):
        parser.error("host_bound requires explicit --web-cohort and --headless-cohort")
    if args.gate_profile in ("host_bound", "host_bound_v070") and (not args.web_market_version or
            (args.web_market_version != "none" and not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?", args.web_market_version))):
        parser.error("host_bound requires --web-market-version VERSION (or none)")
    if args.gate_profile == "desktop_bound" and not args.desktop_cohort:
        parser.error("desktop_bound requires --desktop-cohort with the exact DSH version")
    if args.gate_profile == "desktop_bound" and (args.target_web_profile or args.target_headless_profile):
        parser.error("desktop_bound does not accept Web/Headless target paths")
    if bool(args.target_web_profile) != bool(args.target_headless_profile):
        parser.error("supply both target profile paths, or neither for standalone isolated acceptance")
    try:
        if args.transfer_receipt:
            url = urlsplit(args.transport_url or "")
            if url.scheme != "https" or not url.hostname or url.username or url.password:
                raise NativeRunError("a transfer receipt requires a credential-free HTTPS transport URL")
            if args.output.resolve() == args.transfer_receipt.resolve():
                raise NativeRunError("acceptance and transfer receipt need different output paths")
            check_output_path(args.transfer_receipt, args.repo_root)
        transfer_intent = args.output.with_name(args.output.name + ".transfer-intent.json")
        if args.transfer_receipt:
            if transfer_intent.resolve() == args.transfer_receipt.resolve():
                raise NativeRunError("transfer intent and receipt need different output paths")
            check_output_path(transfer_intent, args.repo_root)
        diagnostics_output = args.output.with_name(args.output.name + ".diagnostics.json")
        if args.transfer_receipt and diagnostics_output.resolve() == args.transfer_receipt.resolve():
            raise NativeRunError("diagnostics and transfer receipt need different output paths")
        progress_output = Path(str(diagnostics_output) + ".stages.jsonl")
        if args.transfer_receipt and progress_output.resolve() == args.transfer_receipt.resolve():
            raise NativeRunError("progress and transfer receipt need different output paths")
        check_output_path(progress_output, args.repo_root)
        check_output_path(diagnostics_output, args.repo_root)
        check_output_path(args.output, args.repo_root)
        module = preflight_inputs(args)
    except (OSError, ValueError, KeyError, AttributeError, tarfile.TarError, RuntimeError) as exc:
        parser.error(str(exc))
    if args.preflight:
        print("native_preflight=passed; input_checks_only; acceptance_not_run")
        return 0
    if args.transfer_receipt:
        intent = {"schema": "dsh-native-transfer-intent/v1", "artifact_sha256": args.artifact_sha256,
                  "source_commit": args.source_commit, "filename": args.artifact.name,
                  "transport_url": args.transport_url,
                  "platform": {"Darwin": "macos", "Windows": "windows"}.get(platform.system(), "linux")}
        try:
            write_result(transfer_intent, intent)
        except OSError as exc:
            parser.error(f"cannot write transfer intent: {type(exc).__name__}")
    result = portable_acceptance(
        args.repo_root.resolve(), args.artifact.resolve(), args.artifact_sha256,
        args.source_commit, args.run_url,
    )
    if args.gate_profile == "desktop_bound":
        from types import SimpleNamespace
        api = SimpleNamespace(gate=gate, sha256=sha256, tree_digest=tree_digest, timestamp=timestamp)
        result = module.desktop_acceptance(api, args.repo_root.resolve(), args.artifact.resolve(),
                                           args.artifact_sha256, args.runtime_root.resolve(), result,
                                           args.desktop_cohort, diagnostics_output,
                                           **({"t06": True} if args.t06 else {}))
    elif args.gate_profile != "portable_artifact":
        # Pass this module's checked artifact helpers without relying on the
        # caller's sys.path or loading an arbitrary external runner.
        from types import SimpleNamespace
        api = SimpleNamespace(gate=gate, sha256=sha256, tree_digest=tree_digest, timestamp=timestamp)
        result = module.host_acceptance(api, args.repo_root.resolve(), args.artifact.resolve(),
                                        args.artifact_sha256, args.runtime_root.resolve(), result,
                                        {"web": args.web_cohort, "headless": args.headless_cohort},
                                        {"web": args.target_web_profile.resolve(),
                                         "headless": args.target_headless_profile.resolve()}
                                        if args.target_web_profile else None,
                                        None if args.web_market_version == "none" else args.web_market_version,
                                        "v070" if args.gate_profile == "host_bound_v070" else "legacy",
                                        diagnostics_output=diagnostics_output,
                                        **({"t06": True} if args.t06 and args.gate_profile == "host_bound_v070" else {}))
    if args.t06 and result["status"] == "passed":
        probe_path = Path(__file__).with_name("native_cleanup_probe.py")
        spec = importlib.util.spec_from_file_location("dsh_native_cleanup_probe", probe_path)
        probe = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(probe)
        try:
            observation = probe.run_probe()
            result["gates"].append(gate("t06_owned_handle_cleanup", args.artifact_sha256,
                                        passed=True, note=json.dumps(observation, sort_keys=True)))
        except (OSError, RuntimeError) as exc:
            result["gates"].append(gate("t06_owned_handle_cleanup", args.artifact_sha256,
                                        passed=False, note=type(exc).__name__ + ": " + str(exc)))
            result["status"] = "failed"
    write_result(args.output, result)
    if args.transfer_receipt:
        if not args.transport_url or result["artifact"]["sha256"] != args.artifact_sha256:
            parser.error("a transfer receipt requires an HTTPS transport URL and matching bytes")
        write_result(args.transfer_receipt, transfer_receipt(result, args.transport_url))
    print(f"native_acceptance={result['status']}")
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
