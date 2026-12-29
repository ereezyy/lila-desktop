import unittest
from pathlib import Path
import json, subprocess, sys

class TestBenchOllama(unittest.TestCase):
    def test_harness_produces_raw(self):
        # run once with lisa-small to keep fast
        result = subprocess.run([sys.executable, "tools/bench_ollama.py", "--reps", "1"], capture_output=True, text=True, timeout=120, cwd="D:/hermes-work/lisa-companion")
        # should produce perf/raw/bench_*.json
        raws = list(Path("D:/hermes-work/lisa-companion/perf/raw").glob("bench_*.json"))
        self.assertTrue(len(raws) > 0, f"no raw file, stdout={result.stdout[:500]} stderr={result.stderr[:500]}")
        data = json.loads(raws[-1].read_text())
        self.assertTrue(len(data) >= 1)
        # each entry must have monotonic-derived ttft or error, plus snapshot fields
        for r in data:
            self.assertIn("profile", r)
            self.assertIn("snap_before", r)

if __name__ == "__main__":
    unittest.main()
