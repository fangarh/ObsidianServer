#!/usr/bin/env bash
set -euo pipefail

checkout=${1:?Set the local ast-grep agent-skill checkout}
container=${2:?Set the Hermes container name}
revision=0613dc7f82bbfb3b557380b54726b92f73358460
[[ $# == 2 && $(git -C "$checkout" cat-file -t "$revision") == commit ]]

git -C "$checkout" archive "$revision" -- \
  ast-grep/skills/ast-grep/SKILL.md \
  ast-grep/skills/ast-grep/references/rule_reference.md \
  ast-grep/skills/outline/SKILL.md |
  docker exec -i --user 10000:10000 -e HERMES_HOME=/opt/data "$container" \
    /opt/hermes/.venv/bin/python -c '
from pathlib import Path
import sys
import tarfile

catalog = Path("/opt/data/skills")
prefix = "ast-grep/skills/"
mapping = {
    "ast-grep/SKILL.md": "ast-grep/SKILL.md",
    "ast-grep/references/rule_reference.md": "ast-grep/references/rule_reference.md",
    "outline/SKILL.md": "ast-grep-outline/SKILL.md",
}
prepared = {}
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as bundle:
    for member in bundle:
        relative = member.name.removeprefix(prefix)
        if relative not in mapping:
            continue
        if not member.isfile() or not 0 < member.size <= 1_000_000:
            raise RuntimeError(f"Unexpected skill file {member.name}")
        target = catalog / mapping[relative]
        content = bundle.extractfile(member).read()
        if target.is_symlink() or not target.resolve().is_relative_to(catalog.resolve()):
            raise RuntimeError(f"Unexpected destination {target}")
        if target.exists() and target.read_bytes() != content:
            raise RuntimeError(f"Existing skill differs at {target}")
        prepared[target] = content

if len(prepared) != len(mapping):
    raise RuntimeError("The pinned skill bundle is incomplete")
for path, content in prepared.items():
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        with path.open("xb") as stream:
            stream.write(content)

from agent.skill_commands import build_preloaded_skills_prompt

for name in ("ast-grep", "ast-grep-outline"):
    prompt, loaded, missing = build_preloaded_skills_prompt([name])
    if not prompt or loaded != [name] or missing:
        raise RuntimeError(f"Hermes did not load {name}")
    print(f"Hermes loaded {name}")
'
