"""Shared SQLite file URI and journal commit handling."""

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path, PureWindowsPath
from typing import Literal

_journal_commit: ContextVar[bool | None] = ContextVar("journal_commit", default=None)


@contextmanager
def track_journal_commits() -> Iterator[None]:
    """Track commits belonging to one Workbench request, not concurrent requests."""
    token = _journal_commit.set(False)
    try:
        yield
    finally:
        _journal_commit.reset(token)


def journal_committed() -> bool:
    return _journal_commit.get() is True


def note_journal_commit() -> None:
    if _journal_commit.get() is not None:
        _journal_commit.set(True)


@contextmanager
def journal_transaction(connection: sqlite3.Connection) -> Iterator[None]:
    """Signal only a changed, successfully committed journal transaction."""
    before = connection.total_changes
    with connection:
        yield
    if connection.total_changes != before:
        note_journal_commit()


def sqlite_file_uri(path: Path | PureWindowsPath, mode: Literal["ro", "rw"]) -> str:
    """Serialize an existing database path as an unambiguous SQLite file URI."""
    resolved = path.resolve() if isinstance(path, Path) else path
    if isinstance(resolved, PureWindowsPath):
        value = str(resolved)
        verbatim = "\\\\?\\"
        extended_unc = f"{verbatim}UNC\\"
        if value.upper().startswith(extended_unc):
            resolved = PureWindowsPath(f"\\\\{value[len(extended_unc) :]}")
        elif value.startswith(verbatim):
            resolved = PureWindowsPath(value[len(verbatim) :])
    return f"{resolved.as_uri()}?mode={mode}"
