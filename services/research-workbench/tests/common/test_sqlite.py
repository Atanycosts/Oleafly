"""SQLite file URIs retain paths and enforce their requested access mode."""

import sqlite3
from pathlib import PureWindowsPath

import pytest

from research_file_workbench.common.sqlite import (
    journal_committed,
    journal_transaction,
    sqlite_file_uri,
    track_journal_commits,
)


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        (
            PureWindowsPath(r"C:\Library\worlds.sqlite3"),
            "file:///C:/Library/worlds.sqlite3?mode=ro",
        ),
        (
            PureWindowsPath(r"\\?\C:\Library\worlds.sqlite3"),
            "file:///C:/Library/worlds.sqlite3?mode=ro",
        ),
        (
            PureWindowsPath(r"\\?\UNC\server\share\worlds.sqlite3"),
            "file://server/share/worlds.sqlite3?mode=ro",
        ),
    ],
)
def test_sqlite_file_uri_normalizes_windows_paths_without_verbatim_authority(path, expected):
    assert sqlite_file_uri(path, "ro") == expected


def test_sqlite_file_uri_encodes_a_path_question_mark_before_the_mode_query():
    path = PureWindowsPath(r"\\?\C:\Library\world?draft.sqlite3")
    assert sqlite_file_uri(path, "ro") == "file:///C:/Library/world%3Fdraft.sqlite3?mode=ro"


def test_sqlite_readonly_uri_rejects_writes(tmp_path):
    database = tmp_path / "worlds.sqlite3"
    database.touch()
    with sqlite3.connect(sqlite_file_uri(database, "rw"), uri=True) as connection:
        connection.execute("CREATE TABLE retained (value TEXT NOT NULL)")
        connection.execute("INSERT INTO retained VALUES ('kept')")

    with sqlite3.connect(sqlite_file_uri(database, "ro"), uri=True) as connection:
        assert connection.execute("SELECT value FROM retained").fetchone() == ("kept",)
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            connection.execute("INSERT INTO retained VALUES ('rejected')")


def test_journal_receipt_follows_commit_and_does_not_leak_between_requests():
    connection = sqlite3.connect(":memory:")
    try:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("CREATE TABLE world (id INTEGER PRIMARY KEY)")
        connection.execute(
            "CREATE TABLE rule (world_id INTEGER REFERENCES world(id) "
            "DEFERRABLE INITIALLY DEFERRED)"
        )
        with track_journal_commits():
            with pytest.raises(sqlite3.IntegrityError), journal_transaction(connection):
                connection.execute("INSERT INTO rule VALUES (1)")
                assert not journal_committed()
            assert not journal_committed()
            assert connection.execute("SELECT COUNT(*) FROM rule").fetchone() == (0,)
            with journal_transaction(connection):
                connection.execute("INSERT INTO world VALUES (1)")
                assert not journal_committed()
            assert journal_committed()
        with track_journal_commits():
            with journal_transaction(connection):
                connection.execute("INSERT OR IGNORE INTO world VALUES (1)")
            assert not journal_committed()
        assert not journal_committed()
    finally:
        connection.close()
