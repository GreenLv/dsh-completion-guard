"""Structural regressions for fast PR and exact-candidate workflows."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
EXTERNAL_USE = re.compile(r"^\s*(?:-\s*)?uses:\s+([^\s#]+)@([^\s#]+)", re.MULTILINE)
FULL_COMMIT = re.compile(r"^[0-9a-f]{40}$")


class WorkflowContractTests(unittest.TestCase):
    def test_candidate_matrix_is_independent_and_not_tag_or_pr_triggered(self) -> None:
        text = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertNotIn("strategy:", text)
        self.assertNotRegex(text, r"(?m)^\s*matrix:\s*$")
        self.assertNotIn("pull_request:", text)
        self.assertNotIn("tags:", text)
        self.assertEqual(text.count("uses: ./.github/workflows/ci-lane.yml"), 6)
        self.assertEqual(text.count("full_suite: true"), 1)
        self.assertEqual(text.count("full_suite: ${{ github.event_name == 'workflow_dispatch' || needs.classify.outputs.full_matrix != 'false' }}"), 5)
        self.assertIn("full_matrix: ${{ steps.select.outputs.full_matrix }}", text)
        self.assertEqual(text.count("pnpm run typecheck"), 1)
        self.assertEqual(text.count("pnpm run lint"), 1)
        self.assertEqual(text.count("pnpm run build"), 1)
        self.assertIn("if: always()", text)
        self.assertIn("python scripts/verify_required_jobs.py", text)

    def test_candidate_matrix_uses_minimum_node_and_verifies_node26(self) -> None:
        text = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertNotIn("24.9.0", text)
        for name in ("Ubuntu / Node 24.22.3", "macOS / Node 24.22.3", "Windows / Node 24.22.3",
                     "Ubuntu / Node 24.x", "macOS / Node 24.x", "Windows / Node 24.x"):
            self.assertIn(f"name: {name}", text)
        for version in ('node-version: "24.22.3"', 'node-version: "24"', 'node-version: "26.13.1"'):
            self.assertIn(version, text)
        self.assertIn("  node26_compatibility:", text)
        self.assertIn("name: Node 26.13.1 install and key behavior", text)
        self.assertIn("Run key behavior smoke", text)
        self.assertIn('NODE26_RESULT: ${{ needs.node26_compatibility.result }}', text)
        for job in ("ubuntu_node24223", "macos_node24223", "windows_node24223", "node26_compatibility"):
            self.assertIn(f'"{job}"', text)

    def test_short_lanes_keep_real_portability_checks(self) -> None:
        text = (ROOT / ".github" / "workflows" / "ci-lane.yml").read_text(encoding="utf-8")
        self.assertIn("if: ${{ !inputs.full_suite }}", text)
        for name in ("host-node-conditions.test.ts", "v030-host-lock.test.ts", "host-workdir-v070.test.ts",
                     "v081-windows-shape-certification.test.ts", "v083-parse-cache.test.ts",
                     "tests.native_cleanup_probe_test"):
            self.assertIn(name, text)

    def test_pr_gate_is_blocking_and_cancels_only_stale_prs(self) -> None:
        text = (ROOT / ".github" / "workflows" / "validation-shadow.yml").read_text(encoding="utf-8")
        self.assertIn("pull_request:", text)
        self.assertIn("cancel-in-progress: true", text)
        self.assertNotIn("continue-on-error", text)
        self.assertIn("name: PR validation required", text)
        self.assertIn("if: always()", text)
        self.assertIn('node-version: "24.22.3"', text)
        self.assertNotIn("24.9.0", text)
        self.assertIn('checkout_ref: ${{ github.event.pull_request.head.sha }}', text)
        self.assertIn('git show "$EVENT_BASE_SHA:scripts/select_validation.py"', text)
        self.assertIn('git show "$EVENT_BASE_SHA:validation-map.json"', text)
        self.assertIn('["classify","selected_validation","desktop_macos","desktop_windows"]', text)

    def test_candidate_classifies_with_base_policy_and_binds_lane_head(self) -> None:
        text = (ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        self.assertIn('git show "$control_sha:scripts/select_validation.py"', text)
        self.assertIn('git show "$control_sha:validation-map.json"', text)
        self.assertEqual(text.count('checkout_ref: ${{ github.sha }}'), 6)
        self.assertEqual(text.count("force_full: ${{ github.event_name == 'workflow_dispatch' }}"), 6)
        lane = (ROOT / '.github/workflows/ci-lane.yml').read_text(encoding='utf-8')
        self.assertIn('ref: ${{ inputs.checkout_ref }}', lane)
        self.assertIn('--frozen-lockfile --ignore-scripts', lane)
        self.assertIn('if: inputs.force_full || contains(inputs.validation_plan', lane)
        self.assertIn('"gates":["full_candidate"]', lane)

    def test_portable_windows_consumes_one_escrowed_artifact(self) -> None:
        text = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertIn("name: candidate-${{ github.sha }}", text)
        self.assertIn("actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093", text)
        self.assertIn("scripts/native_acceptance.py", text)
        self.assertIn("needs.static.outputs.artifact_sha256", text)
        self.assertIn("artifact-transfer-windows.json", text)
        self.assertIn("contains(needs.classify.outputs.invalidates, 'native_artifact')", text)

    def test_all_external_actions_are_pinned_to_full_commits(self) -> None:
        failures: list[str] = []
        for path in sorted((ROOT / ".github" / "workflows").glob("*.yml")):
            for action, ref in EXTERNAL_USE.findall(path.read_text(encoding="utf-8")):
                if not action.startswith("./") and not FULL_COMMIT.fullmatch(ref):
                    failures.append(f"{path.name}: {action}@{ref}")
        self.assertEqual(failures, [])

    def test_dependency_advisory_gate_is_a_required_fail_closed_job(self) -> None:
        text = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertIn("  dependency-scan:", text)
        self.assertIn("python scripts/audit_dependencies.py --repo-root .", text)
        # The gate is wired into BOTH required lists and the observed summary,
        # so a failed or missing scan fails the required job.
        for required_list in ('["classify","static","dependency-scan"',):
            self.assertIn(required_list, text)
        self.assertIn('"dependency-scan":"%s"', text)
        self.assertIn("DEPENDENCY_SCAN_RESULT: ${{ needs.dependency-scan.result }}", text)
        self.assertIn("tests/audit_dependencies_test.py", text)

    def test_portable_entrypoint_does_not_repeat_source_matrix(self) -> None:
        source = (ROOT / "scripts" / "native_acceptance.py").read_text(encoding="utf-8")
        for fragment in ("pnpm test", "pnpm run typecheck", "pnpm run lint", "vitest"):
            with self.subTest(fragment=fragment):
                self.assertNotIn(fragment, source)


if __name__ == "__main__":
    unittest.main()
