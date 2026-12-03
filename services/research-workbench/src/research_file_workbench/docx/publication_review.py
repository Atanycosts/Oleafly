"""Read-only disclosure observations on the PDF actually produced by Writer."""

from __future__ import annotations

from io import BytesIO
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

import pymupdf

from research_file_workbench.common.json_io import JsonObject
from research_file_workbench.docx.models import DocxReadError
from research_file_workbench.docx.parsing.markup_compatibility import parse_docx_xml
from research_file_workbench.docx.parsing.package import package_part_names
from research_file_workbench.docx.render_layout_pdf import signature
from research_file_workbench.docx.xml_support import (
    WORD_NAMESPACE,
    iter_selected,
    region_for_part,
    selected_children,
    text_token,
)

PDF_PUBLICATION_REVIEW_METHOD_VERSION = "docx-pdf-publication-review-1.1.0"

_WORD = f"{{{WORD_NAMESPACE}}}"
_DELETED = {f"{_WORD}{name}" for name in ("del", "delText", "moveFrom")}
_XMP_AUTHOR = {
    "{http://purl.org/dc/elements/1.1/}creator",
    "{http://ns.adobe.com/pdf/1.3/}Author",
}


def _deleted_fragments(source_bytes: bytes) -> set[str]:
    retained: list[str] = []
    deleted: set[str] = set()

    def collect(element: ElementTree.Element) -> None:
        if element.tag in _DELETED:
            fragment = signature("".join(text_token(node) for node in iter_selected(element)))
            if sum(char.isalnum() for char in fragment) >= 12:
                deleted.add(fragment)
            return
        retained.append(text_token(element))
        for child in selected_children(element):
            collect(child)

    with ZipFile(BytesIO(source_bytes)) as archive:
        names = package_part_names(archive)
        if "word/document.xml" not in names:
            raise DocxReadError("Publication review could not locate the main Word story.")
        for name in names:
            if region_for_part(name) is not None:
                collect(parse_docx_xml(archive.read(name)))
    visible_source = signature("".join(retained))
    return {fragment for fragment in deleted if fragment not in visible_source}


def _has_xmp_author(metadata: str) -> bool:
    if not metadata.strip():
        return False
    root = ElementTree.fromstring(metadata)
    return any(
        (node.tag in _XMP_AUTHOR and "".join(node.itertext()).strip())
        or any(name in _XMP_AUTHOR and text.strip() for name, text in node.attrib.items())
        for node in root.iter()
    )


def inspect_pdf_publication_review(source_bytes: bytes, pdf: pymupdf.Document) -> JsonObject:
    """Locate disclosure risks in the rendered PDF without copying private values."""
    findings: list[JsonObject] = []
    incomplete = False
    try:
        deleted = _deleted_fragments(source_bytes)
    except (BadZipFile, DocxReadError, ElementTree.ParseError, NotImplementedError, RuntimeError):
        deleted = set()
        incomplete = True

    annotation_pages: list[int] = []
    deleted_pages: list[int] = []
    unreadable_pages: set[int] = set()
    for index in range(pdf.page_count):
        number = index + 1
        page: pymupdf.Page = pdf.load_page(index)  # type: ignore[no-untyped-call]
        try:
            if any(note.type[1] != "Popup" for note in page.annots()):  # type: ignore[no-untyped-call]
                annotation_pages.append(number)
        except (RuntimeError, ValueError, pymupdf.mupdf.FzErrorBase):
            unreadable_pages.add(number)
        if deleted:
            try:
                page_text = signature(page.get_text())  # type: ignore[no-untyped-call]
            except (RuntimeError, ValueError, pymupdf.mupdf.FzErrorBase):
                unreadable_pages.add(number)
            else:
                if any(fragment in page_text for fragment in deleted):
                    deleted_pages.append(number)

    if annotation_pages:
        findings.append({"code": "pdf_review_annotations", "pages": annotation_pages})
    if deleted_pages:
        findings.append({"code": "pdf_deleted_revision_text", "pages": deleted_pages})
    try:
        if (pdf.metadata or {}).get("author", "").strip() or _has_xmp_author(
            pdf.get_xml_metadata()  # type: ignore[no-untyped-call]
        ):
            findings.append({"code": "pdf_author_metadata", "pages": []})
    except (ElementTree.ParseError, RuntimeError, ValueError, pymupdf.mupdf.FzErrorBase):
        incomplete = True
    if incomplete or unreadable_pages:
        findings.append({"code": "pdf_review_unverified", "pages": sorted(unreadable_pages)})
    return {"method_version": PDF_PUBLICATION_REVIEW_METHOD_VERSION, "findings": findings}
