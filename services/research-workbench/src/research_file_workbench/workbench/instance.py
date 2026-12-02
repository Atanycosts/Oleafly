"""Identity and ownership for the application's library-local Workbench launcher."""

import base64
import hmac
import os
import secrets
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Literal

from research_file_workbench.workbench.http_boundary import HTTP_CONTRACT_VERSION

INSTANCE_PROTOCOL = "oleafly-workbench-instance-1"
INSTANCE_DIRECTORY = ".oleafly-workbench"
INSTANCE_DESCRIPTOR = "instance.json"
type InstanceOwner = Literal["desktop", "independent"]


@dataclass(frozen=True)
class WorkbenchInstance:
    protocol_version: str
    contract_version: str
    owner: InstanceOwner
    address: str
    library_root: str
    library_device: int
    library_inode: int
    pid: int
    instance_id: str

    @classmethod
    def create(cls, root: Path, address: str, owner: InstanceOwner) -> "WorkbenchInstance":
        metadata = root.stat()
        return cls(
            INSTANCE_PROTOCOL,
            HTTP_CONTRACT_VERSION,
            owner,
            address,
            str(root),
            metadata.st_dev,
            metadata.st_ino,
            os.getpid(),
            secrets.token_hex(16),
        )

    def descriptor(self, token: str) -> dict[str, object]:
        return {"instance": asdict(self), "token": token}

    def prove(self, challenge: str, token: str) -> dict[str, object]:
        if len(challenge) != 32 or any(
            character not in "0123456789abcdef" for character in challenge
        ):
            raise ValueError("Invalid Workbench instance challenge")
        message = "\0".join(
            (
                self.protocol_version,
                self.contract_version,
                self.owner,
                self.address,
                self.library_root,
                str(self.library_device),
                str(self.library_inode),
                str(self.pid),
                self.instance_id,
                challenge,
            )
        ).encode()
        proof = hmac.digest(token.encode("ascii"), message, "sha256")
        return {
            "instance": asdict(self),
            "proof": base64.urlsafe_b64encode(proof).decode().rstrip("="),
        }


@contextmanager
def library_launch_lock(root: Path) -> Iterator[Path | None]:
    """Keep one launcher in the library, with private discovery storage on POSIX."""
    if os.name != "posix":
        yield None
        return

    import fcntl

    root.mkdir(parents=True, exist_ok=True)
    directory = root / INSTANCE_DIRECTORY
    directory.mkdir(mode=0o700, exist_ok=True)
    metadata = directory.lstat()
    if (
        not stat.S_ISDIR(metadata.st_mode)
        or metadata.st_uid != os.geteuid()
        or metadata.st_mode & 0o077
    ):
        raise ValueError(f"Workbench instance directory must be private: {directory}")
    path = directory / "launcher.lock"
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        metadata = os.fstat(fd)
        if (
            not stat.S_ISREG(metadata.st_mode)
            or metadata.st_uid != os.geteuid()
            or metadata.st_mode & 0o077
        ):
            raise ValueError(f"Workbench launch lock must be private: {path}")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError(f"A Workbench launcher already owns this library: {root}") from exc
        # The lock also protects publication and removal of the descriptor.
        descriptor = directory / INSTANCE_DESCRIPTOR
        if os.path.lexists(descriptor):
            raise ValueError(f"A Workbench instance descriptor already exists: {descriptor}")
        yield descriptor
    finally:
        os.close(fd)
