"""Where the Codex adapter keeps checker state in a target project.

State must stay out of the project's .codex/ folder. Once a linked Git worktree
has a .codex folder, even an empty one, Codex 0.159 also loads the main checkout's
.codex/hooks.json there, and those hooks can end the turn before any model request.
"""
from __future__ import annotations

import os
from pathlib import Path

NAMES = ("ontology-state.jsonl", "ontology-state.evidence")


def default_state(root: Path) -> Path:
    return root / ".local/ontology" / NAMES[0]


def prepare_default_state(root: Path) -> Path:
    """Create the ignored state folder and bring in state from an earlier plugin version."""
    state = default_state(root)
    state.parent.mkdir(parents=True, exist_ok=True)
    ignore = state.parent / ".gitignore"
    if not ignore.exists():
        ignore.write_text("*\n")
    _move_earlier_state(root / ".codex", state.parent)
    return state


def _move_earlier_state(folder: Path, destination: Path) -> None:
    moved = False
    for name in NAMES:
        old = folder / name
        if old.exists():
            new = destination / name
            if new.exists():
                new = destination / f"{name}.earlier-{os.getpid()}"
            old.rename(new)
            moved = True
    if moved and not any(folder.iterdir()):
        folder.rmdir()
