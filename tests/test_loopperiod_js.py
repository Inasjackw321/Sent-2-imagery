"""Run the area loop period picker's tests alongside the Python ones.

Same reason as the other JavaScript wrappers here: a suite that needs
remembering to run is a suite that quietly stops being run.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SUITE = Path(__file__).with_name("loopperiod.test.mjs")


@pytest.mark.skipif(shutil.which("node") is None,
                    reason="node is not installed; the picker's tests need it")
def test_loop_period_picker() -> None:
    done = subprocess.run(
        ["node", "--test", str(SUITE)],
        cwd=ROOT, capture_output=True, text=True, timeout=300,
    )
    assert done.returncode == 0, done.stdout + done.stderr
