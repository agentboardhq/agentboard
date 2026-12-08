import copy
import subprocess
import tempfile
import unittest
from pathlib import Path
from ci_scope import ALL_JOBS, FAST_JOBS, classify, select, verify_gate
from check_secret_report import FIXTURE, verify


class ScopeGuarantees(unittest.TestCase):
    def tearDown(self):
        print(f"Verified: {self._testMethodName}")

    def test_docs_skip_runtime_but_mixed_backend_never_does(self):
        self.assertFalse(classify(["README.md", "agent-board/docs/setup.md"])["code"])
        self.assertTrue(classify(["README.md", "agent-board/src/AgentBoard.Api/Auth.cs"])["api"])

    def test_only_ui_source_skips_api_and_build_dependencies_run_full(self):
        self.assertEqual((classify(["agent-board/src/agent-board-web/src/App.tsx"])["code"], classify(["agent-board/src/agent-board-web/src/App.tsx"])["api"]), (True, False))
        for path in ("agent-board/src/agent-board-web/package-lock.json", ".github/workflows/ci.yml", ".github/scripts/ci_scope.py", "agent-board/integrations/mcp/server.mjs", "agent-board/Dockerfile", "unknown.txt", "agent-board/docs/example.py"):
            with self.subTest(path=path):
                self.assertTrue(classify([path])["api"])

    def test_full_and_empty_comparisons_never_skip(self):
        self.assertTrue(classify(["README.md"], full=True)["api"])
        self.assertTrue(classify([])["api"])
        self.assertTrue(select("full", "")[0]["api"])

    def test_untrusted_or_missing_base_is_rejected(self):
        for value in ("", "HEAD~1", "main", "--help", "a" * 39, "a" * 40 + "\n"):
            with self.assertRaises(ValueError):
                select("changes", value)

    def test_real_git_rename_deletion_and_unavailable_baseline_fail_closed(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, stderr=subprocess.DEVNULL).decode().strip()
            git("init"); git("config", "user.name", "CI fixture"); git("config", "user.email", "fixture@example.invalid")
            (root / "sensitive.py").write_text("synthetic")
            git("add", "sensitive.py"); git("commit", "-m", "baseline")
            base = git("rev-parse", "HEAD")
            git("mv", "sensitive.py", "README.md"); git("commit", "-m", "rename")
            result, paths = select("changes", base, root)
            self.assertTrue(result["api"])
            self.assertEqual(set(paths), {"sensitive.py", "README.md"})
            self.assertTrue(select("changes", "f" * 40, root)[0]["api"])

    def fixture(self, code, api):
        required = {"content-checks", "release-tooling"}
        if code: required.update(FAST_JOBS)
        if api: required.update(("api-tests", "rate-limits"))
        return {"scope": {"result": "success", "outputs": {"code": str(code).lower(), "api": str(api).lower()}}, **{job: {"result": "success" if job in required else "skipped"} for job in ALL_JOBS}}

    def test_gate_accepts_only_expected_success_and_skip_combinations(self):
        for code, api in ((False, False), (True, False), (True, True)):
            needs = self.fixture(code, api)
            verify_gate(needs)
            for job in needs:
                for result in ("failure", "cancelled", "skipped", "success", None):
                    if result == needs[job]["result"]: continue
                    changed = copy.deepcopy(needs); changed[job]["result"] = result
                    with self.subTest(scope=(code, api), job=job, result=result), self.assertRaises(ValueError):
                        verify_gate(changed)
                changed = copy.deepcopy(needs); del changed[job]
                with self.assertRaises(ValueError): verify_gate(changed)

    def test_gate_rejects_missing_or_inconsistent_classification(self):
        for outputs in ({}, {"code": "false", "api": "true"}, {"code": "yes", "api": "false"}):
            needs = self.fixture(False, False); needs["scope"]["outputs"] = outputs
            with self.assertRaises(ValueError): verify_gate(needs)

    def test_secret_exception_is_specific_and_not_a_path_allowlist(self):
        root = Path(__file__).resolve().parents[2]
        finding = {"File": "/source/" + FIXTURE, "RuleID": "private-key", "StartLine": 79, "EndLine": 82}
        verify([finding], root)
        for changed in ({**finding, "File": "/source/README.md"}, {**finding, "RuleID": "generic-api-key"}, {**finding, "StartLine": 90}):
            with self.assertRaises(ValueError): verify([changed], root)
        with self.assertRaises(ValueError): verify([finding, finding], root)
        with self.assertRaises(ValueError): verify({}, root)
        with tempfile.TemporaryDirectory() as temp:
            altered = Path(temp) / FIXTURE; altered.parent.mkdir(parents=True)
            altered.write_bytes((root / FIXTURE).read_bytes() + b"changed")
            with self.assertRaises(ValueError): verify([finding], Path(temp))


if __name__ == "__main__":
    unittest.main()
