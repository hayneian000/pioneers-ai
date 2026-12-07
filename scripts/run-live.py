#!/usr/bin/env python3
"""Launch the Pioneers live runner with the OpenRouter credential.

Obtains the credential surrogate for custom.openrouter from authd and
passes it to the Node runner only as a transient environment variable of
the child process. The surrogate is never printed, never written to a
file, and never appears in any log. The real key is swapped in by the
egress proxy on approved requests to openrouter.ai only.

Usage: python3 scripts/run-live.py spike|game
"""
import os
import subprocess
import sys

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main() -> int:
    if len(sys.argv) != 2 or sys.argv[1] not in ("spike", "game"):
        print("Usage: python3 scripts/run-live.py spike|game", file=sys.stderr)
        return 2
    mode = sys.argv[1]

    # Harmless read first: show the key limit remaining before spending.
    key_info = subprocess.run(
        [sys.executable, os.path.expanduser("~/workspace/custom-connectors/custom.openrouter/bin/openrouter.py"), "key-info"],
        capture_output=True, text=True,
    )
    print(key_info.stdout, end="")
    if key_info.returncode != 0:
        print("key-info failed; not starting a live run.", file=sys.stderr)
        return 1

    entry = dynamic_credential_entry("custom.openrouter")
    env = dict(os.environ)
    env["OPENROUTER_API_KEY"] = str(entry["surrogate"]).strip()
    proc = subprocess.run(
        ["npx", "vite-node", "scripts/live-run.ts", f"--mode={mode}"],
        cwd=ROOT, env=env,
    )
    return proc.returncode


if __name__ == "__main__":
    raise SystemExit(main())
