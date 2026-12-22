"""Reject local Cargo dependencies between the ADE and terminal, in either direction."""
import json
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
terminal = root / "rustcode/tui"
metadata = json.loads(subprocess.check_output(
    ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"], cwd=root
))
packages = metadata["packages"]
errors = []
for package in packages:
    directory = Path(package["manifest_path"]).resolve().parent
    inside = directory.is_relative_to(terminal)
    for dependency in package["dependencies"]:
        if path := dependency.get("path"):
            target = Path(path).resolve()
            if inside != target.is_relative_to(terminal):
                errors.append(f"{package['name']} -> {dependency['name']} at {target}")
    for target in package["targets"]:
        if inside != Path(target["src_path"]).resolve().is_relative_to(terminal):
            errors.append(f"{package['name']} uses {target['src_path']}")
if errors:
    raise SystemExit("Terminal boundary crossed:\n" + "\n".join(errors))
print(f"Checked {len(packages)} workspace packages for terminal dependencies")
