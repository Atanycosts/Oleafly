"""Run one application-library service for desktop or independent ownership."""

from __future__ import annotations

import argparse
import os
import signal
import sys
import threading
from pathlib import Path
from typing import BinaryIO, TextIO

from research_file_workbench.common.json_io import encode_json_object, write_json_object
from research_file_workbench.journals.store import DATABASE_NAME
from research_file_workbench.workbench.instance import WorkbenchInstance, library_launch_lock
from research_file_workbench.workbench.server import WorkbenchHttpServer
from research_file_workbench.workbench.service import WorkbenchService

SHUTDOWN_POLL_SECONDS = 0.1


def run(
    root: Path,
    control: BinaryIO,
    ready: TextIO,
    *,
    independent: bool = False,
    owner_ready_json: bool = False,
) -> None:
    """Run the same service with a desktop control pipe or a private runtime descriptor."""
    if independent and os.name != "posix":
        raise ValueError("An independent Workbench needs private POSIX library storage.")
    root = root.resolve()
    font_dirs = tuple(
        Path(path) for path in os.environ.get("OLEAFLY_FONT_DIRS", "").split(os.pathsep) if path
    )
    with library_launch_lock(root) as descriptor:
        service = (
            WorkbenchService(root, font_dirs=font_dirs)
            if (root / DATABASE_NAME).exists()
            else WorkbenchService.create(root, font_dirs=font_dirs)
        )
        published = None
        try:
            with WorkbenchHttpServer(("127.0.0.1", 0), service) as server:
                address = f"http://127.0.0.1:{server.server_port}/"
                instance = WorkbenchInstance.create(
                    service.root, address, "independent" if independent else "desktop"
                )
                server.instance = instance
                if independent:
                    assert descriptor is not None
                    write_json_object(descriptor, instance.descriptor(server.session_token))
                    published = descriptor
                    _serve_independently(server)
                else:
                    readiness = (
                        encode_json_object(instance.descriptor(server.session_token))
                        if owner_ready_json
                        else address
                    )
                    _serve_for_owner(server, control, ready, readiness)
        finally:
            if published is not None:
                published.unlink(missing_ok=True)


def _serve_for_owner(
    server: WorkbenchHttpServer, control: BinaryIO, ready: TextIO, readiness: str
) -> None:
    ready.write(f"{readiness}\n")
    ready.flush()
    control_errors: list[OSError] = []

    def wait_for_owner() -> None:
        try:
            control.read()
        except OSError as exc:
            control_errors.append(exc)
        finally:
            server.shutdown()

    owner_watch = threading.Thread(target=wait_for_owner, name="desktop-owner", daemon=True)
    owner_watch.start()
    server.serve_forever(poll_interval=SHUTDOWN_POLL_SECONDS)
    owner_watch.join()
    if control_errors:
        raise control_errors[0]


def _serve_independently(server: WorkbenchHttpServer) -> None:
    def wait_for_stop() -> None:
        server.stop_requested.wait()
        server.shutdown()

    def handle_term(_signum: int, _frame: object) -> None:
        server.stop_requested.set()

    previous = signal.signal(signal.SIGTERM, handle_term)
    stop_watch = threading.Thread(target=wait_for_stop, name="independent-owner", daemon=True)
    stop_watch.start()
    try:
        server.serve_forever(poll_interval=SHUTDOWN_POLL_SECONDS)
    finally:
        signal.signal(signal.SIGTERM, previous)
    stop_watch.join()


def main(argv: list[str] | None = None) -> int:
    """Start the local service, returning a failure status if startup is refused."""
    parser = argparse.ArgumentParser(prog="rfw-workbench-launcher")
    parser.add_argument("--library-root", type=Path, required=True)
    ownership = parser.add_mutually_exclusive_group()
    ownership.add_argument("--independent", action="store_true", help=argparse.SUPPRESS)
    ownership.add_argument("--owner-ready-json", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    try:
        run(
            args.library_root,
            sys.stdin.buffer,
            sys.stdout,
            independent=args.independent,
            owner_ready_json=args.owner_ready_json,
        )
    except (OSError, ValueError) as exc:
        print(f"无法打开工作台：{exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
