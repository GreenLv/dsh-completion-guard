"""Focused tests for the portable native acceptance entrypoint."""

from __future__ import annotations

import importlib.util
import contextlib
import io
import json
import os
import shutil
import stat
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path, PurePosixPath, PureWindowsPath
from unittest import mock
from tests.native_fixture_links import directory_link, file_symlink_or_skip

SCRIPT = Path(__file__).parents[1] / "scripts" / "native_acceptance.py"
SPEC = importlib.util.spec_from_file_location("native_acceptance", SCRIPT)
assert SPEC and SPEC.loader
NATIVE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(NATIVE)


class NativeAcceptanceEntrypointTests(unittest.TestCase):
    def test_portable_success_exercises_two_installs_and_cleans_owned_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root, _, args = self.fixture(directory)
            artifact = Path(args[args.index("--artifact") + 1])
            installs = []
            def command(cwd, *parts, **_kwargs):
                if parts[:2] == ("tar", "-tf"):
                    out = "package/package.json\n"
                elif parts[:2] == ("tar", "-xf"):
                    target = Path(parts[parts.index("-C") + 1]) / "package"
                    target.mkdir()
                    with tarfile.open(artifact) as archive:
                        (target / "package.json").write_bytes(archive.extractfile("package/package.json").read())
                    out = ""
                elif parts[0] == "npm":
                    installs.append(parts)
                    installed = Path(cwd) / "node_modules/dsh-completion-guard"
                    if not installed.exists():
                        shutil.copytree(Path(cwd).parent / "extract/package", installed)
                    out = ""
                elif parts[:2] == ("node", "--version"):
                    out = "v22.0.0"
                elif parts[:3] == ("git", "remote", "get-url"):
                    out = "https://github.com/example/repo.git"
                else:
                    out = ""
                return subprocess.CompletedProcess(parts, 0, out, "")
            with mock.patch.object(NATIVE, "verify_exact_source"), \
                    mock.patch.object(NATIVE, "resolve_executable", return_value="npm"), \
                    mock.patch.object(NATIVE, "run", side_effect=command):
                result = NATIVE.portable_acceptance(root, artifact, NATIVE.sha256(artifact), "a" * 40, None)
            self.assertEqual(result["status"], "passed")
            self.assertEqual(result["cleanup"], {"status": "passed", "remaining_ids": []})
            self.assertEqual(len(installs), 2)
            self.assertEqual(len(result["gates"]), 6)

    def test_command_timeout_is_bounded_and_classified(self):
        with mock.patch.object(NATIVE.subprocess, "run", side_effect=subprocess.TimeoutExpired("npm", 300)) as call:
            with self.assertRaises(NATIVE.NativeTimeout):
                NATIVE.run(Path("."), "npm", "install")
        self.assertEqual(call.call_args.kwargs["timeout"], 300)

    def test_timeout_or_interrupt_retains_fixture_and_never_passes(self):
        for error in (NATIVE.NativeTimeout("timeout"), KeyboardInterrupt()):
            with self.subTest(error=type(error).__name__), tempfile.TemporaryDirectory() as directory:
                root, _, args = self.fixture(directory)
                artifact = Path(args[args.index("--artifact") + 1])
                temporary = Path(directory) / "owned"
                temporary.mkdir()
                def command(_root, *command_args, **_kwargs):
                    if command_args[0] == "tar":
                        raise error
                    output = "v22.0.0" if command_args[0] == "node" else "https://github.com/example/repo.git"
                    return subprocess.CompletedProcess(command_args, 0, output, "")
                with mock.patch.object(NATIVE.tempfile, "mkdtemp", return_value=str(temporary)), \
                        mock.patch.object(NATIVE, "verify_exact_source"), mock.patch.object(NATIVE, "run", side_effect=command), \
                        contextlib.redirect_stderr(io.StringIO()):
                    result = NATIVE.portable_acceptance(root, artifact, NATIVE.sha256(artifact), "a" * 40, None)
                self.assertEqual(result["status"], "failed")
                self.assertEqual(result["cleanup"]["status"], "failed")
                self.assertIn("portable_child_state_unknown", result["cleanup"]["remaining_ids"])
                self.assertTrue(temporary.is_dir())

    def test_relative_result_sidecar_survives_child_workdir_change(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):
            root, output, args = self.fixture(directory)
            # A relative path belongs to its invocation directory. Keep that
            # directory on the fixture drive even when checkout and TEMP differ.
            args[args.index("--output") + 1] = os.path.relpath(output, start=Path.cwd())
            args += ["--gate-profile", "host_bound_v070", "--runtime-root", str(root),
                     "--web-cohort", "web", "--headless-cohort", "headless", "--web-market-version", "none"]
            def host(*positional, diagnostics_output):
                self.assertTrue(diagnostics_output.is_absolute())
                progress = Path(str(diagnostics_output) + ".stages.jsonl")
                # Exercise the real cwd boundary that caused Windows ENOENT.
                import sys
                subprocess.run([sys.executable, "-c", "from pathlib import Path; import sys; Path(sys.argv[1]).write_text('probe started')",
                                str(progress)], cwd=root, check=True)
                return {"status": "passed"}
            with mock.patch.object(NATIVE, "preflight_inputs", return_value=SimpleNamespace(host_acceptance=host)), \
                    mock.patch.object(NATIVE, "portable_acceptance", return_value={}), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(NATIVE.main(args), 0)
            self.assertEqual(Path(str(output) + ".diagnostics.json.stages.jsonl").read_text(), "probe started")
            self.assertEqual(json.loads(output.read_text())["status"], "passed")

    def test_failed_host_capability_prevents_portable_install(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            with mock.patch.object(NATIVE, "preflight_inputs", side_effect=RuntimeError("junction unavailable")), \
                    mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(args)
            execute.assert_not_called()
            self.assertFalse(output.exists())

    def test_failed_portable_stage_does_not_start_t06(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            with mock.patch.object(NATIVE, "preflight_inputs"), \
                    mock.patch.object(NATIVE, "portable_acceptance", return_value={"status": "failed"}), \
                    mock.patch.object(NATIVE.importlib.util, "spec_from_file_location") as t06, \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(NATIVE.main(args + ["--t06"]), 1)
            t06.assert_not_called()
            self.assertEqual(json.loads(output.read_text())["status"], "failed")

    def fixture(self, directory, *, manifest_head="a" * 40):
        root = Path(directory) / "repo"
        root.mkdir()
        artifact = Path(directory) / "candidate.tgz"
        data = json.dumps({"name": "dsh-completion-guard", "gitHead": manifest_head}).encode()
        with tarfile.open(artifact, "w:gz") as archive:
            member = tarfile.TarInfo("package/package.json")
            member.size = len(data)
            archive.addfile(member, io.BytesIO(data))
        output = Path(directory) / "results" / "native.json"
        return root, output, ["--repo-root", str(root), "--artifact", str(artifact),
                              "--artifact-sha256", NATIVE.sha256(artifact),
                              "--source-commit", "a" * 40, "--output", str(output)]

    def test_host_permission_preflight_is_wired_before_install(self):
        from types import SimpleNamespace
        module = SimpleNamespace(preflight_host_inputs=mock.Mock(),
                                 preflight_execution_access=mock.Mock(side_effect=RuntimeError("capability denied")),
                                 preflight_link_access=mock.Mock())
        spec = SimpleNamespace(loader=SimpleNamespace(exec_module=mock.Mock()))
        with tempfile.TemporaryDirectory() as directory:
            root, output, args = self.fixture(directory)
            args += ["--gate-profile", "host_bound_v070", "--runtime-root", str(root),
                     "--web-cohort", "web", "--headless-cohort", "headless", "--web-market-version", "none"]
            with mock.patch.object(NATIVE, "verify_exact_source"), \
                    mock.patch.object(NATIVE, "run", return_value=subprocess.CompletedProcess([], 0, "https://example.invalid/repo.git", "")), \
                    mock.patch.object(NATIVE, "resolve_executable", side_effect=lambda name: name), \
                    mock.patch.object(NATIVE.importlib.util, "spec_from_file_location", return_value=spec), \
                    mock.patch.object(NATIVE.importlib.util, "module_from_spec", return_value=module), \
                    mock.patch.object(NATIVE, "portable_acceptance") as install, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
                NATIVE.main(args)
            self.assertEqual(caught.exception.code, 2)
            module.preflight_execution_access.assert_called_once()
            module.preflight_link_access.assert_not_called()
            install.assert_not_called()
            self.assertFalse(output.exists())

    def test_existing_result_is_preserved_without_starting_acceptance(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            output.parent.mkdir()
            output.write_bytes(b"original evidence")
            with mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
                NATIVE.main(args)
            self.assertEqual(caught.exception.code, 2)
            execute.assert_not_called()
            self.assertEqual(output.read_bytes(), b"original evidence")

    def test_existing_progress_sidecar_is_preserved_before_install(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            progress = Path(str(output) + ".diagnostics.json.stages.jsonl")
            progress.parent.mkdir(parents=True, exist_ok=True)
            progress.write_text("original evidence")
            with mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(args)
            execute.assert_not_called()
            self.assertEqual(progress.read_text(), "original evidence")

    def test_bad_transfer_metadata_fails_before_any_acceptance(self):
        for extra in (("--transport-url", "http://example.invalid/result"),
                      ("--transport-url", "https://token@example.invalid/result"), ()):
            with tempfile.TemporaryDirectory() as directory:
                _, output, args = self.fixture(directory)
                with mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                        contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    NATIVE.main(args + ["--transfer-receipt", str(output.parent / "receipt.json"), *extra])
                execute.assert_not_called()
                self.assertFalse(output.exists())

    def test_result_and_transfer_paths_must_differ(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            with mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(args + ["--transfer-receipt", str(output),
                                   "--transport-url", "https://example.invalid/result"])
            execute.assert_not_called()

    def test_recover_transfer_reuses_saved_result_without_acceptance(self):
        with tempfile.TemporaryDirectory() as directory:
            root, output, args = self.fixture(directory)
            artifact = Path(args[args.index("--artifact") + 1])
            output.parent.mkdir()
            result = {"schema": "native-acceptance/v2", "status": "failed", "product": "dsh_completion_guard",
                      "repository": {"url": "https://github.com/example/repo.git", "commit": "a" * 40},
                      "artifact": {"filename": artifact.name, "sha256": NATIVE.sha256(artifact),
                                   "git_head": "a" * 40, "size_bytes": artifact.stat().st_size, "file_count": 1},
                      "platform": {"os": {"Darwin": "macos", "Windows": "windows"}.get(NATIVE.platform.system(), "linux")},
                      "run": {"started_at": "2026-01-01T00:00:00Z"}}
            output.write_text(json.dumps(result), encoding="utf-8")
            intent = {"schema": "dsh-native-transfer-intent/v1", "artifact_sha256": NATIVE.sha256(artifact),
                      "source_commit": "a" * 40, "filename": artifact.name,
                      "transport_url": "https://example.invalid/artifact", "platform": result["platform"]["os"]}
            Path(str(output) + ".transfer-intent.json").write_text(json.dumps(intent), encoding="utf-8")
            original = output.read_bytes()
            receipt = output.parent / "transfer.json"
            recovery = args + ["--recover-transfer", "--transfer-receipt", str(receipt),
                               "--transport-url", "https://example.invalid/artifact"]
            with mock.patch.object(NATIVE, "verify_exact_source"), \
                    mock.patch.object(NATIVE, "run", return_value=subprocess.CompletedProcess([], 0, "https://github.com/example/repo.git", "")), \
                    mock.patch.object(NATIVE, "portable_acceptance") as install, \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(NATIVE.main(recovery), 0)
            install.assert_not_called()
            self.assertEqual(output.read_bytes(), original)
            self.assertEqual(json.loads(receipt.read_text())["artifact"]["sha256"], NATIVE.sha256(artifact))
            with mock.patch.object(NATIVE, "verify_exact_source"), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(recovery)  # never overwrite a recovered receipt

    def test_recover_transfer_rejects_mismatched_result(self):
        with tempfile.TemporaryDirectory() as directory:
            root, output, args = self.fixture(directory)
            output.parent.mkdir()
            output.write_text('{"schema":"native-acceptance/v2","status":"passed"}', encoding="utf-8")
            receipt = output.parent / "transfer.json"
            with mock.patch.object(NATIVE, "verify_exact_source"), \
                    mock.patch.object(NATIVE, "run", return_value=subprocess.CompletedProcess([], 0, "https://github.com/example/repo.git", "")), \
                    mock.patch.object(NATIVE, "portable_acceptance") as install, \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(args + ["--recover-transfer", "--transfer-receipt", str(receipt),
                                    "--transport-url", "https://example.invalid/artifact"])
            install.assert_not_called()
            self.assertFalse(receipt.exists())

    def test_recover_transfer_refuses_absent_or_different_original_intent(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            output.parent.mkdir()
            output.write_text('{}', encoding="utf-8")
            receipt = output.parent / "transfer.json"
            recovery = args + ["--recover-transfer", "--transfer-receipt", str(receipt),
                               "--transport-url", "https://example.invalid/artifact"]
            for value in (None, {"schema": "wrong"}):
                intent = Path(str(output) + ".transfer-intent.json")
                if value is not None:
                    intent.write_text(json.dumps(value), encoding="utf-8")
                with mock.patch.object(NATIVE, "portable_acceptance") as install, \
                        contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    NATIVE.main(recovery)
                install.assert_not_called()
                self.assertFalse(receipt.exists())

    def test_transfer_intent_is_written_before_acceptance(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            intent = Path(str(output) + ".transfer-intent.json")
            receipt = output.parent / "transfer.json"
            def accept(*_args):
                self.assertTrue(intent.is_file())
                self.assertEqual(json.loads(intent.read_text())["transport_url"], "https://example.invalid/original")
                return {"status": "failed", "artifact": {"sha256": "other"}}
            with mock.patch.object(NATIVE, "preflight_inputs"), mock.patch.object(NATIVE, "portable_acceptance", side_effect=accept), \
                    contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(args + ["--transfer-receipt", str(receipt), "--transport-url", "https://example.invalid/original"])
            self.assertTrue(intent.is_file())
            self.assertFalse(receipt.exists())

    def test_preflight_reads_real_artifact_without_installing(self):
        with tempfile.TemporaryDirectory() as directory:
            _, output, args = self.fixture(directory)
            with mock.patch.object(NATIVE, "verify_exact_source") as verify, \
                    mock.patch.object(NATIVE, "run", return_value=subprocess.CompletedProcess(
                        [], 0, "https://example.invalid/repo.git", "")), \
                    mock.patch.object(NATIVE, "resolve_executable", side_effect=lambda name: name), \
                    mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                    contextlib.redirect_stdout(io.StringIO()) as stdout:
                self.assertEqual(NATIVE.main(args + ["--preflight"]), 0)
            verify.assert_called_once()
            execute.assert_not_called()
            self.assertFalse(output.exists())
            self.assertEqual(list(output.parent.iterdir()), [])
            self.assertIn("acceptance_not_run", stdout.getvalue())

    def test_manifest_mismatch_and_missing_host_fail_before_install(self):
        for bad_manifest in (True, False):
            with tempfile.TemporaryDirectory() as directory:
                root, output, args = self.fixture(directory, manifest_head=("b" if bad_manifest else "a") * 40)
                if not bad_manifest:
                    args += ["--gate-profile", "host_bound", "--runtime-root", str(root / "missing"),
                             "--web-cohort", "web", "--headless-cohort", "headless", "--web-market-version", "none"]
                with mock.patch.object(NATIVE, "verify_exact_source"), \
                        mock.patch.object(NATIVE, "run", return_value=subprocess.CompletedProcess(
                            [], 0, "https://example.invalid/repo.git", "")), \
                        mock.patch.object(NATIVE, "resolve_executable", side_effect=lambda name: name), \
                        mock.patch.object(NATIVE, "portable_acceptance") as execute, \
                        contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    NATIVE.main(args)
                execute.assert_not_called()
                self.assertFalse(output.exists())

    def test_result_output_rejects_source_and_late_overwrite(self):
        with tempfile.TemporaryDirectory() as directory:
            root, output, _ = self.fixture(directory)
            with self.assertRaises(NATIVE.NativeRunError):
                NATIVE.check_output_path(root / "result.json", root)
            NATIVE.check_output_path(output, root)
            NATIVE.write_result(output, {"status": "failed"})
            original = output.read_bytes()
            self.assertNotIn(b"\r\n", original)
            if os.name != "nt":
                self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                NATIVE.write_result(output, {"status": "passed"})
            self.assertEqual(output.read_bytes(), original)

    def test_resolves_windows_command_launchers(self) -> None:
        with mock.patch.object(NATIVE.shutil, "which", return_value=r"C:\\nodejs\\npm.cmd"):
            self.assertEqual(NATIVE.resolve_executable("npm"), r"C:\\nodejs\\npm.cmd")

    def test_missing_executable_fails_closed(self) -> None:
        with mock.patch.object(NATIVE.shutil, "which", return_value=None):
            with self.assertRaisesRegex(NATIVE.NativeRunError, "executable not found"):
                NATIVE.resolve_executable("npm")

    def test_normalizes_public_github_ssh_remote(self) -> None:
        self.assertEqual(
            NATIVE.normalize_repository_url("git@github.com:owner/repo.git"),
            "https://github.com/owner/repo.git",
        )

    def test_rejects_credentialed_or_non_github_remote(self) -> None:
        for value in ("https://token@github.com/owner/repo.git", "ssh://example.invalid/repo"):
            with self.subTest(value=value), self.assertRaises(NATIVE.NativeRunError):
                NATIVE.normalize_repository_url(value)

    def test_tar_inventory_rejects_traversal_and_duplicates(self) -> None:
        with self.assertRaises(NATIVE.NativeRunError):
            NATIVE.safe_tar_entries("package/package.json\n../escape\n")
        with self.assertRaises(NATIVE.NativeRunError):
            NATIVE.safe_tar_entries("package/a\npackage/a\n")

    def test_tree_digest_is_stable_for_regular_files(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "a.txt").write_text("a", encoding="utf-8")
            first = NATIVE.tree_digest(root)
            self.assertEqual(first, NATIVE.tree_digest(root))
    def test_tree_digest_rejects_file_symlinks(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "a.txt").write_text("a", encoding="utf-8")
            file_symlink_or_skip(self, root / "a.txt", root / "link")
            with self.assertRaises(NATIVE.NativeRunError):
                NATIVE.tree_digest(root)

    def test_transfer_receipt_binds_receiver_to_same_bytes(self) -> None:
        result = {
            "artifact": {"filename": "p.tgz", "sha256": "b" * 64, "size_bytes": 12, "git_head": "a" * 40},
            "repository": {"url": "https://example.invalid/repo", "commit": "a" * 40},
            "platform": {"os": "windows"},
            "run": {"started_at": "2026-09-02T00:00:00Z"},
        }
        receipt = NATIVE.transfer_receipt(result, "https://example.invalid/actions/1")
        self.assertEqual(receipt["transport"]["downloaded_sha256"], "b" * 64)
        self.assertEqual(receipt["receiver"]["source_commit"], "a" * 40)

    def test_exact_source_rejects_untracked_files(self) -> None:
        source_commit = "a" * 40
        results = [
            subprocess.CompletedProcess(["git"], 0, source_commit + "\n", ""),
            subprocess.CompletedProcess(["git"], 0, "?? stray.txt\n", ""),
        ]
        with mock.patch.object(NATIVE, "run", side_effect=results) as command:
            with self.assertRaisesRegex(NATIVE.NativeRunError, "untracked"):
                NATIVE.verify_exact_source(Path("."), source_commit)
        self.assertIn("--untracked-files=all", command.call_args_list[1].args)


class HostBoundEntrypointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("native_host_acceptance", SCRIPT.with_name("native_host_acceptance.py"))
        assert spec and spec.loader
        cls.host = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.host)

    @unittest.skipUnless(os.name == 'nt', 'Windows Git objects carry the readonly attribute')
    def test_owned_readonly_git_object_is_removed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            root.mkdir()
            subprocess.run(['git', 'init', '-q', str(root / 'repo')], check=True, capture_output=True)
            oid = subprocess.run(['git', '-C', str(root / 'repo'), 'hash-object', '-w', '--stdin'],
                                 input=b'owned object', check=True, capture_output=True).stdout.decode().strip()
            obj = root / 'repo' / '.git' / 'objects' / oid[:2] / oid[2:]
            bare = root / 'remote.git'
            subprocess.run(['git', 'init', '--bare', '-q', str(bare)], check=True, capture_output=True)
            bare_oid = subprocess.run(['git', '--git-dir', str(bare), 'hash-object', '-w', '--stdin'],
                                      input=b'owned bare object', check=True, capture_output=True).stdout.decode().strip()
            bare_obj = bare / 'objects' / bare_oid[:2] / bare_oid[2:]
            self.assertTrue(obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            self.assertTrue(bare_obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            try:
                self.host.remove_owned_host_temporary(root)
                self.assertFalse(root.exists())
            finally:
                if obj.exists():
                    os.chmod(obj, stat.S_IWRITE)
                if bare_obj.exists():
                    os.chmod(bare_obj, stat.S_IWRITE)

    @unittest.skipUnless(os.name == 'nt', 'Windows Git objects carry the readonly attribute')
    def test_bare_git_structure_registered_before_refs_are_deleted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            bare = root / 'remote.git'
            (bare / 'refs' / 'heads').mkdir(parents=True)
            (bare / 'refs' / 'tags').mkdir()
            (bare / 'objects' / 'info').mkdir(parents=True)
            (bare / 'objects' / 'pack').mkdir()
            (bare / 'HEAD').write_text('ref: refs/heads/main\n', encoding='utf8')
            (bare / 'config').write_text('[core]\n  repositoryformatversion = 0\n  bare = true\n', encoding='utf8')
            oid = subprocess.run(['git', '--git-dir', str(bare), 'hash-object', '-w', '--stdin'],
                                 input=b'refs created first', check=True, capture_output=True).stdout.decode().strip()
            obj = bare / 'objects' / oid[:2] / oid[2:]
            self.assertTrue(obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            try:
                self.host.remove_owned_host_temporary(root)
                self.assertFalse(root.exists())
            finally:
                if obj.exists():
                    os.chmod(obj, stat.S_IWRITE)

    @unittest.skipUnless(os.name == 'nt', 'Windows readonly attributes and hardlinks')
    def test_cleanup_refuses_readonly_git_object_with_external_hardlink(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            root.mkdir()
            repo = root / 'repo'
            subprocess.run(['git', 'init', '-q', str(repo)], check=True, capture_output=True)
            oid = subprocess.run(['git', '-C', str(repo), 'hash-object', '-w', '--stdin'],
                                 input=b'hardlink boundary', check=True, capture_output=True).stdout.decode().strip()
            obj = repo / '.git' / 'objects' / oid[:2] / oid[2:]
            alias = Path(directory) / 'outside-alias'
            os.link(obj, alias)
            try:
                before = alias.read_bytes()
                self.assertEqual(obj.lstat().st_nlink, 2)
                self.assertTrue(alias.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
                with self.assertRaises(PermissionError):
                    self.host.remove_owned_host_temporary(root)
                self.assertTrue(root.exists())
                self.assertEqual(alias.read_bytes(), before)
                self.assertTrue(alias.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
                self.assertTrue(obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            finally:
                # Both paths are test-owned; release the test fixture only after
                # verifying the external alias was not changed by the helper.
                os.chmod(alias, stat.S_IWRITE)
                alias.unlink()
                if obj.exists():
                    os.chmod(obj, stat.S_IWRITE)

    @unittest.skipUnless(os.name == 'nt', 'Windows readonly attributes')
    def test_cleanup_refuses_readonly_object_in_unapproved_git_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            obj = root / 'other.git' / 'objects' / 'object'
            obj.parent.mkdir(parents=True)
            obj.write_text('keep', encoding='utf8')
            os.chmod(obj, stat.S_IREAD)
            error = PermissionError('denied')
            error.winerror = 5
            def fail(_root, *, onerror):
                onerror(os.unlink, str(obj), (PermissionError, error, None))
            try:
                with mock.patch.object(self.host.shutil, 'rmtree', side_effect=fail), \
                        mock.patch.object(self.host.os, 'chmod') as chmod:
                    with self.assertRaises(PermissionError):
                        self.host.remove_owned_host_temporary(root)
                    chmod.assert_not_called()
                self.assertTrue(obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            finally:
                os.chmod(obj, stat.S_IWRITE)

    @unittest.skipUnless(os.name == 'nt', 'Windows readonly attributes')
    def test_cleanup_refuses_mismatched_git_directory_structure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            git_dir = root / 'remote.git'
            objects = git_dir / 'objects'
            objects.mkdir(parents=True)
            (git_dir / 'refs').mkdir()
            (git_dir / 'HEAD').write_text('ref: refs/heads/main\n', encoding='utf8')
            (git_dir / 'config').write_text('[core]\n  bare = false\n', encoding='utf8')
            obj = objects / 'object'
            obj.write_text('keep', encoding='utf8')
            os.chmod(obj, stat.S_IREAD)
            error = PermissionError('denied')
            error.winerror = 5
            def fail(_root, *, onerror):
                onerror(os.unlink, str(obj), (PermissionError, error, None))
            try:
                with mock.patch.object(self.host.shutil, 'rmtree', side_effect=fail), \
                        mock.patch.object(self.host.os, 'chmod') as chmod:
                    with self.assertRaises(PermissionError):
                        self.host.remove_owned_host_temporary(root)
                    chmod.assert_not_called()
                self.assertTrue(obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            finally:
                os.chmod(obj, stat.S_IWRITE)

    def test_cleanup_refuses_wrong_target_and_unsafe_tree(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            root.mkdir()
            outside = Path(directory) / 'outside'
            outside.write_text('keep', encoding='utf8')
            wrong = root / 'ordinary'
            wrong.write_text('keep', encoding='utf8')
            objects = root / 'repo' / '.git' / 'objects'
            objects.mkdir(parents=True)
            writable_object = objects / 'writable'
            writable_object.write_text('keep', encoding='utf8')
            traversal = objects / '..' / '..' / '..' / '..' / 'outside'
            with mock.patch.object(self.host.shutil, 'rmtree') as remove:
                self.host.remove_owned_host_temporary(root, unsafe=True)
                remove.assert_not_called()
            for path in (outside, wrong, root, writable_object, traversal):
                error = PermissionError('denied')
                error.winerror = 5
                def fail(_root, *, onerror):
                    onerror(os.unlink, str(path), (PermissionError, error, None))
                with mock.patch.object(self.host.shutil, 'rmtree', side_effect=fail), \
                        mock.patch.object(self.host.os, 'chmod') as chmod:
                    with self.assertRaises(PermissionError):
                        self.host.remove_owned_host_temporary(root)
                    chmod.assert_not_called()
                self.assertTrue(path.exists())

    @unittest.skipUnless(os.name == 'nt', 'Windows readonly attributes and junctions')
    def test_cleanup_restores_readonly_when_retry_is_denied_and_rejects_junction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'owned'
            root.mkdir()
            repo = root / 'repo'
            subprocess.run(['git', 'init', '-q', str(repo)], check=True, capture_output=True)
            oid = subprocess.run(['git', '-C', str(repo), 'hash-object', '-w', '--stdin'],
                                 input=b'retry object', check=True, capture_output=True).stdout.decode().strip()
            objects = repo / '.git' / 'objects'
            obj = objects / oid[:2] / oid[2:]
            error = PermissionError('denied')
            error.winerror = 5
            def fail(_root, *, onerror):
                onerror(os.unlink, str(obj), (PermissionError, error, None))
            try:
                with mock.patch.object(self.host.shutil, 'rmtree', side_effect=fail), \
                        mock.patch.object(self.host.os, 'unlink', side_effect=PermissionError('retry denied')):
                    with self.assertRaises(PermissionError):
                        self.host.remove_owned_host_temporary(root)
                self.assertTrue(root.exists())
                self.assertTrue(obj.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)
            finally:
                os.chmod(obj, stat.S_IWRITE)
            outside = Path(directory) / 'outside'
            outside.mkdir()
            target = outside / 'object'
            target.write_text('keep', encoding='utf8')
            link = objects / 'redirect'
            directory_link(outside, link)
            def fail_junction(_root, *, onerror):
                onerror(os.unlink, str(link / 'object'), (PermissionError, error, None))
            try:
                with mock.patch.object(self.host.shutil, 'rmtree', side_effect=fail_junction), \
                        mock.patch.object(self.host.os, 'chmod') as chmod:
                    with self.assertRaises(PermissionError):
                        self.host.remove_owned_host_temporary(root)
                    chmod.assert_not_called()
                self.assertEqual(target.read_text(encoding='utf8'), 'keep')
            finally:
                os.rmdir(link)

    def test_failed_initialization_cleans_owned_root_and_returns_failed_result(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory) / "owned"
            temporary.mkdir()
            result = {"status": "passed", "gates": [], "repository": {"commit": "a" * 40},
                      "run": {}, "cleanup": {"status": "passed", "remaining_ids": []}}
            api = SimpleNamespace(gate=NATIVE.gate, timestamp=NATIVE.timestamp)
            with mock.patch.object(self.host, "host_temporary_root", return_value=temporary), \
                    mock.patch.object(self.host, "isolated_environment", side_effect=OSError("init failed")), \
                    mock.patch.object(self.host, "discover_owned_hosts", return_value={}):
                actual = self.host.host_acceptance(api, Path(directory), Path("artifact.tgz"),
                                                   "b" * 64, Path("runtime"), result)
            self.assertEqual(actual["status"], "failed")
            self.assertEqual(actual["cleanup"]["status"], "passed")
            self.assertEqual(actual["gates"][-1]["id"], "host_bound_acceptance")
            self.assertFalse(temporary.exists())

    def test_cleanup_failure_is_reported_and_retains_owned_root(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory) / 'owned'
            temporary.mkdir()
            result = {'status': 'passed', 'gates': [], 'repository': {'commit': 'a' * 40},
                      'run': {}, 'cleanup': {'status': 'passed', 'remaining_ids': []}}
            api = SimpleNamespace(gate=NATIVE.gate, timestamp=NATIVE.timestamp)
            with mock.patch.object(self.host, 'host_temporary_root', return_value=temporary), \
                    mock.patch.object(self.host, 'isolated_environment', side_effect=OSError('setup')), \
                    mock.patch.object(self.host, 'discover_owned_hosts', return_value={}), \
                    mock.patch.object(self.host, 'remove_owned_host_temporary', side_effect=PermissionError('cleanup')):
                actual = self.host.host_acceptance(api, Path(directory), Path('artifact'), 'b' * 64,
                                                   Path('runtime'), result)
            self.assertEqual(actual['cleanup']['status'], 'failed')
            self.assertIn('host_temporary_cleanup_failed', actual['cleanup']['remaining_ids'])
            self.assertTrue(temporary.exists())

    def test_cancel_and_diagnostic_export_failure_do_not_skip_cleanup(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory) / "owned"
            temporary.mkdir()
            result = {"status": "passed", "gates": [], "repository": {"commit": "a" * 40},
                      "run": {}, "cleanup": {"status": "passed", "remaining_ids": []}}
            api = SimpleNamespace(gate=NATIVE.gate, timestamp=NATIVE.timestamp)
            with mock.patch.object(self.host, "host_temporary_root", return_value=temporary), \
                    mock.patch.object(self.host, "isolated_environment", side_effect=KeyboardInterrupt()), \
                    mock.patch.object(self.host, "write_host_diagnostic", side_effect=OSError("unwritable")):
                actual = self.host.host_acceptance(api, Path(directory), Path("artifact.tgz"), "b" * 64,
                                                   Path("runtime"), result, diagnostics_output=Path(directory) / "diag")
            self.assertEqual(actual["status"], "failed")
            self.assertEqual(actual["cleanup"]["status"], "failed")
            self.assertIn("host_child_state_unknown", actual["cleanup"]["remaining_ids"])
            self.assertEqual([row["id"] for row in actual["gates"]],
                             ["host_diagnostic_export", "host_bound_acceptance"])
            self.assertTrue(temporary.exists())

    def test_host_command_timeout_preserves_the_owned_fixture(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory) / "owned"
            temporary.mkdir()
            result = {"status": "passed", "gates": [], "repository": {"commit": "a" * 40},
                      "platform": {"toolchain": {}}, "run": {},
                      "cleanup": {"status": "passed", "remaining_ids": []}}
            api = SimpleNamespace(gate=NATIVE.gate, timestamp=NATIVE.timestamp)
            with mock.patch.object(self.host, "host_temporary_root", return_value=temporary), \
                    mock.patch.object(self.host, "isolated_environment", return_value={}), \
                    mock.patch.object(self.host, "write_test_fixture"), \
                    mock.patch.object(self.host, "package_fixture", return_value=Path("fixture")), \
                    mock.patch.object(self.host, "probe_driver_digest", return_value="c" * 64), \
                    mock.patch.object(self.host, "preflight_host_inputs", return_value=({"version": "fixture"}, {})), \
                    mock.patch.object(self.host, "run_host_command", side_effect=subprocess.TimeoutExpired("tar", 120)), \
                    mock.patch.object(self.host, "remove_owned_host_temporary") as remove:
                actual = self.host.host_acceptance(api, Path(directory), Path("artifact.tgz"), "b" * 64,
                                                   Path("runtime"), result)
            remove.assert_not_called()
            self.assertEqual(actual["status"], "failed")
            self.assertIn("host_child_state_unknown", actual["cleanup"]["remaining_ids"])
            self.assertIn("host_temporary_root", actual["cleanup"]["remaining_ids"])
            self.assertTrue(temporary.is_dir())

    def test_two_failed_owned_processes_are_reported_once(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory) / "owned"
            temporary.mkdir()
            processes = [mock.Mock(pid=101), mock.Mock(pid=102)]
            for process in processes:
                process.poll.return_value = None
            cleanup = self.host.cleanup_owned_processes
            result = {"status": "passed", "gates": [], "repository": {"commit": "a" * 40},
                      "run": {}, "cleanup": {"status": "passed", "remaining_ids": []}}
            api = SimpleNamespace(gate=NATIVE.gate, timestamp=NATIVE.timestamp)
            with mock.patch.object(self.host, "host_temporary_root", return_value=temporary), \
                    mock.patch.object(self.host, "isolated_environment", side_effect=OSError("init failed")), \
                    mock.patch.object(self.host, "cleanup_owned_processes", side_effect=lambda _: cleanup(processes)), \
                    mock.patch.object(self.host.platform, "system", return_value="Darwin"), \
                    mock.patch.object(self.host.os, "killpg", side_effect=PermissionError("blocked"), create=True) as stop:
                actual = self.host.host_acceptance(api, Path(directory), Path("artifact"), "b" * 64,
                                                   Path("runtime"), result)
            self.assertEqual(stop.call_count, 2)
            remaining = actual["cleanup"]["remaining_ids"]
            self.assertEqual(remaining.count("owned_process_cleanup_failed"), 1)
            self.assertEqual(len(remaining), len(set(remaining)))
            self.assertIn("host_temporary_root", remaining)
            self.assertTrue(temporary.is_dir())

    def test_explicit_targets_cannot_silently_select_first_runtime_cohort(self):
        cohorts = [{"id": name, "packages": [{"name": "@deepseek-ai/dsh", "version": "0.1.2-rc.1"}]} for name in ["first", "second"]]
        with self.assertRaisesRegex(RuntimeError, "explicit"):
            self.host.select_target_cohorts(cohorts, "0.1.2-rc.1", {})
        chosen = self.host.select_target_cohorts(cohorts, "0.1.2-rc.1", {"web": "second", "headless": "first"})
        self.assertEqual(chosen["web"]["id"], "second")
        with self.assertRaisesRegex(RuntimeError, "runtime version mismatch"):
            self.host.select_target_cohorts(cohorts, "wrong", {"web": "second", "headless": "first"})
        with self.assertRaisesRegex(RuntimeError, "ambiguous"):
            self.host.select_target_cohorts(cohorts + cohorts, "0.1.2-rc.1", {"web": "second", "headless": "first"})

    def test_shipped_manifest_selects_the_active_cohort(self):
        """The cases above use synthetic cohorts; this one runs the same logic
        against the manifest that actually ships. The native run's first step
        resolves the requested cohort id and requires the installed runtime
        version to match that cohort's single `@deepseek-ai/dsh` row, so a
        malformed active cohort would fail at preflight on the expensive gate,
        long after the source was declared good."""
        manifest = json.loads(
            (Path(__file__).parents[1] / "manifests" / "supported-host.v1.json").read_text(encoding="utf-8"))
        cohorts = manifest["cohorts"]
        self.assertEqual([cohort["id"] for cohort in cohorts], ["dsh-0.4.0-rc.2-core-v1"])
        retired = "dsh-0.4.0-rc.1-core-v1"
        self.assertEqual(manifest["historicalCohorts"][0]["id"], retired)
        with self.assertRaisesRegex(RuntimeError, "unknown or ambiguous"):
            self.host.select_target_cohorts(cohorts, "0.4.0-rc.1", {"web": retired, "headless": retired})
        active = cohorts[0]
        launcher = [row for row in active["packages"] if row["name"] == "@deepseek-ai/dsh"]
        self.assertEqual(len(launcher), 1, "the launcher row must be unique for version lookup")
        self.assertEqual(launcher[0]["version"], "0.4.0-rc.2")

        targets = {"web": active["id"], "headless": active["id"]}
        chosen = self.host.select_target_cohorts(cohorts, launcher[0]["version"], targets)
        self.assertEqual(chosen["web"]["id"], active["id"])
        self.assertEqual(chosen["headless"]["id"], active["id"])
        # A runtime built from another version must be refused, never silently
        # matched against the active cohort.
        with self.assertRaisesRegex(RuntimeError, "runtime version mismatch"):
            self.host.select_target_cohorts(cohorts, "0.1.2-rc.1", targets)
        with self.assertRaisesRegex(RuntimeError, "unknown or ambiguous"):
            self.host.select_target_cohorts(cohorts, "0.1.5-rc.1", {"web": "nope", "headless": active["id"]})

    def test_shipped_historical_cohorts_are_not_current_runtime_selectors(self):
        manifest = json.loads((Path(__file__).parents[1] / "manifests" / "supported-host.v1.json").read_text(encoding="utf-8"))
        # Historical rows retain their identities without reopening admission.
        self.assertEqual([row["id"] for row in manifest["historicalCohorts"]],
                         ["dsh-0.4.0-rc.1-core-v1", "dsh-0.3.0-rc.5-core-v1", "dsh-0.3.0-rc.4-core-v1", "dsh-0.3.0-rc.2-core-v1", "dsh-0.2.2-rc.5-core-v1", "dsh-0.2.2-rc.3-core-v1", "dsh-0.2.2-rc.2-core-v1", "dsh-0.2.2-rc.1-core-v1", "dsh-0.2.1-rc.5-core-v1", "dsh-0.2.1-rc.3-core-v1", "dsh-0.2.1-rc.2-core-v1"])
        for historical in manifest["historicalCohorts"]:
            targets = {"web": historical["id"], "headless": historical["id"]}
            version = next(row["version"] for row in historical["packages"] if row["name"] == "@deepseek-ai/dsh")
            with self.assertRaisesRegex(RuntimeError, "unknown or ambiguous"):
                self.host.select_target_cohorts(manifest["cohorts"], version, targets)
        with self.assertRaisesRegex(RuntimeError, "runtime version mismatch"):
            self.host.select_target_cohorts(manifest["cohorts"], "0.2.2-rc.1",
                                           {"web": manifest["cohorts"][0]["id"], "headless": manifest["cohorts"][0]["id"]})

    def test_shipped_manifest_has_no_historical_selector(self):
        manifest = json.loads((Path(__file__).parents[1] / "manifests" / "supported-host.v1.json").read_text(encoding="utf-8"))
        self.assertNotIn("legacyCohorts", manifest)
        with self.assertRaisesRegex(RuntimeError, "unknown or ambiguous"):
            self.host.select_target_cohorts(manifest["cohorts"], "0.1.5-rc.2", {"web": "dsh-0.1.5-rc.2-core-v1", "headless": "dsh-0.1.5-rc.2-core-v1"})

    def test_target_graph_detects_missing_duplicate_or_changed_core_identity(self):
        rows = [{"name": "core", "version": "1", "integrity": "sha512-a"}]
        self.host.verify_target_graph(rows, rows, "web")
        for actual in [[], rows + rows, [{**rows[0], "integrity": "sha512-b"}]]:
            with self.assertRaisesRegex(RuntimeError, "target graph mismatch"):
                self.host.verify_target_graph(actual, rows, "web")

    def test_windows_temp_root_inherits_parent_acl_without_posix_mode(self):
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(self.host.platform, "system", return_value="Windows"), \
                mock.patch.object(self.host.tempfile, "gettempdir", return_value=directory), \
                mock.patch.object(self.host.tempfile, "mkdtemp") as posix_temp, \
                mock.patch.object(self.host.secrets, "token_hex", return_value="unique"):
            with mock.patch.object(Path, "mkdir", autospec=True, side_effect=Path.mkdir) as mkdir:
                root = self.host.host_temporary_root()
            allocated = Path(directory) / "dsh-guard-host-unique"
            self.assertEqual(root, allocated.resolve(strict=True))
            # No explicit 0o700 (Windows OWNER RIGHTS DACL), chmod or ACL edits.
            mkdir.assert_called_once_with(allocated)
            posix_temp.assert_not_called()

    def test_windows_temp_collision_does_not_reuse_existing_directory(self):
        with tempfile.TemporaryDirectory() as directory, \
                mock.patch.object(self.host.platform, "system", return_value="Windows"), \
                mock.patch.object(self.host.tempfile, "gettempdir", return_value=directory), \
                mock.patch.object(self.host.secrets, "token_hex", side_effect=["taken", "new"]):
            existing = Path(directory) / "dsh-guard-host-taken"
            existing.mkdir()
            sentinel = existing / "unrelated.txt"
            sentinel.write_bytes(b"keep")
            root = self.host.host_temporary_root()
            self.assertEqual(root.name, "dsh-guard-host-new")
            self.assertTrue(root.is_dir())
            self.assertEqual(sentinel.read_bytes(), b"keep")

    def test_windows_temp_creation_permission_error_does_not_retry(self):
        with mock.patch.object(self.host.platform, "system", return_value="Windows"), \
                mock.patch.object(Path, "mkdir", side_effect=PermissionError("denied")) as mkdir:
            with self.assertRaises(PermissionError):
                self.host.host_temporary_root()
            self.assertEqual(mkdir.call_count, 1)

    def test_posix_temp_root_retains_private_mkdtemp(self):
        with tempfile.TemporaryDirectory() as directory:
            allocated = Path(directory) / "private-root"
            allocated.mkdir(mode=0o700)
            with mock.patch.object(self.host.platform, "system", return_value="Linux"), \
                    mock.patch.object(self.host.tempfile, "mkdtemp", return_value=str(allocated)) as allocate:
                self.assertEqual(self.host.host_temporary_root(), allocated.resolve(strict=True))
                allocate.assert_called_once_with(prefix="dsh-guard-host-")

    @unittest.skipIf(os.name == "nt", "POSIX private mode and symlink alias; Windows ACL allocation covered separately")
    def test_owned_alias_root_binds_cwd_environment_and_target_to_native_physical_path(self):
        allocate = tempfile.mkdtemp
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory).resolve(strict=True)
            physical, alias = parent / "physical", parent / "alias"
            physical.mkdir()
            alias.symlink_to(physical, target_is_directory=True)
            sentinel = physical / "unrelated"
            sentinel.write_bytes(b"preserve")
            for base in (alias, physical):
                with mock.patch.object(self.host.tempfile, "mkdtemp", side_effect=lambda **kw: allocate(dir=base, **kw)):
                    root = self.host.host_temporary_root()
                native = subprocess.check_output(["node", "-e", "process.stdout.write(require('node:fs').realpathSync.native(process.argv[1]))", str(root)], text=True)
                self.assertEqual(str(root), native)
                self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
                environment = self.host.isolated_environment(root)
                self.assertEqual(Path(environment["HOME"]), root / "home")
                self.assertEqual(Path(environment["DSH_HOME"]), root / "dsh")
                work = root / "work"
                work.mkdir()
                target = work / "target.txt"
                target.write_bytes(b"fixture")
                observed = subprocess.check_output(["node", "-e", "process.stdout.write(JSON.stringify([process.cwd(),require('node:fs').realpathSync.native(process.argv[1])]))", str(target)], cwd=work, env=environment, text=True)
                self.assertEqual(json.loads(observed), [str(work), str(target)])
                # The assertion still distinguishes a returned alias spelling;
                # no equivalence normalization is applied to observed evidence.
                self.assertNotEqual(str(alias / root.name / "work" / "target.txt"), str(target))
            self.assertTrue(alias.is_symlink())
            self.assertEqual(sentinel.read_bytes(), b"preserve")

    def test_physical_resolution_failure_preserves_error_cleans_owned_root_and_does_not_reallocate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "owned"
            root.mkdir()
            error = OSError("physical identity unavailable")
            with mock.patch.object(self.host.platform, "system", return_value="Linux"), \
                    mock.patch.object(self.host.tempfile, "mkdtemp", return_value=str(root)) as allocate, \
                    mock.patch.object(Path, "resolve", side_effect=error):
                with self.assertRaises(OSError) as caught:
                    self.host.host_temporary_root()
                self.assertIs(caught.exception, error)
                allocate.assert_called_once()
            self.assertFalse(root.exists())
            self.assertTrue(Path(directory).exists())

    def test_execution_preflight_checks_current_process_on_both_platforms(self):
        for system in ("Darwin", "Windows"):
            child = subprocess.CompletedProcess([], 0, b"native-preflight", b"")
            query = subprocess.CompletedProcess([], 0, f" {os.getpid()}\n".encode(), b"")
            with mock.patch.object(self.host.platform, "system", return_value=system), \
                    mock.patch.object(self.host.subprocess, "run", side_effect=[child, query]) as run, \
                    mock.patch.object(self.host, "windows_process_query", return_value=str(os.getpid())) as win:
                self.host.preflight_execution_access()
                if system == "Windows":
                    win.assert_called_once()
                    self.assertIn(str(os.getpid()), win.call_args.args[0])
                    self.assertEqual(run.call_count, 1)
                else:
                    self.assertEqual(run.call_args.args[0], ["ps", "-p", str(os.getpid()), "-o", "pid="])

    def test_execution_preflight_strips_inherited_overrides_and_cleans_fixture(self):
        child = subprocess.CompletedProcess([], 0, b"native-preflight", b"")
        query = subprocess.CompletedProcess([], 0, str(os.getpid()).encode(), b"")
        with mock.patch.dict(os.environ, {"NODE_OPTIONS": "--require=private", "OPENAI_API_KEY": "private"}), \
                mock.patch.object(self.host.platform, "system", return_value="Darwin"), \
                mock.patch.object(self.host.subprocess, "run", side_effect=[child, query]) as run:
            self.host.preflight_execution_access()
        call = run.call_args_list[0]
        self.assertNotIn("NODE_OPTIONS", call.kwargs["env"])
        self.assertNotIn("OPENAI_API_KEY", call.kwargs["env"])
        self.assertEqual(call.kwargs["env"]["DSH_TOOLS_MODE"], "native")
        self.assertFalse(Path(call.kwargs["cwd"]).exists())

    def test_execution_preflight_rejects_denial_or_wrong_pid_without_raw_output(self):
        child = subprocess.CompletedProcess([], 0, b"native-preflight", b"")
        for result in (PermissionError(1, "private credential path"),
                       subprocess.CompletedProcess([], 0, b"999999999", b"private credential")):
            with mock.patch.object(self.host.platform, "system", return_value="Darwin"), \
                    mock.patch.object(self.host.subprocess, "run", side_effect=[child, result]), \
                    self.assertRaisesRegex(RuntimeError, "execution capability failed") as caught:
                self.host.preflight_execution_access()
            self.assertNotIn("private", str(caught.exception))

    def test_failed_child_prevents_process_query(self):
        error = subprocess.CalledProcessError(2, ["node"], stderr=b"private credential")
        with mock.patch.object(self.host.platform, "system", return_value="Windows"), \
                mock.patch.object(self.host, "windows_process_query") as query, \
                mock.patch.object(self.host.subprocess, "run", side_effect=error) as run, \
                self.assertRaisesRegex(RuntimeError, "execution capability failed") as caught:
            self.host.preflight_execution_access()
        self.assertEqual(run.call_count, 1)
        query.assert_not_called()
        self.assertNotIn("private", str(caught.exception))

    def test_activation_t0_requires_exact_host_only_shapes_on_all_entries(self):
        probe = SCRIPT.with_name("native_host_probe_v070.mjs").resolve().as_uri()
        code = f"""
            import {{ assertActivationT0, checkActivationAssertion }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            const policy = ['permission/preset', 'sandbox/mode', 'approval/policy'];
            const shapes = {{create: policy, resume: [...policy, 'session/end-seed'],
                            old_empty_resume: ['session/end-seed', ...policy]}};
            const session = (types, seq = types.length) => ({{seq, snapshotEvents: () => types.map(type => ({{type}}))}});
            for (const [entry, types] of Object.entries(shapes)) {{
                assertActivationT0(session(types), entry);
                for (const bad of [[], types.slice(1), [...types, 'user/message'],
                                   [...types, 'permission/preset'], [...types].reverse()]) {{
                    assert.throws(() => assertActivationT0(session(bad), entry));
                }}
                assert.throws(() => assertActivationT0(session(types, 0), entry));
            }}
            assert.throws(() => assertActivationT0(session(policy), 'unknown'));
            assert.throws(() => checkActivationAssertion('birth_t0', () => assertActivationT0(session([]), 'create')),
                          error => error.activationAssertion === 'birth_t0');
            await assert.rejects(checkActivationAssertion('old_inventory_read', async () => {{ throw Error('private detail'); }}),
                                 error => error.activationAssertion === 'old_inventory_read');
            assert.throws(() => checkActivationAssertion('private invented label', () => {{}}));
            process.stdout.write('exact_t0_shapes_passed');
        """
        value = subprocess.check_output(["node", "--input-type=module", "-e", code], text=True)
        self.assertEqual(value, 'exact_t0_shapes_passed')

    def test_activation_assertion_labels_match_schema_and_redact_diagnostics(self):
        probe = SCRIPT.with_name("native_host_probe_v070.mjs").resolve().as_uri()
        code = f"import {{ACTIVATION_ASSERTIONS}} from {json.dumps(probe)}; console.log(JSON.stringify(ACTIVATION_ASSERTIONS));"
        labels = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", code], text=True))
        schema = json.loads((SCRIPT.parents[1] / "schemas/native-host-probe-v2.schema.json").read_text())
        enum = schema["properties"]["cases"]["items"]["properties"]["activation_assertion"]["enum"]
        self.assertEqual(set(labels), set(enum))
        self.assertEqual(len(labels), len(enum))
        self.assertEqual(set(labels), self.host.ACTIVATION_ASSERTIONS)
        for label in labels:
            failure = self.host.HostProbeFailure({"cases": [{"id": "v090_activation_birth_restore_adoption",
                "status": "failed", "activation_assertion": label, "actual": "private credential", "stack": "private path"}]})
            self.assertEqual(failure.details, [{"id": "v090_activation_birth_restore_adoption", "activation_assertion": label}])
        for invalid in ["private credential", [], {}, None]:
            failure = self.host.HostProbeFailure({"cases": [{"id": "v090_activation_birth_restore_adoption",
                "status": "failed", "activation_assertion": invalid}]})
            self.assertEqual(failure.details, [{"id": "v090_activation_birth_restore_adoption"}])

    def test_failed_shell_facts_survive_cleanup_in_external_diagnostic(self):
        expected = {"kind": "foreground", "exit_code": 0, "timed_out": False, "aborted": False}
        actual = {**expected, "exit_code": 7, "stdout": "private credential"}
        value = {"cases": [{"id": "v070_ordinary_test_and_checkpoint", "status": "failed",
                           "terminal_assertion": {"expected": expected, "actual": actual}}]}
        failure = self.host.HostProbeFailure(value)
        with tempfile.TemporaryDirectory() as folder:
            fixture = Path(folder)/"fixture"
            fixture.mkdir()
            (fixture/"probe.json").write_text(json.dumps(value))
            output = Path(folder)/"retained.json"
            self.host.write_host_diagnostic(output, "web_host_start_and_probe", failure, "a"*64, "b"*40)
            import shutil
            shutil.rmtree(fixture)
            record = json.loads(output.read_text())
            self.assertEqual(record["probe_failures"][0]["terminal_assertion"]["actual"], {**expected, "exit_code": 7})
            self.assertNotIn("private", output.read_text())
            self.assertFalse(fixture.exists())

    def test_diagnostic_drops_untyped_values_and_unknown_preconditions(self):
        facts = self.host.safe_terminal_facts({"kind": ["secret"], "exit_code": True,
                                              "timed_out": "secret", "aborted": {"token": "secret"}})
        self.assertEqual(facts, dict.fromkeys(("kind", "exit_code", "timed_out", "aborted")))
        details = self.host.HostProbeFailure({"cases": [{"id": "v070_goal_adoption_current_closure",
            "status": "failed", "error_code": "PROBE_PRECONDITION_FAILED",
            "precondition": "goal_protection_adopted"}]}).details
        self.assertEqual(details[0]["expected"], True)
        self.assertEqual(details[0]["actual"], False)
        unknown = self.host.HostProbeFailure({"cases": [{"id": [], "status": "failed"}]}).details
        self.assertEqual(unknown, [])

    def test_host_command_decodes_utf8_in_calling_thread(self):
        output = "路径和证书".encode("utf-8")
        completed = subprocess.CompletedProcess(["node"], 0, output, b"")
        with mock.patch.object(self.host.subprocess, "run", return_value=completed) as run:
            self.assertEqual(self.host.run_host_command(Path("."), {}, "node"), "路径和证书")

        self.assertFalse(run.call_args.kwargs["text"])

    def test_host_command_rejects_invalid_utf8_and_nonzero_exit(self):
        completed = subprocess.CompletedProcess(["node"], 0, b"\xff", b"")
        with mock.patch.object(self.host.subprocess, "run", return_value=completed):
            with self.assertRaises(UnicodeDecodeError):
                self.host.run_host_command(Path("."), {}, "node")
        completed = subprocess.CompletedProcess(["node"], 7, b"\xff", b"\xff")
        with mock.patch.object(self.host.subprocess, "run", return_value=completed):
            with self.assertRaisesRegex(RuntimeError, "code 7"):
                self.host.run_host_command(Path("."), {}, "node")

    def test_probe_progress_requires_identity_and_redacts_extra_fields(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "stages.jsonl"
            row = {"schema": "dsh-native-progress/v1", "artifact_sha256": "a" * 64,
                   "source_commit": "b" * 40, "nonce": "unit", "driver_sha256": "c" * 64,
                   "stage": "tool_read", "status": "started", "pid": 1,
                   "elapsed_ms": 0, "total_elapsed_ms": 25, "secret": "/private/token"}
            path.write_text(json.dumps(row) + "\n{partial")
            args = (path, "a" * 64, "b" * 40, "unit", "c" * 64)
            value = self.host.safe_probe_progress(*args)
            self.assertEqual(value["stage"], "tool_read")
            self.assertNotIn("secret", value)
            self.assertIsNone(self.host.safe_probe_progress(path, "wrong", *args[2:]))
            row["stage"] = "/private/token"
            path.write_text(json.dumps(row))
            self.assertIsNone(self.host.safe_probe_progress(*args))
        # Only the initial phase gains the 0.15.0 fixture (two resumes per mode).
        self.assertEqual(self.host.INITIAL_V070_TIMEOUT, 3960 + 4 * 90)
        self.assertGreaterEqual(self.host.RESTART_V070_TIMEOUT, 90 + 30 + 60)
        self.assertEqual(self.host.RESTART_V070_TIMEOUT, 180)
        self.assertEqual(self.host.RESTART_TIMEOUT, 90)
        self.assertEqual(self.host.HostProbeDeadline.diagnostic_code, "PROBE_TOTAL_BUDGET_EXCEEDED")

    def test_failure_note_retains_stage_and_codes_without_raw_output(self):
        value = subprocess.CompletedProcess([], 2, b"private config", b"ERR_MODULE_NOT_FOUND private-path")
        with mock.patch.object(self.host.subprocess, "run", return_value=value), self.assertRaises(self.host.HostCommandError) as caught:
            self.host.run_host_command(Path("."), {}, "node")
        note = self.host.failure_note("web_host_start_and_probe", caught.exception)
        self.assertNotIn("private", note)
        self.assertEqual(json.loads(note)["diagnostic_code"], "ERR_MODULE_NOT_FOUND")
        self.assertEqual(json.loads(note)["exit_code"], 2)
        error = OSError("private-path")
        error.winerror = 448
        self.assertEqual(json.loads(self.host.failure_note("junction_read", error))["os_error"], 448)

    def test_redacted_diagnostic_survives_fixture_cleanup_without_private_stderr(self):
        entry = next((SCRIPT.parents[1] / "dist").glob("domain-*.js")).name
        payload = b"Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-session' imported from /private/user/secret/dist/domain-Abc_123.js\nAuthorization: Bearer private-token\nhttps://private.invalid?key=secret"
        payload = payload.replace(b"domain-Abc_123.js", entry.encode())
        failure = self.host.HostCommandError("/private/node", 1, "ERR_MODULE_NOT_FOUND", payload)
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / "external" / "diagnostic.json"
            fixture = Path(folder) / "fixture"
            fixture.mkdir()
            self.host.write_host_diagnostic(target, "web_host_lock", failure, "a" * 64, "b" * 40)
            fixture.rmdir()
            record = json.loads(target.read_text())
            text = json.dumps(record)
            self.assertIn("missing_package=@deepseek-ai/dsh-session", text)
            self.assertIn("importer=dist/" + entry, text)
            for private in ["/private", "private-token", "private.invalid", "Authorization", "secret"]:
                self.assertNotIn(private, text)
            self.assertEqual(record["artifact_sha256"], "a" * 64)
            with self.assertRaises(FileExistsError):
                self.host.write_host_diagnostic(target, "later", failure, "a" * 64, "b" * 40)
        unknown = self.host.redacted_host_stderr(b"secret arbitrary text" * 10000)
        self.assertEqual(unknown, "unrecognized_host_error")

    def test_host_lock_json_reason_is_preserved_without_arbitrary_fields(self):
        payload = b'{"status":"unavailable","reason_code":"profile_plugin_unbound","private":"secret"}\n'
        self.assertEqual(self.host.known_error_code(payload), "profile_plugin_unbound")
        self.assertEqual(self.host.redacted_host_stderr(payload), "profile_plugin_unbound")
        for unknown in [b'{"status":"unavailable","reason_code":"private-secret"}',
                        b'{"status":"supported","reason_code":"active_graph_invalid"}',
                        b'{"status":"unavailable","reason_code":["active_graph_invalid"]}']:
            self.assertIsNone(self.host.known_error_code(unknown))

    def test_windows_process_query_uses_utf8_bytes_and_preserves_failed_exit(self):
        success = subprocess.CompletedProcess([], 0, '中文路径'.encode(), b'')
        with mock.patch.object(self.host.subprocess, "run", return_value=success) as run:
            self.assertEqual(self.host.windows_process_query("Get-CimInstance Win32_Process"), "中文路径")
        self.assertFalse(run.call_args.kwargs["text"])
        self.assertIn("OutputEncoding", run.call_args.args[0][-1])
        failure = subprocess.CompletedProcess([], 3, b'', b'\xff')
        with mock.patch.object(self.host.subprocess, "run", return_value=failure), self.assertRaises(self.host.HostCommandError) as caught:
            self.host.windows_process_query("Get-CimInstance Win32_Process")
        self.assertEqual(caught.exception.exit_code, 3)

    def test_junction_preflight_checks_read_and_cleans_owned_fixture(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory) / "probe"
            work.mkdir()
            with mock.patch.object(self.host.platform, "system", return_value="Windows"), \
                    mock.patch.object(self.host, "host_temporary_root", return_value=work):
                self.host.preflight_link_access()
            self.assertFalse(work.exists())

    def test_junction_preflight_failure_preserves_code_and_cleans(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory) / "probe"
            work.mkdir()
            error = OSError("private target")
            error.winerror = 448
            with mock.patch.object(self.host.platform, "system", return_value="Windows"), \
                    mock.patch.object(self.host, "host_temporary_root", return_value=work), \
                    mock.patch.object(self.host, "run_host_command", side_effect=error), \
                    self.assertRaisesRegex(RuntimeError, "448") as caught:
                self.host.preflight_link_access()
            self.assertNotIn("private target", str(caught.exception))
            self.assertFalse(work.exists())

    def test_fixture_has_exact_portable_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.host.write_test_fixture(root)
            self.assertEqual((root / "fixture.cjs").read_bytes(), b"require('node:assert/strict').equal(2 + 2, 4)\n")
            package = json.loads((root / "package.json").read_text(encoding="utf-8"))
            self.assertEqual(package["scripts"]["test"], "node fixture.cjs")

    def test_isolated_environment_drops_credentials_and_node_injection(self):
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(self.host.os.environ, {
            "OPENAI_API_KEY": "synthetic-do-not-inherit", "NODE_OPTIONS": "--require unwanted", "DSH_HOME": "daily-profile",
        }):
            env = self.host.isolated_environment(Path(directory))
            self.assertNotIn("OPENAI_API_KEY", env)
            self.assertNotIn("NODE_OPTIONS", env)
            self.assertEqual(env["DSH_HOME"], str(Path(directory) / "dsh"))
            expected = str(Path(directory) / "home")
            self.assertEqual(env["HOME"], expected)
            self.assertEqual(env["USERPROFILE"], expected)
            actual = self.host.subprocess.check_output(
                ["node", "-e", "process.stdout.write(require('node:os').homedir())"], env=env, text=True)
            self.assertEqual(Path(actual).resolve(), Path(expected).resolve())
            self.assertTrue(Path(actual).is_dir())

    def test_isolated_environment_keeps_only_anonymous_managed_loopback_transport(self):
        self.assertEqual(self.host.anonymous_loopback_proxy_environment({"NO_PROXY": "private.example", "PROXY_AUTHORIZATION": "synthetic-secret"}), {})
        supplied = {"HTTPS_PROXY": "http://LOCALHOST:45999/", "https_proxy": "http://localhost:45999",
                    "HTTP_PROXY": "http://127.0.0.1:45999", "ALL_PROXY": "https://[::1]:45998",
                    "NO_PROXY": "private.example", "OPENAI_API_KEY": "synthetic-secret", "DEEPSEEK_API_KEY": "synthetic-secret",
                    "NODE_OPTIONS": "--require unwanted", "DEEPSEEK_BASE_URL": "https://private.example",
                    "PROXY_AUTHORIZATION": "synthetic-secret"}
        with tempfile.TemporaryDirectory() as directory, mock.patch.dict(self.host.os.environ, supplied, clear=True):
            env = self.host.isolated_environment(Path(directory))
            self.assertEqual(env["HTTPS_PROXY"], "http://localhost:45999")
            self.assertEqual(env["https_proxy"], env["HTTPS_PROXY"])
            self.assertEqual(env["ALL_PROXY"], "https://[::1]:45998")
            self.assertEqual(env["NO_PROXY"], "localhost,127.0.0.1,::1")
            self.assertEqual(env["no_proxy"], env["NO_PROXY"])
            for key in ("OPENAI_API_KEY", "DEEPSEEK_API_KEY", "NODE_OPTIONS", "DEEPSEEK_BASE_URL", "PROXY_AUTHORIZATION"):
                self.assertNotIn(key, env)

    def test_proxy_credentials_unsupported_routes_and_conflicts_fail_before_environment_creation(self):
        values = ["http://user:synthetic-secret@127.0.0.1:45999", "http://@localhost:45999",
                  "http://proxy.example:45999", "socks5://localhost:45999", "http://localhost",
                  "http://localhost:70000", "http://localhost:45999/path", "http://localhost:45999/?secret=x",
                  "http://localhost:45999/#secret", "\nhttp://localhost:45999"]
        for value in values:
            with self.subTest(value=value), tempfile.TemporaryDirectory() as directory, \
                    mock.patch.dict(self.host.os.environ, {"HTTPS_PROXY": value}, clear=True):
                root = Path(directory)
                with self.assertRaisesRegex(RuntimeError, "^install_proxy_unsupported$"):
                    self.host.isolated_environment(root)
                self.assertFalse((root / "home").exists())
        # Exercise the parser's POSIX case-conflict input without asking
        # Windows' case-insensitive os.environ to retain two distinct keys.
        with tempfile.TemporaryDirectory() as directory, mock.patch.object(self.host.os, "environ", {
            "HTTPS_PROXY": "http://localhost:45999", "https_proxy": "http://localhost:45998",
        }), self.assertRaisesRegex(RuntimeError, "^install_proxy_ambiguous$"):
            self.host.isolated_environment(Path(directory))

    def test_probe_requires_all_nonempty_real_host_cases_and_driver_identity(self):
        receipt = {"schema": "dsh-native-host-probe/v1", "nonce": "nonce", "driver_sha256": "a" * 64,
                   "status": "passed", "pid": 100, "real_model_request": False,
                   "cases": [{"id": id, "status": "passed"} for id in self.host.PROBE_CASES]}
        self.assertTrue(self.host.validate_probe(receipt, "nonce", "a" * 64))
        self.assertFalse(self.host.validate_probe(receipt, "other", "a" * 64))
        self.assertFalse(self.host.validate_probe(receipt, "nonce", "b" * 64))
        self.assertFalse(self.host.validate_probe({**receipt, "cases": []}, "nonce", "a" * 64))
        self.assertFalse(self.host.validate_probe({**receipt, "cases": receipt["cases"][:-1]}, "nonce", "a" * 64))

    def test_v070_probe_requires_distinct_profile_complete_paired_cases_and_restart(self):
        from tests.validate_native_v070_test import V070AnnexTests
        cases = [{"id": id, "status": "passed", "positive": True, "negative": True}
                 for id in self.host.PROBE_V070_CASES]
        for row in cases:
            for number in ("043", "044"):
                if "archive" + number in row["id"]:
                    row["incident"] = V070AnnexTests.incident("archive" + number)
        receipt = {"schema": "dsh-native-host-probe/v2", "nonce": "nonce", "driver_sha256": "a" * 64,
                   "mode": "initial", "status": "passed", "pid": 100, "real_model_request": False,
                   "cases": cases}
        validate = lambda value, restart=False: self.host.validate_probe(value, "nonce", "a" * 64,
                                                                          restart=restart, protocol="v070")
        self.assertTrue(validate(receipt))
        self.assertFalse(self.host.validate_probe(receipt, "nonce", "a" * 64))
        self.assertFalse(validate({**receipt, "schema": "dsh-native-host-probe/v1"}))
        self.assertFalse(validate({**receipt, "cases": cases[:-1]}))
        self.assertFalse(validate({**receipt, "cases": cases + [cases[0]]}))
        for predecessor in ("v132_predecessor_activation_restore", "v133_predecessor_activation_restore", "v134_predecessor_activation_restore", "v140_predecessor_activation_restore", "v150_predecessor_activation_restore"):
            without_predecessor = [row for row in cases if row["id"] != predecessor]
            self.assertEqual(len(without_predecessor), len(cases) - 1)
            self.assertFalse(validate({**receipt, "cases": without_predecessor}))
            self.assertFalse(validate({**receipt, "cases": without_predecessor + [without_predecessor[0]]}))
        self.assertFalse(validate({**receipt, "cases": [{**cases[0], "negative": False}, *cases[1:]]}))
        self.assertFalse(validate({**receipt, "cases": [{**cases[0], "positive": False}, *cases[1:]]}))
        self.assertFalse(validate({**receipt, "cases": [{**cases[0], "status": "failed"}, *cases[1:]]}))
        self.assertFalse(validate({**receipt, "cases": [None, *cases[1:]]}))
        self.assertFalse(validate({**receipt, "real_model_request": True}))
        restarted = {**receipt, "mode": "restart", "cases": [{"id": "v070_persisted_restart_resume",
                       "status": "passed", "positive": True, "negative": True}]}
        self.assertTrue(validate(restarted, restart=True))
        self.assertFalse(validate(restarted))

    def test_v070_predecessor_case_names_match_called_versions(self):
        import re
        script = (SCRIPT.parent / "native_host_probe_v070.mjs").read_text(encoding="utf-8")
        checks = re.findall(r"await check\('(v\d+_predecessor_activation_restore)', async \(\) => \{(.*?)\n\s*\}\)", script, re.S)
        expected = {f"v{case}_predecessor_activation_restore": version for case, version in (
            ("131", "0.13.1"), ("132", "0.13.2"), ("133", "0.13.3"), ("134", "0.13.4"), ("140", "0.14.0"), ("150", "0.15.0")
        )}
        self.assertEqual({name for name, _ in checks}, set(expected))
        self.assertEqual(len(checks), len(expected))
        for name, body in checks:
            self.assertEqual(re.findall(r"predecessorVersion: '([^']+)'", body), [expected[name]], name)

    def test_v070_driver_identity_binds_all_source_and_fixture_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            scripts = root / "scripts"
            scripts.mkdir()
            for name in self.host.PROBE_V070_DRIVER_FILES:
                (scripts / name).parent.mkdir(parents=True, exist_ok=True)
                (scripts / name).write_text(name, encoding="utf-8")
            original = self.host.probe_driver_digest(root, "v070")
            for name in self.host.PROBE_V070_DRIVER_FILES:
                path = scripts / name
                prior = path.read_bytes()
                path.write_bytes(prior + b"changed")
                self.assertNotEqual(self.host.probe_driver_digest(root, "v070"), original)
                path.write_bytes(prior)
            (scripts / self.host.PROBE_V070_DRIVER_FILES[-1]).unlink()
            with self.assertRaisesRegex(RuntimeError, "dependency unavailable"):
                self.host.probe_driver_digest(root, "v070")

    def test_v070_real_driver_identity_matches_js(self):
        root = SCRIPT.parents[1]
        probe = (root / "scripts" / "native_host_probe_v070.mjs").resolve().as_uri()
        observed = subprocess.check_output(["node", "--input-type=module", "-e",
                                            f"import {{ driverDigest }} from {json.dumps(probe)}; process.stdout.write(driverDigest())"],
                                           text=True)
        self.assertEqual(observed, self.host.probe_driver_digest(root, "v070"))

    def test_observed_checkpoint_diagnostics_allow_only_fixed_labels(self):
        for label in self.host.TEST_OBSERVED_DIAGNOSTICS:
            row = {"id": "v070_ordinary_test_and_checkpoint", "status": "failed",
                   "operation": label, "last_tool": {"name": "context_guard_checkpoint", "secret": "private"}}
            self.assertEqual(self.host.HostProbeFailure({"cases": [row]}).details[0]["operation"], label)
            # Keep the portable annex shape stable; fixed labels belong to
            # the external private diagnostic and bound stage sidecar.
            self.assertNotIn("operation", self.host.safe_probe_failures({"cases": [row]})[0])
        for label in ("private credential", "test_observed_status_extra", None, [], {}):
            row = {"id": "v070_ordinary_test_and_checkpoint", "status": "failed", "operation": label}
            self.assertNotIn("operation", self.host.HostProbeFailure({"cases": [row]}).details[0])
            self.assertNotIn("operation", self.host.safe_probe_failures({"cases": [row]})[0])
        row = {"id": "v070_root_v6_delivery", "status": "failed", "operation": "test_observed_status"}
        self.assertNotIn("operation", self.host.HostProbeFailure({"cases": [row]}).details[0])
        self.assertNotIn("operation", self.host.safe_probe_failures({"cases": [row]})[0])

    def test_v070_failed_probe_diagnostic_drops_raw_tool_text(self):
        output = self.host.safe_probe_failures({"cases": [{
            "id": "v070_ordinary_test_and_checkpoint", "status": "failed",
            "error_code": "PROBE_ASSERTION_FAILED", "operation": "private path",
            "last_tool": {"name": "bash", "error_message": "secret or private path"},
        }]})
        self.assertEqual(output, [{"id": "v070_ordinary_test_and_checkpoint", "status": "failed",
                                   "error_code": "PROBE_ASSERTION_FAILED", "tool": "bash"}])

    def test_native_headless_probe_keeps_official_startup_and_disables_only_runner(self):
        patches, argv = self.host.native_probe_profile_options("headless")
        self.assertEqual(patches, [{"id": "headless-runner", "disabled": True}])
        self.assertEqual(argv, ["Context Guard isolated acceptance probe"])
        self.assertEqual(self.host.native_probe_profile_options("web"), ([], []))
        with self.assertRaises(ValueError):
            self.host.native_probe_profile_options("other")

    def test_probe_resolves_dependencies_from_real_pnpm_package_location(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "store" / "node_modules" / "@deepseek-ai" / "dsh"
            package.mkdir(parents=True)
            (package / "package.json").write_text('{"name":"@deepseek-ai/dsh"}')
            dependency = root / "store" / "node_modules" / "fixture-dependency"
            dependency.mkdir()
            (dependency / "index.js").write_text('module.exports = 42')
            link = root / "runtime" / "node_modules" / "@deepseek-ai" / "dsh"
            link.parent.mkdir(parents=True)
            directory_link(package, link)
            probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
            code = f"import {{ runtimeRequire }} from {json.dumps(probe)}; process.stdout.write(String(runtimeRequire(process.argv[1])('fixture-dependency')))"
            value = subprocess.check_output(["node", "--input-type=module", "-e", code, str(root / "runtime")], text=True)
            self.assertEqual(value, "42")

    def test_probe_starts_from_launcher_readiness_and_reports_initialization_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
            code = f"""
                import {{ apply, inject }} from {json.dumps(probe)};
                import {{ readFileSync }} from 'node:fs';
                import assert from 'node:assert/strict';
                let ready;
                const ctx = {{ effect: fn => fn(), appReady: {{ onReady: fn => {{ ready = fn; return () => {{}}; }} }} }};
                assert.ok(!inject.includes('tools'));
                apply(ctx, {{ runtimeRoot: process.argv[1], output: process.argv[1] + '/probe', nonce: 'fixture' }});
                assert.equal(typeof ready, 'function');
                await ready();
                const result = JSON.parse(readFileSync(process.argv[1] + '/probe.' + process.pid + '.json'));
                assert.equal(result.status, 'failed');
                assert.equal(result.cases[0].id, 'initialize_runtime');
                process.stdout.write('readiness_failure_recorded');
            """
            value = subprocess.check_output(["node", "--input-type=module", "-e", code, str(root)], text=True)
            self.assertEqual(value, "readiness_failure_recorded")

    def test_native_factory_mounts_the_standard_preset_before_use_and_on_resume(self):
        probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
        code = f"""
            import {{ createProbeAgent }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            const events = [];
            const agentCtx = {{}};
            const presets = {{ resolve: async id => ({{id}}), mount: async (ctx, id) => {{ assert.equal(ctx, agentCtx); assert.equal(id, 'standard'); events.push('mount'); }} }};
            const handle = {{ agent: {{ whenIdle: async () => events.push('idle') }} }};
            const ctx = {{ get: name => name === 'agentPresets' ? presets : undefined, agents: {{
                create: async options => {{ assert.equal(options.meta.agentPreset, 'standard'); await options.setup(agentCtx); events.push('create'); return handle; }},
                resume: async options => {{ assert.equal(options.resumeSessionId, 'fixture'); await options.setup(agentCtx); events.push('resume'); return handle; }}
            }} }};
            await createProbeAgent(ctx, 'fixture', '/work', false, 'web');
            await createProbeAgent(ctx, 'fixture', '/work', true, 'web');
            assert.deepEqual(events, ['mount', 'create', 'idle', 'mount', 'resume', 'idle']);
            process.stdout.write('preset_lifecycle_passed');
        """
        value = subprocess.check_output(["node", "--input-type=module", "-e", code], text=True)
        self.assertEqual(value, 'preset_lifecycle_passed')

    def test_native_factory_headless_empty_registry_uses_no_preset_on_create_and_resume(self):
        probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
        code = f"""
            import {{ createProbeAgent }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            for (const resume of [false, true]) {{
                const events = [];
                let listCalls = 0, resolveCalls = 0, mountCalls = 0;
                const agentCtx = {{}};
                const presets = {{
                    list: async () => {{ listCalls++; return []; }},
                    resolve: async () => {{ resolveCalls++; throw new Error('Unknown agent preset'); }},
                    mount: async () => {{ mountCalls++; }},
                }};
                const handle = {{ agent: {{ whenIdle: async () => events.push('idle') }} }};
                const ctx = {{ get: name => name === 'agentPresets' ? presets : undefined, agents: {{
                    create: async options => {{
                        assert.deepEqual(options.meta, {{ cwd: '/work' }});
                        assert.equal(options.setup, undefined);
                        events.push('create');
                        return handle;
                    }},
                    resume: async options => {{
                        assert.equal(options.resumeSessionId, 'fixture');
                        assert.equal(options.setup, undefined);
                        events.push('resume');
                        return handle;
                    }},
                }} }};
                await createProbeAgent(ctx, 'fixture', '/work', resume, 'headless');
                assert.equal(listCalls, 1);
                assert.equal(resolveCalls, 0);
                assert.equal(mountCalls, 0);
                assert.deepEqual(events, [resume ? 'resume' : 'create', 'idle']);
            }}
            process.stdout.write('headless_empty_lifecycle_passed');
        """
        value = subprocess.check_output(["node", "--input-type=module", "-e", code], text=True)
        self.assertEqual(value, 'headless_empty_lifecycle_passed')

    def test_native_factory_headless_nonempty_and_other_profiles_resolve_strictly(self):
        probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
        code = f"""
            import {{ createProbeAgent }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            for (const [profile, listed, expectList] of [['headless', [{{ id: 'standard' }}], 2], ['web', [], 0], ['desktop', [], 0]]) {{
                const events = [];
                let listCalls = 0, resolveCalls = 0, mountCalls = 0;
                const agentCtx = {{}};
                const presets = {{
                    list: async () => {{ listCalls++; return listed; }},
                    resolve: async id => {{ resolveCalls++; return {{ id }}; }},
                    mount: async (ctx, id) => {{
                        assert.equal(ctx, agentCtx);
                        assert.equal(id, 'standard');
                        mountCalls++;
                        events.push('mount');
                    }},
                }};
                const handle = {{ agent: {{ whenIdle: async () => events.push('idle') }} }};
                const ctx = {{ get: name => name === 'agentPresets' ? presets : undefined, agents: {{
                    create: async options => {{
                        assert.equal(options.meta.agentPreset, 'standard');
                        await options.setup(agentCtx);
                        events.push('create');
                        return handle;
                    }},
                    resume: async options => {{
                        assert.equal(options.resumeSessionId, 'fixture');
                        await options.setup(agentCtx);
                        events.push('resume');
                        return handle;
                    }},
                }} }};
                await createProbeAgent(ctx, 'fixture', '/work', false, profile);
                await createProbeAgent(ctx, 'fixture', '/work', true, profile);
                assert.equal(listCalls, expectList);
                assert.equal(resolveCalls, 2);
                assert.equal(mountCalls, 2);
                assert.deepEqual(events, ['mount', 'create', 'idle', 'mount', 'resume', 'idle']);
            }}
            process.stdout.write('strict_preset_profiles_passed');
        """
        value = subprocess.check_output(["node", "--input-type=module", "-e", code], text=True)
        self.assertEqual(value, 'strict_preset_profiles_passed')

    def test_native_factory_preset_list_and_resolve_errors_are_not_swallowed(self):
        probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
        code = f"""
            import {{ createProbeAgent }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            const makeCtx = (presets, calls) => ({{
                get: name => name === 'agentPresets' ? presets : undefined,
                agents: {{
                    create: async () => {{ calls.create++; throw new Error('unexpected create'); }},
                    resume: async () => {{ calls.create++; throw new Error('unexpected resume'); }},
                }},
            }});
            {{
                const calls = {{ create: 0, resolve: 0, mount: 0 }};
                const failure = new Error('list failed');
                const presets = {{
                    list: async () => {{ throw failure; }},
                    resolve: async () => {{ calls.resolve++; return {{ id: 'standard' }}; }},
                    mount: async () => {{ calls.mount++; }},
                }};
                await assert.rejects(createProbeAgent(makeCtx(presets, calls), 'fixture', '/work', false, 'headless'),
                    error => error === failure);
                assert.deepEqual(calls, {{ create: 0, resolve: 0, mount: 0 }});
            }}
            {{
                const calls = {{ create: 0, resolve: 0, mount: 0 }};
                const presets = {{
                    list: async () => undefined,
                    resolve: async () => {{ calls.resolve++; return {{ id: 'standard' }}; }},
                    mount: async () => {{ calls.mount++; }},
                }};
                await assert.rejects(createProbeAgent(makeCtx(presets, calls), 'fixture', '/work', false, 'headless'),
                    /agent preset registry list must be an array/);
                assert.deepEqual(calls, {{ create: 0, resolve: 0, mount: 0 }});
            }}
            for (const profile of ['headless', 'web', 'desktop']) {{
                const calls = {{ create: 0, resolve: 0, mount: 0 }};
                const failure = new Error('Unknown agent preset');
                const presets = {{
                    list: async () => profile === 'headless' ? [{{ id: 'standard' }}] : [],
                    resolve: async () => {{ calls.resolve++; throw failure; }},
                    mount: async () => {{ calls.mount++; }},
                }};
                await assert.rejects(createProbeAgent(makeCtx(presets, calls), 'fixture', '/work', false, profile),
                    error => error === failure);
                assert.equal(calls.resolve, 1);
                assert.equal(calls.mount, 0);
                assert.equal(calls.create, 0);
            }}
            process.stdout.write('preset_errors_propagated');
        """
        value = subprocess.check_output(["node", "--input-type=module", "-e", code], text=True)
        self.assertEqual(value, 'preset_errors_propagated')

    def test_native_probe_reads_folded_binding_details_with_snapshot(self):
        probe = SCRIPT.with_name("native_host_probe.mjs").resolve().as_uri()
        code = f"""
            import {{ readProbeItem }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            const item = {{ id: 'R003', binding_template: {{ evidence_ids: ['resolution', 'effect', 'state'] }} }};
            const text = JSON.stringify([item]);
            let calls = 0;
            const call = async (name, args) => {{
                assert.equal(name, 'context_guard_checkpoint');
                assert.equal(args.detail_id, 'detail-token');
                assert.equal(args.detail_offset, calls * 20);
                if (calls) assert.equal(args.detail_snapshot, 'same-snapshot');
                calls++;
                const end = Math.min(args.detail_offset + 20, text.length);
                return {{ detail_chunk: text.slice(args.detail_offset, end), snapshot: 'same-snapshot', next_detail_offset: end < text.length ? end : null }};
            }};
            assert.deepEqual(await readProbeItem(call, {{open_items: [{{id: item.id, omitted: true, detail_id: 'detail-token'}}]}}, item.id), item);
            assert.ok(calls > 1);
            assert.deepEqual(await readProbeItem(() => {{ throw Error('unexpected detail request'); }}, {{open_items: [item]}}, item.id), item);
            process.stdout.write('detail_roundtrip_passed');
        """
        value = subprocess.check_output(["node", "--input-type=module", "-e", code], text=True)
        self.assertEqual(value, 'detail_roundtrip_passed')

    def test_probe_overlay_uses_importable_file_urls_on_both_platforms(self):
        windows = self.host.native_probe_patch(PureWindowsPath(r'C:\native tests\中文#probe.mjs'), {"nonce": "fixture"})
        row = windows['insert'][0]
        self.assertEqual(row['name'], 'file:///C:/native%20tests/%E4%B8%AD%E6%96%87%23probe.mjs')
        self.assertEqual(row['config'], {"nonce": "fixture"})
        with tempfile.TemporaryDirectory() as directory:
            probe = Path(directory) / '中文 #probe.mjs'
            probe.write_text('export const result = "loaded";', encoding='utf-8')
            patch = self.host.native_probe_patch(probe.resolve(), {})
            value = subprocess.check_output(['node', '--input-type=module', '-e',
                'const patch = JSON.parse(process.argv[1]); const module = await import(patch.insert[0].name); process.stdout.write(module.result);',
                json.dumps(patch)], text=True)
            self.assertEqual(value, 'loaded')

    def test_restart_cleanup_discovers_only_exact_owned_patch_argv(self):
        cli, overlay = PurePosixPath('/runtime/dsh/bin.js'), PurePosixPath('/tmp/isolated profile/probe.yml')
        command = 'node /runtime/dsh/bin.js --profile web --patch "/tmp/isolated profile/probe.yml"'
        self.assertTrue(self.host.owns_host_command(command, cli, overlay))
        self.assertFalse(self.host.owns_host_command(command + '.other', cli, overlay))
        self.assertFalse(self.host.owns_host_command(command.replace('--patch', '--other'), cli, overlay))
        self.assertFalse(self.host.owns_host_command(command.replace('/runtime/dsh/bin.js', '/other/bin.js'), cli, overlay))
        windows_cli, windows_overlay = PureWindowsPath(r'C:\Runtime\bin.js'), PureWindowsPath(r'C:\Temp\probe root\probe.yml')
        self.assertTrue(self.host.owns_host_command('node "C:\\Runtime\\bin.js" --patch "C:\\Temp\\probe root\\probe.yml"', windows_cli, windows_overlay, True))
        process_rows = f'101 {command}\n102 node /runtime/dsh/bin.js --patch /tmp/other.yml\n'
        with mock.patch.object(self.host.platform, 'system', return_value='Darwin'), mock.patch.object(self.host.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, process_rows)):
            self.assertEqual(self.host.discover_owned_hosts(cli, [overlay]), {101: overlay})

    def test_restart_probe_requires_persisted_resume_without_repeating_update(self):
        receipt = {"schema": "dsh-native-host-probe/v1", "nonce": "nonce", "driver_sha256": "a" * 64,
                   "mode": "restart", "status": "passed", "pid": 100, "real_model_request": False,
                   "cases": [{"id": "persisted_restart_resume", "status": "passed"}]}
        self.assertTrue(self.host.validate_probe(receipt, "nonce", "a" * 64, restart=True))
        self.assertFalse(self.host.validate_probe(receipt, "nonce", "a" * 64))
        self.assertFalse(self.host.validate_probe({**receipt, "cases": []}, "nonce", "a" * 64, restart=True))

    def test_failed_portable_gate_never_starts_a_host(self):
        result = {"status": "failed", "gates": []}
        with mock.patch.object(self.host.tempfile, "mkdtemp") as create:
            actual = self.host.host_acceptance(None, Path("."), Path("artifact.tgz"), "a" * 64, Path("runtime"), result)
        self.assertEqual(actual["status"], "failed")
        create.assert_not_called()



class StartupDrillTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location("native_startup", SCRIPT.with_name("native_startup.py"))
        assert spec and spec.loader
        cls.startup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.startup)

    def test_startup_preflight_checks_inputs_only_and_keeps_artifact_modes_separate(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "startup.json"
            args = ["--startup", "headless", "--headless-cohort", "core", "--runtime-root", folder,
                    "--output", str(output), "--source-commit", "a" * 40, "--repo-root", str(SCRIPT.parents[1])]
            with mock.patch.object(NATIVE, "verify_exact_source") as verify, \
                    mock.patch.object(NATIVE, "portable_acceptance") as package, \
                    mock.patch.object(self.startup, "preflight_startup_inputs", return_value="0.3.0-rc.5") as inputs, \
                    mock.patch.object(NATIVE.importlib.util, "module_from_spec", return_value=self.startup), \
                    mock.patch.object(NATIVE.importlib.util, "spec_from_file_location") as spec, \
                    mock.patch.object(self.startup, "startup_command") as start, \
                    contextlib.redirect_stdout(io.StringIO()) as stdout:
                self.assertEqual(NATIVE.main([*args, "--preflight"]), 0)
                verify.assert_called_once()
                inputs.assert_called_once()
                start.assert_not_called()
                package.assert_not_called()
                self.assertIn("startup_not_run", stdout.getvalue())
                self.assertFalse(output.exists())
            for extra in (["--startup", "desktop"], ["--gate-profile", "portable_artifact"],
                          ["--transfer-receipt", str(output)], ["--recover-transfer"], ["--t06"],
                          ["--artifact", "stale.tgz"], ["--artifact-sha256", "f" * 64],
                          ["--target-headless-profile", folder], ["--web-market-version", "none"],
                          ["--desktop-cohort", "other"]):
                with self.subTest(extra=extra), contextlib.redirect_stderr(io.StringIO()), \
                        self.assertRaises(SystemExit):
                    NATIVE.main(args + extra)
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                NATIVE.main(args[2:])
            self.assertFalse(output.exists())

    def test_startup_probe_and_desktop_driver_strict_validation(self):
        module = self.startup
        nonce, digest, pid = "ab" * 12, "c" * 64, 4242
        probe = {"schema": module.PROBE_SCHEMA, "nonce": nonce, "pid": pid, "mode": "headless",
                 "profile": "headless", "status": "passed", "real_model_request": False,
                 "cleanup": "passed", "error_code": None, "driver_sha256": digest}
        self.assertTrue(module.validate_startup_probe(probe, nonce, pid, "headless", digest))
        for change in ({"nonce": "cd" * 12}, {"pid": pid + 1}, {"pid": True},
                       {"mode": "desktop"}, {"profile": "desktop"}, {"schema": "wrong"},
                       {"status": "failed"}, {"cleanup": "failed"}, {"error_code": "STARTUP_FAILED"},
                       {"real_model_request": True}, {"driver_sha256": "d" * 64}, {"extra": 1}):
            with self.subTest(change=change):
                self.assertFalse(module.validate_startup_probe({**probe, **change}, nonce, pid, "headless", digest))
        driver = {"schema": module.DRIVER_SCHEMA, "ready": True, "fatal": False,
                  "shutdown_acknowledged": True, "exit_code": 0, "signal": None, "pid": 9001}
        self.assertTrue(module.validate_desktop_driver(driver, 9000))
        for change in ({"ready": False}, {"fatal": True}, {"shutdown_acknowledged": False},
                       {"exit_code": 1}, {"signal": "SIGTERM"}, {"pid": 9000},
                       {"pid": 0}, {"schema": "wrong"}, {"extra": 1}):
            with self.subTest(change=change):
                self.assertFalse(module.validate_desktop_driver({**driver, **change}, 9000))

    def test_startup_probe_uses_real_create_probe_agent_idle_and_cleanup(self):
        probe = SCRIPT.with_name("native_startup_probe.mjs").resolve().as_uri()
        code = f"""
            import {{ apply }} from {json.dumps(probe)};
            import assert from 'node:assert/strict';
            import {{ existsSync, mkdirSync, readFileSync }} from 'node:fs';
            const root = process.argv[1];
            const nonce = 'ab'.repeat(12), digest = 'c'.repeat(64);
            const make = (mode, behavior) => {{
                const calls = [];
                let ready, exitCode = null, context;
                const handle = {{
                    agent: {{ whenIdle: async () => {{ calls.push('idle'); if (behavior === 'idle-fail') {{ const e = new Error('private'); e.code = 'PRESET_FAILED'; throw e; }} }} }},
                    dispose: async () => {{ calls.push('dispose'); if (behavior === 'dispose-fail') throw new Error('private cleanup'); }},
                }};
                const presets = {{ list: async () => {{ calls.push('list'); return []; }},
                    resolve: async () => {{ throw new Error('must not resolve'); }},
                    mount: async () => {{ throw new Error('must not mount'); }} }};
                context = {{
                    effect: fn => fn(),
                    appReady: {{ onReady: fn => {{ ready = fn; return () => {{}}; }} }},
                    get: name => name === 'agentPresets' ? (mode === 'headless' ? presets : undefined)
                        : name === 'appExit' ? code => {{ exitCode = code; }} : undefined,
                    agents: {{ create: async options => {{
                        assert.equal('agentPreset' in options.meta, false);
                        calls.push('create');
                        if (behavior === 'create-fail') {{ const e = new Error('private'); e.code = 'AGENT_FAILED'; throw e; }}
                        return handle;
                    }} }},
                }};
                const output = root + '/' + mode + '-' + behavior + '.probe';
                mkdirSync(root, {{ recursive: true }});
                apply(context, {{ nonce, mode, profile: mode, workRoot: root, output, driverSha256: digest }});
                return {{ ready, output, calls, exit: () => exitCode }};
            }};
            let h = make('headless', 'pass');
            await h.ready();
            const receipt = JSON.parse(readFileSync(h.output + '.' + process.pid + '.json', 'utf8'));
            assert.equal(receipt.schema, 'dsh-native-startup-probe/v1');
            assert.equal(receipt.status, 'passed');
            assert.equal(receipt.cleanup, 'passed');
            assert.equal(receipt.real_model_request, false);
            assert.equal(receipt.pid, process.pid);
            assert.equal(receipt.nonce, nonce);
            assert.equal(h.exit(), 0);
            assert.deepEqual(h.calls, ['list', 'create', 'idle', 'dispose']);
            h = make('headless', 'create-fail');
            await h.ready();
            let failed = JSON.parse(readFileSync(h.output + '.' + process.pid + '.json', 'utf8'));
            assert.equal(failed.status, 'failed');
            assert.equal(failed.error_code, 'STARTUP_PROBE_FAILED');
            assert.equal(failed.cleanup, 'passed');
            assert.equal(h.exit(), 1);
            h = make('headless', 'dispose-fail');
            await h.ready();
            failed = JSON.parse(readFileSync(h.output + '.' + process.pid + '.json', 'utf8'));
            assert.equal(failed.status, 'failed');
            assert.equal(failed.error_code, 'STARTUP_CLEANUP_FAILED');
            assert.equal(failed.cleanup, 'failed');
            h = make('desktop', 'pass');
            await h.ready();
            assert.equal(h.exit(), null);
            assert.equal(existsSync(h.output + '.' + process.pid + '.json'), true);
            process.stdout.write('startup_probe_paths_passed');
        """
        with tempfile.TemporaryDirectory() as directory:
            value = subprocess.check_output(
                ["node", "--input-type=module", "-e", code, directory], text=True)
        self.assertEqual(value, "startup_probe_paths_passed")

    def test_startup_session_and_host_lifecycle(self):
        module = self.startup
        for mode in ("headless", "desktop"):
            cases = ["pass", "timeout", "missing", "wrong-pid", "failed-dispose", "bad-exit", "bad-nonce"]
            if mode == "desktop":
                cases += ["no-ready", "no-shutdown", "lost-driver", "listener"]
            for case in cases:
                with self.subTest(mode=mode, case=case), tempfile.TemporaryDirectory() as folder:
                    owned = Path(folder) / "host"
                    owned.mkdir()
                    process = mock.Mock(pid=1234)
                    process.poll.return_value = 0
                    slot = mock.Mock(side_effect=[None, OSError("private") if case == "listener" else None])

                    def launch(argv, **kwargs):
                        self.assertEqual(kwargs["env"]["DSH_HOME"], str(owned / "dsh"))
                        self.assertNotIn("OPENAI_API_KEY", kwargs["env"])
                        patch = json.loads((owned / "startup.patch.json").read_text(encoding="utf-8"))
                        pid = process.pid
                        if mode == "headless":
                            self.assertEqual(argv[2:5], ["--profile", "headless", "--patch"])
                            self.assertIn({"id": "headless-runner", "disabled": True}, patch)
                            self.assertIn({"id": "goal-round-driver", "disabled": True}, patch)
                            patch = patch[0]
                        else:
                            self.assertEqual(argv[2], "host")
                            pid += 1
                            driver = dict(schema=module.DRIVER_SCHEMA, pid=pid, fatal=False, ready=case != "no-ready",
                                          shutdown_acknowledged=case != "no-shutdown", exit_code=0, signal=None)
                            if case != "lost-driver":
                                (owned / "desktop.driver.json").write_text(json.dumps(driver), encoding="utf-8")
                        config = patch["insert"][0]["config"]
                        self.assertEqual(config["profile"], mode)
                        receipt = dict(schema=module.PROBE_SCHEMA, pid=pid, profile=mode, mode=mode,
                                       status="passed", nonce=config["nonce"] if case != "bad-nonce" else "invalid",
                                       real_model_request=False, driver_sha256=config["driverSha256"],
                                       cleanup="failed" if case == "failed-dispose" else "passed", error_code=None)
                        if case != "missing":
                            Path(f"{config['output']}.{pid + (case == 'wrong-pid')}.json").write_text(
                                json.dumps(receipt), encoding="utf-8")
                        process.wait.return_value = int(case == "bad-exit")
                        if case == "timeout":
                            process.wait.side_effect = subprocess.TimeoutExpired("private", 1)
                        return process

                    with mock.patch.object(module, "preflight_startup_inputs", return_value="0.3.0-rc.5"), \
                            mock.patch.object(module.host, "host_temporary_root", return_value=owned), \
                            mock.patch.object(module.host, "discover_owned_hosts", return_value={}), \
                            mock.patch.object(module.desktop, "assert_slot_available", slot), \
                            mock.patch.object(module.desktop, "carrier", return_value=Path("test")), \
                            mock.patch.object(module.host, "run_host_command") as helper, \
                            mock.patch.object(module.subprocess, "Popen", side_effect=launch):
                        result = module.rehearse(SCRIPT.parents[1], Path(folder), mode, "cohort", "a" * 40)
                    if mode == "desktop":
                        self.assertEqual([c.args[5] for c in helper.call_args_list], ["init", "startup-probe"])
                    self.assertIs(result["full_acceptance"], False)
                    self.assertNotIn(folder, json.dumps(result))
                    self.assertNotIn("private", json.dumps(result))
                    self.assertEqual(result["status"], "passed" if case == "pass" else "failed", result)
                    retained = case in ("timeout", "missing", "failed-dispose", "lost-driver", "no-shutdown", "listener")
                    self.assertEqual(owned.exists(), retained, result)
                    self.assertEqual(result["cleanup"]["status"], "failed" if retained else "passed")

    def test_startup_preflight_rejects_unqualified_platform_and_goal_version(self):
        module = self.startup
        for platforms, versions in ((["windows"], ["v"]), (["posix"], ["other"])):
            row = {"acceptedPlatforms": platforms, "supportedGoalVersions": versions}
            with mock.patch.object(module.platform, "system", return_value="Darwin"), \
                    mock.patch.object(module.host, "preflight_host_inputs",
                                      return_value=({"version": "v"}, {"headless": row})), \
                    self.assertRaises(RuntimeError):
                module.preflight_startup_inputs(SCRIPT.parents[1], Path("runtime"), "headless", "id")


if __name__ == "__main__":
    unittest.main()
