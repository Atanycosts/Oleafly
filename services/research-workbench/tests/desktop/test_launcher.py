"""Verify the desktop process contract using real pipes and local HTTP requests."""

import base64
import hmac
import json
import os
import stat
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from http.client import HTTPConnection
from io import BytesIO, StringIO
from pathlib import Path
from urllib.parse import urlparse

import pytest

from research_file_workbench.common.json_io import decode_json_object
from research_file_workbench.journals.store import DATABASE_NAME
from research_file_workbench.workbench import launcher
from research_file_workbench.workbench.instance import INSTANCE_DESCRIPTOR, INSTANCE_DIRECTORY
from research_file_workbench.workbench.launcher import run
from research_file_workbench.workbench.service import WorkbenchService

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]


def launch(root: Path, *arguments: str) -> subprocess.Popen[bytes]:
    environment = os.environ.copy()
    environment["PYTHONPATH"] = str(REPOSITORY_ROOT / "src")
    return subprocess.Popen(
        [
            sys.executable,
            "-u",
            "-m",
            "research_file_workbench.workbench.launcher",
            "--library-root",
            str(root),
            *arguments,
        ],
        cwd=root.parent,
        env=environment,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


@contextmanager
def launched_service(root: Path, *arguments: str):
    process = launch(root, *arguments)
    startup_deadline = threading.Timer(10, process.kill)
    startup_deadline.start()
    try:
        assert process.stdout is not None
        address = process.stdout.readline().decode("utf-8").strip()
        startup_deadline.cancel()
        yield process, address
    finally:
        startup_deadline.cancel()
        if process.stdin is not None:
            process.stdin.close()
            process.stdin = None
        try:
            process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate(timeout=5)
            raise


def request(address: str, method: str, path: str, *, token=None, body=None):
    parsed = urlparse(address)
    assert parsed.scheme == "http"
    assert parsed.hostname == "127.0.0.1"
    assert parsed.port is not None and parsed.port > 0
    connection = HTTPConnection(parsed.hostname, parsed.port, timeout=5)
    headers = {} if token is None else {"X-RFW-Token": token}
    if body is not None:
        headers["Content-Type"] = "application/json"
    connection.request(
        method, path, body=None if body is None else json.dumps(body), headers=headers
    )
    response = connection.getresponse()
    payload = response.read()
    connection.close()
    return response.status, decode_json_object(payload)


def session(address: str):
    status, payload = request(address, "GET", "/api/session")
    assert status == 200
    return payload


def test_service_reports_actual_address_and_stops_when_owner_pipe_closes(tmp_path: Path):
    root = tmp_path / "library"
    with launched_service(root) as (process, address):
        result = session(address)
        assert result["token"]
        assert result["asset_version"]
        assert (root / DATABASE_NAME).is_file()
        assert process.poll() is None
        assert process.stdin is not None
        process.stdin.close()
        process.stdin = None
        assert process.wait(timeout=5) == 0
    parsed = urlparse(address)
    connection = HTTPConnection(parsed.hostname, parsed.port, timeout=1)
    with pytest.raises(OSError):
        connection.connect()
    connection.close()


def test_service_processes_get_distinct_ports_and_sessions(tmp_path: Path):
    with (
        launched_service(tmp_path / "first") as (_, first),
        launched_service(tmp_path / "second") as (_, second),
    ):
        assert first != second
        assert session(first)["token"] != session(second)["token"]


def test_desktop_readiness_binds_library_and_process_without_external_stop(tmp_path: Path):
    root = tmp_path / "library"
    with launched_service(root, "--owner-ready-json") as (process, line):
        descriptor = decode_json_object(line)
        instance = descriptor["instance"]
        assert instance["owner"] == "desktop"
        assert instance["library_root"] == str(root.resolve())
        assert instance["pid"] == process.pid
        assert not (root / INSTANCE_DIRECTORY / INSTANCE_DESCRIPTOR).exists()
        status, _ = request(
            instance["address"],
            "POST",
            "/api/instance/stop",
            token=descriptor["token"],
            body={"instance_id": instance["instance_id"]},
        )
        assert status == 404
        assert process.poll() is None


@pytest.mark.skipif(os.name != "posix", reason="Independent descriptors use POSIX permissions")
def test_independent_readiness_proves_identity_and_outlives_the_owner_pipe(tmp_path: Path):
    root = tmp_path / "library"
    descriptor_path = root / INSTANCE_DIRECTORY / INSTANCE_DESCRIPTOR
    process = launch(root, "--independent")
    try:
        assert process.stdin is not None
        process.stdin.close()
        process.stdin = None
        deadline = time.monotonic() + 10
        while not descriptor_path.is_file() and time.monotonic() < deadline:
            assert process.poll() is None
            time.sleep(0.025)
        descriptor = decode_json_object(descriptor_path.read_bytes())
        instance = descriptor["instance"]
        token = descriptor["token"]
        assert instance["owner"] == "independent"
        assert instance["library_root"] == str(root.resolve())
        assert instance["pid"] == process.pid
        assert instance["library_inode"] == root.stat().st_ino
        assert instance["library_device"] == root.stat().st_dev
        assert stat.S_IMODE(descriptor_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(descriptor_path.parent.stat().st_mode) == 0o700
        address = instance["address"]
        challenge = "01" * 16
        status, proof = request(address, "GET", f"/api/instance?challenge={challenge}")
        assert status == 200
        assert proof["instance"] == instance
        contract = decode_json_object(
            (REPOSITORY_ROOT / "contracts/journals/world-contract.json").read_bytes()
        )["http"]["local_instance"]
        assert instance["protocol_version"] == contract["protocol_version"]
        message = "\0".join(
            [str(instance[field]) for field in contract["descriptor"]["instance_fields"]]
            + [challenge]
        ).encode()
        expected = base64.urlsafe_b64encode(hmac.digest(token.encode(), message, "sha256"))
        assert proof["proof"] == expected.decode().rstrip("=")
        assert request(address, "GET", "/api/session")[0] == 403
        assert request(address, "GET", "/api/state")[0] == 403
        assert request(address, "GET", "/api/state", token=token)[0] == 200

        with launched_service(root) as (duplicate, line):
            assert line == ""
            assert duplicate.wait(timeout=5) == 2
        route = "/api/instance/stop"
        body = {"instance_id": instance["instance_id"]}
        assert request(address, "POST", route, token="wrong-token", body=body)[0] == 403
        assert request(address, "POST", route, token=token, body={"instance_id": "wrong"})[0] == 409
        assert request(address, "POST", route, token=token, body=body) == (200, {"stopping": True})
        assert process.wait(timeout=5) == 0
        assert not descriptor_path.exists()
    finally:
        if process.poll() is None:
            process.kill()
        stdout, _ = process.communicate(timeout=5)
        assert stdout == b""


@pytest.mark.skipif(
    os.name != "posix" or not os.environ.get("OLEAFLY_TEST_CLI_BINARY"),
    reason="Requires the built Unix development CLI in OLEAFLY_TEST_CLI_BINARY",
)
def test_cli_status_and_stop_require_the_selected_independent_instance(tmp_path: Path):
    root = tmp_path / "journal library"
    other = tmp_path / "wrong-library"
    descriptor = root / INSTANCE_DIRECTORY / INSTANCE_DESCRIPTOR
    environment = {
        **os.environ,
        "OLEAFLY_DATA_DIR": str(tmp_path / "application-data"),
        "OLEAFLY_WORKBENCH_PYTHON": sys.executable,
    }

    def cli(action, library=root, *, expected_code=0):
        result = subprocess.run(
            [
                os.environ["OLEAFLY_TEST_CLI_BINARY"],
                "--json",
                "workbench",
                action,
                "--library-root",
                str(library),
            ],
            env=environment,
            capture_output=True,
            timeout=15,
            check=False,
        )
        assert result.returncode == expected_code, result.stderr
        assert b'"token"' not in result.stdout
        return decode_json_object(result.stdout)

    def write_descriptor(path, data):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        path.touch(mode=0o600)
        path.write_bytes(data)

    with launched_service(root) as (desktop, _):
        assert cli("status")["state"] == "in_use"
        assert cli("stop", expected_code=8)["error"]["code"] == "workbench.instance_refused"
        assert "already owns this library" in cli("start", expected_code=4)["error"]["message"]
        assert not descriptor.exists()
        assert desktop.poll() is None
    assert cli("status")["state"] == "stopped"

    result = cli("start")
    assert result["state"] == "running"
    original = descriptor.read_bytes()
    try:
        alias = tmp_path / "alias"
        alias.symlink_to(root, target_is_directory=True)
        assert cli("status", alias)["instance"] == result["instance"]
        assert cli("start")["instance"] == result["instance"]
        write_descriptor(other / INSTANCE_DIRECTORY / INSTANCE_DESCRIPTOR, original)
        assert (
            "different Workbench library" in cli("stop", other, expected_code=8)["error"]["message"]
        )
        altered = decode_json_object(original)
        altered["token"] = "A" * 43
        write_descriptor(descriptor, json.dumps(altered).encode())
        assert (
            "session credential does not match"
            in cli("status", expected_code=8)["error"]["message"]
        )
    finally:
        write_descriptor(descriptor, original)
        assert cli("stop")["state"] == "stopped"

    write_descriptor(descriptor, original)
    try:
        stale = cli("start", expected_code=8)
        assert "stale" in stale["error"]["message"]
    finally:
        descriptor.unlink()


def test_run_passes_environment_font_dirs_to_service(tmp_path: Path, monkeypatch):
    font_dirs = (tmp_path / "first-fonts", tmp_path / "second-fonts")
    monkeypatch.setenv("OLEAFLY_FONT_DIRS", os.pathsep.join(str(path) for path in font_dirs))
    captured = {}

    class RecordingServer:
        def __init__(self, address, service):
            self.server_port = 43123
            captured["address"] = address
            captured["service"] = service

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def shutdown(self):
            pass

        def serve_forever(self, *, poll_interval):
            assert poll_interval == 0.1

    monkeypatch.setattr(launcher, "WorkbenchHttpServer", RecordingServer)
    ready = StringIO()

    run(tmp_path / "library", BytesIO(), ready)

    assert captured["address"] == ("127.0.0.1", 0)
    assert captured["service"].font_dirs == font_dirs
    assert ready.getvalue() == "http://127.0.0.1:43123/\n"


def test_existing_library_is_reopened_without_reinitialization(tmp_path: Path):
    root = tmp_path / "library"
    WorkbenchService.create(root)
    original = (root / DATABASE_NAME).read_bytes()
    with launched_service(root) as (_, address):
        session(address)
    assert (root / DATABASE_NAME).read_bytes() == original


def test_corrupt_library_never_reports_readiness(tmp_path: Path):
    root = tmp_path / "library"
    root.mkdir()
    database = root / DATABASE_NAME
    original = b"not a sqlite library"
    database.write_bytes(original)
    with launched_service(root) as (process, address):
        assert address == ""
        assert process.wait(timeout=5) == 2
    assert database.read_bytes() == original


def test_existing_file_is_not_replaced_with_library(tmp_path: Path):
    root = tmp_path / "author.txt"
    root.write_text("retained input", encoding="utf-8")
    ready = StringIO()
    with pytest.raises(OSError):
        run(root, BytesIO(), ready)
    assert ready.getvalue() == ""
    assert root.read_text(encoding="utf-8") == "retained input"


def test_control_pipe_error_stops_service_and_propagates(tmp_path: Path):
    class BrokenPipe(BytesIO):
        def read(self, size=-1):
            raise OSError("owner control pipe failed")

    ready = StringIO()
    with pytest.raises(OSError, match="owner control pipe failed"):
        run(tmp_path / "library", BrokenPipe(), ready)
    assert ready.getvalue().startswith("http://127.0.0.1:")
