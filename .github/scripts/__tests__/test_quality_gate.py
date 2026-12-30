"""Exercise the real CI shell with a mocked package manager."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = ROOT / ".github/workflows/continuous-integration.yml"


class QualityGateTests(unittest.TestCase):
    def test_quality_checks_propagate_failures_and_wait_for_every_check(self):
        workflow = yaml.safe_load(WORKFLOW.read_text())
        steps = workflow["jobs"]["backend"]["steps"]
        check = next(step for step in steps if step.get("name") == "Run checks in parallel")
        self.assertNotIn("if", check)
        self.assertFalse(check.get("continue-on-error", False))
        self.assertFalse(workflow["jobs"]["backend"].get("continue-on-error", False))

        for failed_check in ("", "typecheck", "lint", "test"):
            with self.subTest(failed_check=failed_check or "all pass"):
                with tempfile.TemporaryDirectory(prefix="ci-quality-gate-") as directory:
                    directory = Path(directory)
                    log = directory / "completed"
                    pnpm = directory / "pnpm"
                    pnpm.write_text(
                        '#!/bin/bash\n'
                        'check="$1"\n'
                        'if [ "$check" = run ]; then check="$2"; fi\n'
                        'case "$check" in typecheck|lint|test) ;; *) exit 99 ;; esac\n'
                        'if [ "$check" != "$FAILED_CHECK" ]; then sleep 0.1; fi\n'
                        'printf "%s\\n" "$check" >> "$CHECK_LOG"\n'
                        'if [ "$check" = "$FAILED_CHECK" ]; then exit 42; fi\n'
                    )
                    pnpm.chmod(0o755)
                    result = subprocess.run(
                        ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", check["run"]],
                        cwd=directory,
                        env={
                            **os.environ,
                            "PATH": f"{directory}:{os.environ['PATH']}",
                            "FAILED_CHECK": failed_check,
                            "CHECK_LOG": str(log),
                        },
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertEqual(
                        result.returncode == 0,
                        not failed_check,
                        f"{failed_check or 'success'}: {result.stdout}\n{result.stderr}",
                    )
                    self.assertCountEqual(log.read_text().splitlines(), ["typecheck", "lint", "test"])


    def test_only_typecheck_gets_extra_heap_on_a_small_runner(self):
        workflow = yaml.safe_load(WORKFLOW.read_text())
        steps = workflow["jobs"]["backend"]["steps"]
        check = next(step for step in steps if step.get("name") == "Run checks in parallel")
        with tempfile.TemporaryDirectory(prefix="ci-heap-") as directory:
            wrapper = Path(directory) / "pnpm"
            wrapper.write_text(
                '#!/bin/bash\n'
                'check="${2:-$1}"\n'
                'node -p "require(\'node:v8\').getHeapStatistics().heap_size_limit" > "$check.heap"\n'
            )
            wrapper.chmod(0o755)
            subprocess.run(
                ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", check["run"]],
                cwd=directory,
                env={**os.environ, "PATH": f"{directory}:{os.environ['PATH']}",
                     "NODE_OPTIONS": "--max-old-space-size=2048"},
                check=True,
                timeout=10,
            )
            heaps = {file.stem: int(file.read_text()) for file in Path(directory).glob("*.heap")}
            self.assertGreaterEqual(heaps["typecheck"], 4096 * 1024**2)
            for name in ("lint", "test"):
                self.assertLess(heaps[name], 2304 * 1024**2)


if __name__ == "__main__":
    unittest.main()
