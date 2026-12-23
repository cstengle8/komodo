#!/usr/bin/env python3
"""Print the Rust version Mozilla builds this Firefox's Windows release with."""
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    jobs = yaml.safe_load(f)
for name, job in jobs.items():
    run = job.get("run", {})
    alias = run.get("toolchain-alias")
    if isinstance(alias, dict):
        alias = alias.get("by-project", {}).get("default")
    if alias == "linux64-rust-windows":
        args = run["arguments"]
        print(args[args.index("--channel") + 1])
        break
else:
    sys.exit("Couldn't tell which Rust version Mozilla uses")
