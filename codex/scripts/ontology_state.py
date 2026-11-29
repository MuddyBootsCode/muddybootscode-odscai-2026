"""Where the Codex adapter keeps checker state in a target project.

State must stay out of the project's .codex/ folder. Once a linked Git worktree
has a .codex folder, even an empty one, Codex 0.159 also loads the main checkout's
.codex/hooks.json there, and those hooks can end the turn before any model request.
"""
from __future__ import annotations

import json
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
    # Another hook or the observer may be moving the same files: a source that
    # disappears mid-move was taken by that process, not lost.
    for name in NAMES:
        old = folder / name
        new = destination / name
        try:
            if old.is_dir() and new.is_dir():
                # Evidence files are named <time>-<uuid> and the newest record wins,
                # so merging the folders keeps each rule's latest result.
                for item in old.iterdir():
                    if not (new / item.name).exists():
                        item.rename(new / item.name)
                if any(old.iterdir()):
                    old.rename(destination / f"{name}.earlier-{os.getpid()}")
                else:
                    old.rmdir()
            elif old.exists():
                old.rename(destination / f"{name}.earlier-{os.getpid()}" if new.exists() else new)
        except FileNotFoundError:
            pass
    # Every step below runs on each call, so a move interrupted part way is finished by the next one.
    # An empty .codex is the condition this module exists to avoid, whoever left it.
    try:
        if folder.is_dir() and not any(folder.iterdir()):
            folder.rmdir()
    except OSError:
        pass
    _repoint_logs(folder / NAMES[1], destination / NAMES[1])


def _repoint_logs(old: Path, new: Path) -> None:
    """Evidence records hold absolute log paths; point the ones from the old folder at the moved logs."""
    if not new.is_dir():
        return
    old = old.resolve()
    for path in new.glob("*.json"):
        try:
            record = json.loads(path.read_text())
            log = Path(record["output"])
        except (OSError, ValueError, TypeError, KeyError):
            continue  # The checker reports a malformed record itself.
        if log.parent.resolve() == old and (new / log.name).is_file():
            record["output"] = str((new / log.name).resolve())
            temporary = path.with_suffix(f".{os.getpid()}.tmp")
            temporary.write_text(json.dumps(record) + "\n")
            temporary.replace(path)
