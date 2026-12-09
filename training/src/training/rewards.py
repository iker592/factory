"""Check-based reward function: run repo checks (typecheck, lint, tests) on proposed patches."""

from __future__ import annotations

import re
import subprocess
import tempfile
from pathlib import Path

from training.types import RewardResult


class SandboxExecutor:
    """Execute checks in an isolated directory sandbox."""

    def __init__(self, repo_path: Path) -> None:
        """Initialize with a path to the target repository."""
        self.repo_path = repo_path

    def run_command(
        self, cmd: str, cwd: Path | None = None, timeout: int = 60
    ) -> tuple[int, str, str]:
        """
        Run a shell command and return (exit_code, stdout, stderr).

        Args:
            cmd: Command to run
            cwd: Working directory (defaults to repo_path)
            timeout: Timeout in seconds

        Returns:
            Tuple of (exit_code, stdout, stderr)
        """
        if cwd is None:
            cwd = self.repo_path

        try:
            result = subprocess.run(
                cmd,
                shell=True,
                check=False,
                cwd=cwd,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            return result.returncode, result.stdout, result.stderr
        except subprocess.TimeoutExpired:
            return 124, "", f"Command timed out after {timeout}s"
        except Exception as e:
            return 1, "", f"Command failed: {e}"

    def check_typecheck(self) -> tuple[bool, str]:
        """Run typecheck (mypy or tsc depending on repo)."""
        # Try TypeScript first
        if (self.repo_path / "tsconfig.json").exists():
            exit_code, stdout, stderr = self.run_command("npm run typecheck || npx tsc --noEmit")
            return exit_code == 0, stdout + stderr

        # Try Python mypy
        if (self.repo_path / "pyproject.toml").exists() or (self.repo_path / "setup.py").exists():
            exit_code, stdout, stderr = self.run_command("mypy .")
            return exit_code == 0, stdout + stderr

        # No typecheck configured
        return True, "No typecheck configured"

    def check_lint(self) -> tuple[bool, str]:
        """Run lint (eslint, ruff, etc)."""
        # Try eslint
        if (self.repo_path / "eslint.config.js").exists() or (
            self.repo_path / ".eslintrc.json"
        ).exists():
            exit_code, stdout, stderr = self.run_command("npm run lint || npx eslint .")
            return exit_code == 0, stdout + stderr

        # Try ruff
        pyproject = self.repo_path / "pyproject.toml"
        if pyproject.exists() and "ruff" in pyproject.read_text():
            exit_code, stdout, stderr = self.run_command("ruff check .")
            return exit_code == 0, stdout + stderr

        # No lint configured
        return True, "No lint configured"

    def check_tests(self) -> tuple[bool, float, str]:
        """
        Run tests and return (passed, pass_fraction, output).

        Returns:
            Tuple of (all_passed, pass_fraction, output)
        """
        # Try npm test
        if (self.repo_path / "package.json").exists():
            exit_code, stdout, stderr = self.run_command("npm test")
            output = stdout + stderr

            # Parse test results (simple heuristic)
            passed = exit_code == 0
            pass_fraction = 1.0 if passed else self._extract_test_fraction(output)

            return passed, pass_fraction, output

        # Try pytest
        pyproject = self.repo_path / "pyproject.toml"
        if pyproject.exists() and "pytest" in pyproject.read_text():
            exit_code, stdout, stderr = self.run_command("pytest -v")
            output = stdout + stderr

            passed = exit_code == 0
            pass_fraction = 1.0 if passed else self._extract_pytest_fraction(output)

            return passed, pass_fraction, output

        # No tests configured
        return True, 1.0, "No tests configured"

    def _extract_test_fraction(self, output: str) -> float:
        """Extract pass fraction from test output (generic)."""
        # Look for patterns like "5 passed, 2 failed"
        passed_match = re.search(r"(\d+)\s+passed", output, re.IGNORECASE)
        failed_match = re.search(r"(\d+)\s+failed", output, re.IGNORECASE)

        if passed_match:
            passed = int(passed_match.group(1))
            failed = int(failed_match.group(1)) if failed_match else 0
            total = passed + failed
            return passed / total if total > 0 else 0.0

        return 0.0

    def _extract_pytest_fraction(self, output: str) -> float:
        """Extract pass fraction from pytest output."""
        # Look for pytest summary: "5 passed, 2 failed in 1.23s"
        match = re.search(
            r"(\d+)\s+passed(?:,\s+(\d+)\s+failed)?", output, re.IGNORECASE | re.MULTILINE
        )
        if match:
            passed = int(match.group(1))
            failed = int(match.group(2)) if match.group(2) else 0
            total = passed + failed
            return passed / total if total > 0 else 0.0

        return 0.0


def compute_shaped_reward(
    typecheck_passed: bool,
    lint_passed: bool,
    tests_passed: bool,
    test_pass_fraction: float,
    code_length: int,
) -> float:
    """
    Compute shaped reward from check results.

    Reward function:
    - Typecheck pass: +1.0
    - Lint pass: +0.5
    - Tests: +2.0 * test_pass_fraction
    - Code length penalty: -0.0001 * length (encourage conciseness)

    Total range: -inf to ~3.5 for perfect solutions
    """
    reward = 0.0

    if typecheck_passed:
        reward += 1.0

    if lint_passed:
        reward += 0.5

    # Test reward scaled by pass fraction
    reward += 2.0 * test_pass_fraction

    # Small penalty for longer code (encourage conciseness)
    reward -= 0.0001 * code_length

    return reward


def run_checks_on_patch(
    repo_path: Path,
    patch: str,
    target_file: str,
) -> RewardResult:
    """
    Run checks on a proposed code patch in a sandbox.

    Args:
        repo_path: Path to repository
        patch: Proposed code change
        target_file: Target file to modify

    Returns:
        RewardResult with check outcomes and shaped reward
    """
    # Create a temporary copy of the repo
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_repo = Path(tmpdir) / "repo"

        # Copy repo to temp (simple approach; could use git worktree)
        import shutil

        shutil.copytree(repo_path, tmp_repo, symlinks=True)

        # Apply patch to target file
        target = tmp_repo / target_file
        if target.exists():
            target.write_text(patch)
        else:
            # Create new file
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(patch)

        # Run checks
        executor = SandboxExecutor(tmp_repo)

        typecheck_passed, typecheck_output = executor.check_typecheck()
        lint_passed, lint_output = executor.check_lint()
        tests_passed, test_pass_fraction, tests_output = executor.check_tests()

        # Compute shaped reward
        code_length = len(patch)
        total_score = compute_shaped_reward(
            typecheck_passed,
            lint_passed,
            tests_passed,
            test_pass_fraction,
            code_length,
        )

        return RewardResult(
            typecheck_passed=typecheck_passed,
            lint_passed=lint_passed,
            tests_passed=tests_passed,
            test_pass_fraction=test_pass_fraction,
            total_score=total_score,
            details={
                "typecheck_output": typecheck_output[:500],  # Truncate for storage
                "lint_output": lint_output[:500],
                "tests_output": tests_output[:1000],
                "code_length": code_length,
            },
        )


def batch_reward_function(
    completions: list[str],
    repo_paths: list[Path],
    target_files: list[str],
) -> list[float]:
    """
    GRPO-compatible batch reward function.

    Args:
        completions: List of model-generated code completions
        repo_paths: List of repository paths (one per completion)
        target_files: List of target files (one per completion)

    Returns:
        List of reward scores
    """
    rewards = []

    for completion, repo_path, target_file in zip(completions, repo_paths, target_files):
        try:
            result = run_checks_on_patch(repo_path, completion, target_file)
            rewards.append(result.total_score)
        except Exception as e:
            print(f"Error computing reward: {e}")
            rewards.append(-10.0)  # Heavy penalty for errors

    return rewards
