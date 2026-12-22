from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import shlex


@dataclass(frozen=True)
class RequirementsSnapshot:
    manifest: Path
    files: tuple[Path, ...]
    requirements: tuple[str, ...]
    fingerprint: str


def requirements_snapshot(manifest: Path) -> RequirementsSnapshot:
    manifest = Path(manifest).absolute()
    root = manifest.parent.resolve()
    files: dict[Path, bytes] = {}
    requirements: list[str] = []
    visiting: set[Path] = set()

    def read(path: Path) -> None:
        path = path.resolve()
        if not path.is_relative_to(root):
            raise ValueError(f"Requirements include escapes its directory: {path}")
        if path in visiting:
            raise ValueError(f"Requirements include cycle: {path}")
        if path in files:
            return
        visiting.add(path)
        content = path.read_bytes()
        files[path] = content
        for number, raw in enumerate(content.decode("utf-8").splitlines(), 1):
            line = re.sub(r"\s+#.*$", "", raw).strip()
            if not line or line.startswith("#"):
                continue
            location = f"{path}:{number}"
            if line.endswith("\\"):
                raise ValueError(
                    f"Requirements continuation is unsupported: {location}"
                )
            include = re.fullmatch(r"(?:-r\s*|--requirement(?:\s+|=))(.+)", line)
            if include:
                arguments = shlex.split(include.group(1))
                if len(arguments) != 1 or "://" in arguments[0]:
                    raise ValueError(
                        f"Requirements include must be one local path: {location}"
                    )
                read(path.parent / arguments[0])
            elif line.startswith("-"):
                raise ValueError(f"Unsupported requirements directive: {location}")
            else:
                requirements.append(line)
        visiting.remove(path)

    read(manifest)
    contents = [
        (str(path.relative_to(root)), hashlib.sha256(content).hexdigest())
        for path, content in files.items()
    ]
    fingerprint = hashlib.sha256(json.dumps(contents).encode()).hexdigest()
    return RequirementsSnapshot(
        manifest.resolve(), tuple(files), tuple(requirements), fingerprint
    )
