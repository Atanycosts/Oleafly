"""Register captured page evidence and query its immutable project-held versions."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path, PureWindowsPath
from tempfile import TemporaryDirectory
from typing import cast

import pymupdf
from fontTools.ttLib import TTFont, TTLibError  # type: ignore[import-untyped]

from research_file_workbench.common.clock import utc_now_iso
from research_file_workbench.common.filesystem import (
    is_within,
    require_no_reparse_points,
    require_within,
)
from research_file_workbench.common.hashing import sha256_bytes, sha256_file, sha256_text
from research_file_workbench.common.json_io import (
    JsonObject,
    decode_json_object,
    encode_json_object,
)
from research_file_workbench.common.pdf import read_pdf_page_count
from research_file_workbench.docx.models import DocxReadError
from research_file_workbench.docx.page_mapping import PAGE_MAPPING_VERSION
from research_file_workbench.docx.parsing.render_fonts import authored_font_families
from research_file_workbench.docx.publication_review import (
    PDF_PUBLICATION_REVIEW_METHOD_VERSION,
    inspect_pdf_publication_review,
)
from research_file_workbench.docx.reader import read_docx_bytes
from research_file_workbench.docx.render_layout import (
    LAYOUT_METHOD_VERSION,
    analyze_docx_render_layout,
)
from research_file_workbench.docx.report import READER_VERSION
from research_file_workbench.projects.models import BaselineConflictError, ProjectStoreError
from research_file_workbench.projects.render_validation import (
    BUNDLE_VERSION,
    DERIVED_RENDER_REPORT_VERSION,
    SUPPORTED_BUNDLE_VERSIONS,
    validate_render_bundle,
)
from research_file_workbench.projects.service import open_project
from research_file_workbench.projects.store import ProjectStore

LIBREOFFICE_RENDER_TIMEOUT_SECONDS = 120
WRITER_PDF_FILTER = 'pdf:writer_pdf_Export:{"UseTaggedPDF":{"type":"boolean","value":"true"}}'
HEADLESS_ARGS = ("--headless", "--nologo", "--nodefault", "--nofirststartwizard")
_STABLE_VERSION = re.compile(r"LibreOffice (\d+(?:\.\d+){1,3})(?:\s.*)?$", re.IGNORECASE)
_FACE_SUFFIX = re.compile(
    r"(?:[-_ ]+(?:regular|normal|roman|book|medium|semibold|bold|black|thin|light|italic|oblique))*"
)
CommandRunner = Callable[
    [list[str], int],
    subprocess.CompletedProcess[bytes],
]


class RendererUnavailableError(ValueError):
    """Raised when the explicitly selected LibreOffice capability is not usable."""

    code = "renderer_unavailable"


class RenderConversionError(ValueError):
    """Raised when LibreOffice fails or does not yield a readable PDF."""

    code = "render_failed"


def _launch_executable(executable: Path) -> Path:
    """Use LibreOffice's console launcher on Windows when it is installed."""
    if os.name == "nt" and executable.name.casefold() == "soffice.exe":
        console_launcher = executable.with_name("soffice.com")
        if console_launcher.is_file():
            return console_launcher
    return executable


def _normalized_windows_path(path: str) -> str:
    if path.startswith("\\\\?\\UNC\\"):
        return "\\\\" + path[8:]
    if path.startswith("\\\\?\\"):
        return path[4:]
    return path


def _command_path(path: Path) -> str:
    if os.name == "nt":
        return PureWindowsPath(_normalized_windows_path(str(path))).as_posix()
    return path.as_posix()


def _file_uri(path: Path) -> str:
    if os.name == "nt":
        return PureWindowsPath(_normalized_windows_path(str(path))).as_uri()
    return path.resolve().as_uri()


@dataclass(frozen=True, slots=True)
class _Renderer:
    executable: Path
    version: str
    executable_sha256: str
    artifact_sha256: str


@dataclass(frozen=True, slots=True)
class _RenderFont:
    path: Path
    sha256: str


def _file_stamp(stat: os.stat_result) -> tuple[int, ...]:
    return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


@lru_cache(maxsize=8192)
def _fingerprint_file(path: Path, _stamp: tuple[int, ...]) -> str:
    return sha256_file(path)


def _renderer_native_artifact(executable: Path) -> tuple[Path, Path]:
    """Use native executables and the installed Linux program, bypassing shell wrappers."""
    launcher = _launch_executable(executable)
    with launcher.open("rb") as stream:
        scripted = stream.read(2) == b"#!"
    if scripted:
        native = launcher.with_name("soffice.bin")
        startup = launcher.with_name("oosplash")
        if (
            not sys.platform.startswith("linux")
            or launcher.name != "soffice"
            or not launcher.with_name("bootstraprc").is_file()
            or not native.is_file()
            or not startup.is_file()
        ):
            raise RendererUnavailableError("Select the installed stable LibreOffice executable.")
        # oosplash is the upstream Unix entry point that launches the adjacent soffice.bin.
        for program in (startup, native):
            with program.open("rb") as stream:
                if stream.read(4) != b"\x7fELF":
                    raise RendererUnavailableError(
                        "LibreOffice requires its native Linux launcher."
                    )
        return startup.resolve(), native.resolve()
    native = launcher.with_name("soffice.bin") if os.name == "nt" else launcher
    return launcher.resolve(), (native if native.is_file() else launcher).resolve()


def _probe_renderer(executable: Path, invoke: CommandRunner) -> _Renderer:
    if (
        not executable.is_absolute()
        or not executable.is_file()
        or not os.access(executable, os.X_OK)
    ):
        raise RendererUnavailableError(
            "LibreOffice is unavailable at the explicitly selected executable."
        )
    try:
        launcher, native = _renderer_native_artifact(executable.resolve(strict=True))
        launcher_hash = _fingerprint_file(launcher, _file_stamp(launcher.stat()))
        native_hash = _fingerprint_file(native, _file_stamp(native.stat()))
        result = invoke([_command_path(launcher), "--version"], LIBREOFFICE_RENDER_TIMEOUT_SECONDS)
    except (OSError, subprocess.SubprocessError) as exc:
        raise RendererUnavailableError(
            f"The selected LibreOffice could not be started: {exc}"
        ) from exc

    version = next(
        (
            line.strip()
            for line in _command_output(result).splitlines()
            if _STABLE_VERSION.fullmatch(line.strip())
        ),
        "",
    )
    if (
        result.returncode != 0
        or not version
        or re.search(r"\b(?:alpha|beta|rc)[.\d]*\b", version, re.IGNORECASE)
    ):
        raise RendererUnavailableError(
            "The selected executable must identify itself as stable LibreOffice."
        )
    return _Renderer(launcher, version, launcher_hash, native_hash)


def _renderer_profile_id(renderer: _Renderer, supplied_fonts: list[_RenderFont]) -> str:
    font_inputs = sorted((font.sha256, font.path.suffix.casefold()) for font in supplied_fonts)
    payload: JsonObject = {
        "report_version": DERIVED_RENDER_REPORT_VERSION,
        "layout_method": LAYOUT_METHOD_VERSION,
        "publication_review_method": PDF_PUBLICATION_REVIEW_METHOD_VERSION,
        "renderer_version": renderer.version,
        "renderer_executable_sha256": renderer.executable_sha256,
        "renderer_artifact_sha256": renderer.artifact_sha256,
        "settings": {
            name: os.environ.get(name)
            for name in (
                "LANG",
                "LC_ALL",
                "LC_CTYPE",
                "FONTCONFIG_FILE",
                "FONTCONFIG_PATH",
                "SAL_USE_VCLPLUGIN",
            )
        },
        "arguments": [*HEADLESS_ARGS, "--convert-to", WRITER_PDF_FILTER],
        "font_inputs": font_inputs,
    }
    return f"libreoffice-headless-{sha256_text(encode_json_object(payload))}"


def render_libreoffice_baseline(
    project_root: Path,
    *,
    baseline_id: str,
    executable: Path,
    profile: Path,
    actor_id: str,
    confirmation_reason: str,
    runner: CommandRunner | None = None,
    font_dirs: tuple[Path, ...] = (),
    force: bool = False,
) -> JsonObject:
    """Recover or convert the exact retained source under the current render recipe."""
    store = open_project(project_root)
    baseline = store.get_baseline(baseline_id)
    source_sha256 = cast(str, baseline["source_sha256"])
    source_bytes = store.read_artifact(cast(list[str], baseline["artifact_version_ids"])[0])
    if sha256_bytes(source_bytes) != source_sha256:
        raise ProjectStoreError("Retained baseline bytes differ from their source identity")
    invoke = runner or _run_command
    renderer = _probe_renderer(executable, invoke)
    fonts = _render_fonts(source_bytes, font_dirs)
    profile_id = _renderer_profile_id(renderer, fonts)
    if not force:
        for existing in reversed(store.list_derived_renders(baseline_id)):
            manifest = _object(existing["manifest"])
            if manifest["render_profile_id"] == profile_id:
                return existing
    manifest, pdf_bytes = _convert_docx(
        project_root,
        baseline_id=baseline_id,
        source_bytes=source_bytes,
        source_sha256=source_sha256,
        profile=profile,
        renderer=renderer,
        supplied_fonts=fonts,
        profile_id=profile_id,
        invoke=invoke,
    )
    render_record_bytes = encode_json_object(cast(JsonObject, manifest["render_record"])).encode(
        "utf-8"
    )
    artifact_refs = [
        _derived_artifact_ref("pdf", "rendered_pdf", pdf_bytes),
        _derived_artifact_ref("render_record", "file", render_record_bytes),
    ]
    manifest["artifacts"] = artifact_refs
    return store.save_render_bundle(
        baseline_id=baseline_id,
        manifest=manifest,
        blobs={
            cast(str, artifact_refs[0]["version_id"]): pdf_bytes,
            cast(str, artifact_refs[1]["version_id"]): render_record_bytes,
        },
        actor_id=actor_id,
        confirmation_reason=confirmation_reason,
    )


def render_libreoffice_trial(
    project_root: Path,
    *,
    baseline_id: str,
    content: bytes,
    executable: Path,
    profile: Path,
    font_dirs: tuple[Path, ...] = (),
) -> JsonObject:
    """Inspect candidate bytes in a disposable run associated with the current source."""
    store = open_project(project_root)
    if store.get_baseline()["baseline_id"] != baseline_id:
        raise BaselineConflictError("Current baseline changed before the layout trial.")
    renderer = _probe_renderer(executable, _run_command)
    fonts = _render_fonts(content, font_dirs)
    source_sha256 = sha256_bytes(content)
    manifest, _ = _convert_docx(
        project_root,
        baseline_id=baseline_id,
        source_bytes=content,
        source_sha256=source_sha256,
        profile=profile,
        renderer=renderer,
        supplied_fonts=fonts,
        profile_id=_renderer_profile_id(renderer, fonts),
        invoke=_run_command,
    )
    if store.get_baseline()["baseline_id"] != baseline_id:
        raise BaselineConflictError("Current baseline changed during the layout trial.")
    return {"baseline_id": baseline_id, "manifest": manifest}


def _convert_docx(
    project_root: Path,
    *,
    baseline_id: str,
    source_bytes: bytes,
    source_sha256: str,
    profile: Path,
    renderer: _Renderer,
    supplied_fonts: list[_RenderFont],
    profile_id: str,
    invoke: CommandRunner,
) -> tuple[JsonObject, bytes]:
    if not profile.is_absolute() or (profile.exists() and not profile.is_dir()):
        raise RendererUnavailableError(
            "A writable absolute LibreOffice profile parent is required."
        )
    require_no_reparse_points(profile)
    profile.mkdir(parents=True, exist_ok=True)

    scratch = project_root / "var"
    require_no_reparse_points(scratch)
    require_within(scratch, project_root)
    scratch.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="libreoffice-render-", dir=scratch) as directory:
        work = Path(directory)
        source_copy = work / "baseline.docx"
        output_root = work / "output"
        output_root.mkdir()
        source_copy.write_bytes(source_bytes)
        output_path = output_root / "baseline.pdf"
        with TemporaryDirectory(prefix="profile-", dir=profile) as profile_directory:
            render_profile = Path(profile_directory)
            _copy_render_fonts(supplied_fonts, render_profile / "user" / "fonts")
            command = [
                _command_path(renderer.executable),
                f"-env:UserInstallation={_file_uri(render_profile.resolve())}",
                *HEADLESS_ARGS,
                "--convert-to",
                WRITER_PDF_FILTER,
                "--outdir",
                _command_path(output_root),
                _command_path(source_copy),
            ]
            try:
                conversion_result = invoke(command, LIBREOFFICE_RENDER_TIMEOUT_SECONDS)
            except (OSError, subprocess.SubprocessError) as exc:
                raise RenderConversionError(
                    f"LibreOffice headless conversion could not be started: {exc}"
                ) from exc
            if conversion_result.returncode != 0:
                detail = _command_output(conversion_result).replace(source_copy.as_posix(), "DOCX")
                raise RenderConversionError(
                    f"LibreOffice headless conversion failed with exit code "
                    f"{conversion_result.returncode}." + (f" {detail[:500]}" if detail else "")
                )
            if sha256_file(source_copy) != source_sha256:
                raise RenderConversionError("LibreOffice changed the staged DOCX source.")
            if not output_path.is_file():
                raise RenderConversionError("LibreOffice did not produce the expected PDF.")
            pdf_bytes = output_path.read_bytes()
            if not pdf_bytes.startswith(b"%PDF-"):
                raise RenderConversionError(
                    "LibreOffice output does not begin with a PDF signature."
                )
            try:
                with pymupdf.open(stream=pdf_bytes, filetype="pdf") as pdf:  # type: ignore[no-untyped-call]
                    page_count = pdf.page_count
                    if page_count < 1:
                        raise RenderConversionError("LibreOffice output has no pages.")
                    layout = analyze_docx_render_layout(source_bytes, pdf)
                    publication_review = inspect_pdf_publication_review(source_bytes, pdf)
            except pymupdf.FileDataError as exc:
                raise RenderConversionError("LibreOffice output is not a readable PDF.") from exc

    pdf_sha256 = sha256_bytes(pdf_bytes)
    render_record: JsonObject = {
        "report_version": DERIVED_RENDER_REPORT_VERSION,
        "source_sha256": source_sha256,
        "output_sha256": pdf_sha256,
        "render_profile_id": profile_id,
        "renderer_engine": "LibreOffice",
        "renderer_path": renderer.executable.as_posix(),
        "renderer_sha256": renderer.executable_sha256,
        "renderer_artifact_sha256": renderer.artifact_sha256,
        "renderer_version": renderer.version,
        "export_method": f"libreoffice {' '.join(HEADLESS_ARGS)} --convert-to {WRITER_PDF_FILTER}",
        "completed_at": utc_now_iso(),
        "font_cache_sha256": sha256_text("\n".join(sorted(font.sha256 for font in supplied_fonts))),
    }
    manifest: JsonObject = {
        "version": BUNDLE_VERSION,
        "evidence_kind": "derived_pdf",
        "baseline_id": baseline_id,
        "source_sha256": source_sha256,
        "pdf_sha256": pdf_sha256,
        "render_profile_id": profile_id,
        "page_count": page_count,
        "reader_version": READER_VERSION,
        "mapping_version": PAGE_MAPPING_VERSION,
        "mapping": None,
        "mapping_status": "pending_independent_review",
        "render_record": render_record,
        "layout": layout,
        "publication_review": publication_review,
        "pages": [],
        "limitations": [
            "The PDF was produced by the explicitly selected LibreOffice executable and "
            "headless profile; renderer availability does not establish Word, WPS or "
            "publisher fidelity.",
            "Layout findings report problems confirmed for the supported anchors and geometries. "
            "Visual and scientific review remain separate.",
            "No page images, source-object page mapping or independent page review were "
            "created by this render.",
            "The retained PDF can be opened as derived evidence but is not adequate for "
            "physical-page source queries.",
        ],
    }
    return manifest, pdf_bytes


def _render_fonts(source_bytes: bytes, font_dirs: tuple[Path, ...]) -> list[_RenderFont]:
    if not font_dirs:
        return []
    try:
        authored = authored_font_families(source_bytes)
    except DocxReadError as exc:
        raise RenderConversionError(str(exc)) from exc
    seen_faces: set[tuple[str, object, object]] = set()
    selected: dict[str, _RenderFont] = {}
    receipts: dict[Path, dict[str, JsonObject]] = {}
    # Prefer the exact-face cache, which the desktop app lists last.
    for root in reversed(font_dirs):
        if not root.is_absolute():
            raise RendererUnavailableError("Application font cache paths must be absolute.")
        require_no_reparse_points(root)
        for path in sorted(root.rglob("*")):
            if path.suffix.casefold() not in {".ttf", ".otf"} or not path.is_file():
                continue
            require_no_reparse_points(path)
            if path.parent not in receipts:
                receipt = path.parent / "source.json"
                require_no_reparse_points(receipt)
                files = (
                    cast(list[JsonObject], decode_json_object(receipt.read_bytes())["files"])
                    if receipt.is_file()
                    else []
                )
                receipts[path.parent] = {str(entry["name"]): entry for entry in files}
            entry = receipts[path.parent].get(path.name)
            stamp = _file_stamp(path.stat())
            matched = {str(entry["family"]).strip().casefold()} & authored if entry else set()
            if not matched or any(not family.isascii() for family in authored - matched):
                matched.update(_localized_family_names(path, stamp) & authored)
            if entry:
                weight, style = entry["weight"], entry["style"]
            else:
                name, weight, style = _bare_font_identity(path, stamp)
                family = max(
                    (
                        candidate
                        for candidate in authored
                        if name.startswith(candidate)
                        and _FACE_SUFFIX.fullmatch(name[len(candidate) :])
                    ),
                    key=len,
                    default=None,
                )
                if family is not None:
                    matched.add(family)
            faces = {(family, weight, style) for family in matched}
            if not faces - seen_faces:
                continue
            digest = _fingerprint_file(path, stamp)
            if entry and entry["sha256"] != digest:
                raise RenderConversionError("Cached font differs from its source receipt.")
            selected.setdefault(digest, _RenderFont(path, digest))
            seen_faces.update(faces)
    return list(selected.values())


@lru_cache(maxsize=256)
def _localized_family_names(path: Path, _stamp: tuple[int, ...]) -> frozenset[str]:
    # Match the family, typographic family and WWS family name IDs used by the native resolver.
    try:
        with TTFont(path, lazy=True) as font:
            families = frozenset(
                record.toUnicode().strip().casefold()
                for record in font["name"].names
                if record.nameID in {1, 16, 21}
            )
    except (OSError, TTLibError, KeyError, UnicodeError) as exc:
        raise RenderConversionError(
            f"Could not read the cached font family names for {path.name}."
        ) from exc
    return families


def _copy_render_fonts(fonts: list[_RenderFont], destination: Path) -> None:
    if fonts:
        destination.mkdir(parents=True, exist_ok=True)
    for font in fonts:
        copied = destination / f"{font.sha256}{font.path.suffix.casefold()}"
        shutil.copyfile(font.path, copied)
        if sha256_file(copied) != font.sha256:
            raise RenderConversionError("Application font changed while preparing the render.")


@lru_cache(maxsize=256)
def _bare_font_identity(path: Path, _stamp: tuple[int, ...]) -> tuple[str, int, str]:
    """Use MuPDF's parsed face name and axes for older download packs without receipts."""
    try:
        font = pymupdf.Font(fontfile=path.as_posix())  # type: ignore[no-untyped-call]
    except (RuntimeError, ValueError, pymupdf.mupdf.FzErrorBase) as exc:
        raise RenderConversionError(f"Could not read the cached font {path.name}.") from exc
    return (
        font.name.strip().casefold(),
        700 if font.is_bold else 400,
        ("italic" if font.is_italic else "normal"),
    )


def register_render_bundle(
    project_root: Path,
    *,
    baseline_id: str,
    input_root: Path,
    render_record: Path,
    page_index: Path,
    actor_id: str,
    confirmation_reason: str,
    document_annotation: Path | None = None,
    page_evidence: Path | None = None,
) -> JsonObject:
    """Capture existing outputs read-only and atomically retain an explicit evidence version.

    Referenced files must be below input_root. The project may not be inside that read-only
    input root. This operation does not run WPS or independently attest historical reviewers.
    """
    store = open_project(project_root)
    store.get_baseline(baseline_id)
    require_no_reparse_points(input_root)
    if is_within(project_root, input_root) or is_within(input_root, project_root):
        raise ProjectStoreError("Evidence input root and writable project storage must not overlap")
    render_bytes = _capture(render_record, input_root)
    index_bytes = _capture(page_index, input_root)
    render = decode_json_object(render_bytes)
    index = decode_json_object(index_bytes)
    pdf_bytes = _capture(Path(_text(render, "output_path")), input_root)
    page_images: dict[int, bytes] = {}
    raw_pages = index.get("pages")
    if not isinstance(raw_pages, list):
        raise ProjectStoreError("Page index must contain page entries")
    for raw in raw_pages:
        page = _object(raw)
        number = page.get("page_number")
        if type(number) is not int or number < 1 or number in page_images:
            raise ProjectStoreError("Page numbers must be positive and unique")
        page_images[number] = _capture(Path(_text(page, "path")), input_root)
    if (document_annotation is None) != (page_evidence is None):
        raise ProjectStoreError("Independent document annotation and page evidence are a pair")
    annotation_bytes = (
        _capture(document_annotation, input_root) if document_annotation is not None else None
    )
    evidence_bytes = _capture(page_evidence, input_root) if page_evidence is not None else None
    return register_render_bytes(
        project_root,
        baseline_id=baseline_id,
        render_record=render_bytes,
        page_index=index_bytes,
        pdf_bytes=pdf_bytes,
        page_images=page_images,
        actor_id=actor_id,
        confirmation_reason=confirmation_reason,
        document_annotation=annotation_bytes,
        page_evidence=evidence_bytes,
    )


def register_render_bytes(
    project_root: Path,
    *,
    baseline_id: str,
    render_record: bytes,
    page_index: bytes,
    pdf_bytes: bytes,
    page_images: dict[int, bytes],
    actor_id: str,
    confirmation_reason: str,
    document_annotation: bytes | None = None,
    page_evidence: bytes | None = None,
) -> JsonObject:
    """Validate captured uploads using the same evidence contract as local registration.

    Paths within uploaded JSON remain historical labels. They are never opened by this entry.
    Original JSON bytes are retained alongside the exact supplied PDF and page images.
    """
    store = open_project(project_root)
    baseline = store.get_baseline(baseline_id)
    if (document_annotation is None) != (page_evidence is None):
        raise ProjectStoreError("Independent document annotation and page evidence are a pair")
    captures: dict[str, bytes] = {}
    artifact_refs: list[JsonObject] = []

    def retain(content: bytes, role: str, page_number: int | None = None) -> None:
        digest = sha256_bytes(content)
        version = f"artifact-version-{digest}"
        captures[version] = content
        artifact_refs.append(
            {
                "role": role,
                "kind": "rendered_pdf"
                if role == "pdf"
                else "page_image"
                if role == "page_image"
                else "file",
                "source_kind": "derived",
                "page_number": page_number,
                "version_id": version,
                "sha256": digest,
            }
        )

    for content, role in (
        (render_record, "render_record"),
        (page_index, "page_index"),
        (pdf_bytes, "pdf"),
    ):
        retain(content, role)
    for number, content in page_images.items():
        retain(content, "page_image", number)
    for optional_content, role in (
        (document_annotation, "document_annotation"),
        (page_evidence, "page_evidence"),
    ):
        if optional_content is not None:
            retain(optional_content, role)
    render = decode_json_object(render_record)
    index = decode_json_object(page_index)
    annotation = (
        decode_json_object(document_annotation) if document_annotation is not None else None
    )
    pages = decode_json_object(page_evidence) if page_evidence is not None else None
    source_version = f"artifact-version-{_text(baseline, 'source_sha256')}"
    result = read_docx_bytes(store.read_artifact(source_version), source_label=source_version)
    # Inspect captured PDF bytes, not a path that could have changed after capture.
    scratch = project_root / "var"
    require_no_reparse_points(scratch)
    require_within(scratch, project_root)
    scratch.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="pdf-inspection-", dir=scratch) as temporary:
        inspected = Path(temporary) / "captured.pdf"
        inspected.write_bytes(pdf_bytes)
        page_count = read_pdf_page_count(inspected)
    manifest = validate_render_bundle(
        result=result,
        render_record=render,
        pdf_bytes=pdf_bytes,
        pdf_page_count=page_count,
        page_index=index,
        page_images=page_images,
        document_annotation=annotation,
        page_evidence=pages,
    )
    manifest.update(
        baseline_id=baseline_id,
        artifacts=sorted(
            artifact_refs, key=lambda item: (str(item["role"]), item["page_number"] or 0)
        ),
    )
    store = open_project(project_root)
    return store.save_render_bundle(
        baseline_id=baseline_id,
        manifest=manifest,
        blobs=captures,
        actor_id=actor_id,
        confirmation_reason=confirmation_reason,
    )


def load_render_mapping(store: ProjectStore, baseline_id: str, bundle_id: str) -> JsonObject:
    """Use a selected retained mapping only when its source, methods and retained bytes agree."""
    baseline = store.get_baseline(baseline_id)
    record = store.get_render_bundle(baseline_id, bundle_id)
    manifest = _object(record["manifest"])
    if manifest.get("version") not in SUPPORTED_BUNDLE_VERSIONS:
        raise ProjectStoreError("Unsupported render bundle method version")
    if manifest.get("source_sha256") != baseline["source_sha256"]:
        raise ProjectStoreError("Render bundle source is not the selected baseline")
    if (
        manifest.get("reader_version") != READER_VERSION
        or manifest.get("mapping_version") != PAGE_MAPPING_VERSION
    ):
        raise ProjectStoreError("Render mapping method changed; register freshly reviewed evidence")
    mapping = manifest.get("mapping")
    if not isinstance(mapping, dict):
        raise ProjectStoreError("Render bundle has no independently reviewed page mapping")
    # Retained evidence dependencies are validated even after the original files are removed.
    for reference in _references(manifest):
        content = store.read_artifact(_text(reference, "version_id"))
        if sha256_bytes(content) != reference.get("sha256"):
            raise ProjectStoreError("A retained page evidence dependency changed")
    selected = dict(mapping)
    selected["render_bundle_id"] = bundle_id
    return selected


def read_render_artifact(
    project_root: Path,
    *,
    baseline_id: str,
    bundle_id: str,
    role: str,
    page_number: int | None = None,
) -> bytes:
    """Return exact registered bytes for PDF/PNG presentation without inferring visual review.

    This internal binary accessor does not issue a model read receipt. A presentation client
    must record what it actually delivers; listing or loading bytes is not semantic review.
    """
    store = open_project(project_root)
    manifest = _object(store.get_render_bundle(baseline_id, bundle_id)["manifest"])
    matches = [
        item
        for item in _references(manifest)
        if item.get("role") == role and item.get("page_number") == page_number
    ]
    if len(matches) != 1:
        raise ProjectStoreError("The selected render artifact does not identify exactly one item")
    return store.read_artifact(_text(matches[0], "version_id"))


def _run_command(command: list[str], timeout: int) -> subprocess.CompletedProcess[bytes]:
    """Run LibreOffice without inheriting the desktop owner's control pipe."""
    return subprocess.run(
        command,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
        timeout=timeout,
    )


def _command_output(result: subprocess.CompletedProcess[bytes]) -> str:
    content = b"\n".join(part for part in (result.stdout, result.stderr) if part)
    return content.decode("utf-8", errors="replace").strip()


def _derived_artifact_ref(role: str, kind: str, content: bytes) -> JsonObject:
    digest = sha256_bytes(content)
    return {
        "role": role,
        "kind": kind,
        "source_kind": "derived",
        "page_number": None,
        "version_id": f"artifact-version-{digest}",
        "sha256": digest,
    }


def _references(manifest: JsonObject) -> list[JsonObject]:
    refs = manifest.get("artifacts")
    if not isinstance(refs, list):
        raise ProjectStoreError("Render bundle artifact references are missing")
    return [_object(item) for item in refs]


def _capture(path: Path, root: Path) -> bytes:
    if not path.is_absolute():
        raise ProjectStoreError("Evidence input paths must be absolute")
    require_no_reparse_points(path)
    require_within(path, root)
    before = sha256_file(path)
    content = path.read_bytes()
    if sha256_bytes(content) != before or sha256_file(path) != before:
        raise ProjectStoreError("Evidence input changed while capturing its version")
    return content


def _object(value: object) -> JsonObject:
    if not isinstance(value, dict):
        raise ProjectStoreError("Expected a page evidence object")
    return cast(JsonObject, value)


def _text(record: JsonObject, key: str) -> str:
    value = record.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ProjectStoreError(f"Page evidence has an invalid {key}")
    return value
