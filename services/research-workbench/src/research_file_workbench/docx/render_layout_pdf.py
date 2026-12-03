"""Physical page and tagged table observations from a Writer PDF."""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass, field
from typing import cast

import pymupdf

from research_file_workbench.common.hashing import sha256_text


def signature(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text).casefold()
    return re.sub(r"\s+|[\u200b\u00ad]", "", normalized).replace("\u2212", "-")


@dataclass(frozen=True)
class TextSpan:
    text: str
    rect: pymupdf.Rect
    font: str
    color: int
    baseline: float
    size: float


@dataclass(frozen=True)
class RenderedParagraph:
    spans: tuple[TextSpan, ...]
    text: str


@dataclass
class RenderedRow:
    cells: dict[int, dict[int, list[TextSpan]]] = field(default_factory=dict)
    bounds: dict[int, pymupdf.Rect] = field(default_factory=dict)

    def cell_text(self, index: int, page: int | None = None) -> str:
        parts = self.cells.get(index, {})
        numbers = sorted(parts) if page is None else [page]
        return signature("".join(s.text for number in numbers for s in parts.get(number, ())))


@dataclass
class RenderedTable:
    rows: dict[int, RenderedRow] = field(default_factory=dict)
    bounds: dict[int, pymupdf.Rect] = field(default_factory=dict)


@dataclass(frozen=True)
class RenderedPage:
    rect: pymupdf.Rect
    spans: tuple[TextSpan, ...]
    body_text: str
    drawings: tuple[tuple[pymupdf.Rect, tuple[float, ...] | None], ...]
    text_and_image_marks: tuple[pymupdf.Rect, ...]
    body_paragraphs: tuple[RenderedParagraph, ...]
    furniture_spans: tuple[TextSpan, ...]
    label: str | None


@dataclass(frozen=True)
class RenderedDocument:
    pages: dict[int, RenderedPage]
    tables: tuple[RenderedTable, ...]
    content_fingerprint: dict[str, str]

    def text_without_repeated_headers(self, repeated: dict[int, set[int]]) -> str:
        text = "".join(
            span.text
            for number, page in self.pages.items()
            for index, span in enumerate(page.spans)
            if index not in repeated.get(number, ())
        )
        return sha256_text(re.sub(r"\s+", "", unicodedata.normalize("NFC", text)))


def _rect(value: object) -> pymupdf.Rect:
    return pymupdf.Rect(cast(tuple[float, float, float, float], value))  # type: ignore[no-untyped-call]


def _children(block: dict[str, object]) -> list[dict[str, object]]:
    return cast(list[dict[str, object]], block.get("blocks", []))


def _spans(block: dict[str, object], *, exclude: frozenset[str] = frozenset()) -> list[TextSpan]:
    if block.get("std") in exclude:
        return []
    spans: list[TextSpan] = []
    for line in cast(list[dict[str, object]], block.get("lines", [])):
        for span in cast(list[dict[str, object]], line["spans"]):
            text = cast(str, span["text"])
            if not text.strip() or span.get("alpha", 255) == 0:
                continue
            font = cast(str, span["font"])
            color = cast(int, span["color"])
            baseline = cast(tuple[float, float], span["origin"])[1]
            spans.append(
                TextSpan(
                    text, _rect(span["bbox"]), font, color, baseline, cast(float, span["size"])
                )
            )
    for child in _children(block):
        spans.extend(_spans(child, exclude=exclude))
    return spans


def _paragraphs(block: dict[str, object]) -> list[RenderedParagraph]:
    tag = block.get("std")
    if tag in {"P", "H", "H1", "H2", "H3", "H4", "H5", "H6", "Caption"}:
        spans = tuple(_spans(block, exclude=frozenset({"Formula", "Figure", "Note"})))
        if not spans:
            return []
        return [RenderedParagraph(spans, signature("".join(span.text for span in spans)))]
    if tag in {"Document", "Part", "Sect", "Div"}:
        return [paragraph for child in _children(block) for paragraph in _paragraphs(child)]
    return []


def _include(bounds: dict[int, pymupdf.Rect], page: int, rect: pymupdf.Rect) -> None:
    if not rect.is_empty:
        bounds[page] = bounds[page] | rect if page in bounds else rect


def _table_fragments(
    block: dict[str, object],
    page: int,
    tables: dict[tuple[int, ...], RenderedTable],
    parents: tuple[int, ...],
) -> None:
    if block.get("type") != 2 or not isinstance(block.get("index"), int):
        return
    path = (*parents, cast(int, block["index"]))
    if block.get("std") == "Table":
        table = tables.setdefault(path, RenderedTable())
        _include(table.bounds, page, _rect(block["bbox"]))
        for group in _children(block):
            rows = _children(group) if group.get("std") in {"THead", "TBody", "TFoot"} else [group]
            for block_row in rows:
                if block_row.get("std") != "TR" or not isinstance(block_row.get("index"), int):
                    continue
                row_index = cast(int, block_row["index"])
                if group is not block_row:
                    # Writer emits TR directly. Group-local indices cannot identify source rows.
                    continue
                row = table.rows.setdefault(row_index, RenderedRow())
                _include(row.bounds, page, _rect(block_row["bbox"]))
                for cell in _children(block_row):
                    if cell.get("std") not in {"TD", "TH"} or not isinstance(
                        cell.get("index"), int
                    ):
                        continue
                    spans = row.cells.setdefault(cast(int, cell["index"]), {}).setdefault(page, [])
                    # The cell's marked content includes math and text with separate spans.
                    spans.extend(_spans(cell))
    for child in _children(block):
        _table_fragments(child, page, tables, path)


def inspect_rendered_document(
    pdf: pymupdf.Document,
    *,
    inspect_group_paint: bool = False,
) -> RenderedDocument:
    """Use MuPDF's structured text indices to join fragments across physical pages."""
    tables: dict[tuple[int, ...], RenderedTable] = {}
    pages: dict[int, RenderedPage] = {}
    characters: Counter[str] = Counter()
    images: Counter[str] = Counter()
    has_labels = bool(pdf.get_page_labels())  # type: ignore[no-untyped-call]
    body_tags = {"Document", "Part", "Sect"}
    for i in range(pdf.page_count):
        number = i + 1
        page: pymupdf.Page = pdf.load_page(i)  # type: ignore[no-untyped-call]
        flags = pymupdf.TEXTFLAGS_DICT & ~pymupdf.TEXT_PRESERVE_IMAGES
        text = page.get_text("dict", flags=flags | pymupdf.TEXT_COLLECT_STRUCTURE)  # type: ignore[no-untyped-call]
        blocks = cast(list[dict[str, object]], text["blocks"])
        by_block = [_spans(block) for block in blocks]
        spans = tuple(span for text_spans in by_block for span in text_spans)
        body = [block for block in blocks if block.get("std") in body_tags]
        body_text = signature(
            " ".join(
                span.text
                for block, text_spans in zip(blocks, by_block, strict=True)
                if block.get("std") in body_tags
                for span in text_spans
            )
        )
        furniture = tuple(
            span
            for block, text_spans in zip(blocks, by_block, strict=True)
            if block.get("std") not in body_tags
            for span in text_spans
        )
        characters.update(signature("".join(span.text for span in spans)))
        images.update(image["digest"].hex() for image in page.get_image_info(hashes=True))
        paragraphs = tuple(p for block in body for p in _paragraphs(block))
        paths = page.get_drawings()
        drawings = tuple(
            (path["rect"], path.get("fill"))
            for path in paths
            if path.get("rect") and path.get("type") in {"f", "s", "fs"}
        )
        marks = (
            tuple(
                _rect(bbox)
                for kind, bbox in page.get_bboxlog()  # type: ignore[no-untyped-call]
                if kind in {"fill-text", "stroke-text", "fill-image", "fill-shade"}
            )
            if inspect_group_paint
            else ()
        )
        pages[number] = RenderedPage(
            page.rect,
            spans,
            body_text,
            drawings,
            marks,
            paragraphs,
            furniture,
            page.get_label() if has_labels else None,  # type: ignore[no-untyped-call]
        )
        for block in body:
            _table_fragments(block, number, tables, ())
    fingerprint = {
        "text_sha256": sha256_text(repr(sorted(characters.items()))),
        "images_sha256": sha256_text(repr(sorted(images.items()))),
    }
    return RenderedDocument(pages, tuple(tables.values()), fingerprint)
