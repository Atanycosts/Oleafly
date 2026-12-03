"""Compare saved DOCX layout anchors with the PDF produced for those exact bytes."""

from __future__ import annotations

import re
from bisect import bisect_left
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal, cast

import pymupdf

from research_file_workbench.common.json_io import JsonObject
from research_file_workbench.docx.parsing.render_layout import (
    MAIN,
    SourceContainer,
    SourceLayout,
    SourceRow,
    SourceSection,
    SourceTable,
    read_render_layout_source,
)
from research_file_workbench.docx.render_layout_pdf import (
    RenderedDocument,
    RenderedPage,
    RenderedParagraph,
    RenderedRow,
    RenderedTable,
    TextSpan,
    inspect_rendered_document,
    signature,
)

LAYOUT_METHOD_VERSION = "docx-render-layout-1.5.0"
_GEOMETRY_TOLERANCE = 2.0  # Glyph extents and stroke widths can exceed the source box.


def _coordinates(rect: pymupdf.Rect) -> tuple[float, float, float, float]:
    return rect.x0, rect.y0, rect.x1, rect.y1


def _bbox(rect: pymupdf.Rect) -> list[float]:
    return [round(x, 2) for x in _coordinates(rect)]


@dataclass
class LayoutReport:
    document: RenderedDocument
    findings: list[JsonObject]
    rows: list[JsonObject]
    tables: list[JsonObject]
    repeated_header_spans: dict[int, set[int]]

    def add(
        self,
        code: str,
        reason: str,
        pages: Iterable[int],
        *,
        path: tuple[int, ...],
        part: str = MAIN,
        label: str | None = None,
        bbox: list[float] | None = None,
        repair: JsonObject | None = None,
        **details: object,
    ) -> None:
        self.findings.append(
            {
                "code": code,
                "reason": reason,
                "pages": sorted(set(pages)),
                "object_id": f"{part}#{'.'.join(map(str, path))}",
                "location": {"part": part, "path": list(path)},
                **({"label": label} if label else {}),
                **({"bbox": bbox} if bbox else {}),
                **({"repair": repair} if repair is not None else {}),
                **details,
            }
        )

    def result(self) -> JsonObject:
        return {
            "method_version": LAYOUT_METHOD_VERSION,
            "findings": self.findings,
            "rows": self.rows,
            "tables": self.tables,
            "content_fingerprint": {
                **self.document.content_fingerprint,
                "text_without_repeat_headers_sha256": self.document.text_without_repeated_headers(
                    self.repeated_header_spans
                ),
            },
        }


def _anchor_page(anchors: Iterable[str], pages: dict[int, RenderedPage]) -> int | None:
    for text in anchors:
        token = signature(text)
        if len(token) < 20:
            continue
        matches = [number for number, page in pages.items() if token in page.body_text]
        if len(matches) == 1:
            return matches[0]
    return None


def _section_pages(source: SourceLayout, pages: dict[int, RenderedPage]) -> list[set[int]]:
    if not source.sections:
        return []
    starts = [1] + [_anchor_page(section.first, pages) for section in source.sections[1:]]
    ends = [_anchor_page(reversed(section.last), pages) for section in source.sections[:-1]] + [
        len(pages)
    ]
    # A content-free continuous section leaves no text anchor. When both adjacent
    # sections meet on the same page, its range is bounded by those anchors.
    for index, (section, following) in enumerate(
        zip(source.sections, source.sections[1:], strict=False)
    ):
        if (
            index
            and section.empty
            and section.continuous
            and following.continuous
            and ends[index - 1] is not None
            and ends[index - 1] == starts[index + 1]
        ):
            starts[index] = ends[index] = starts[index + 1]
    scopes: list[set[int]] = []
    for index, section in enumerate(source.sections):
        start, end = starts[index], ends[index]
        if start is None and section.continuous and index and ends[index - 1] is not None:
            start = ends[index - 1]
        if index + 1 < len(starts) and starts[index + 1] is not None and end is not None:
            next_start = cast(int, starts[index + 1])
            if end < next_start and source.sections[index + 1].break_type == "nextPage":
                end = next_start - 1
        scope = (
            set(range(start, end + 1))
            if start is not None and end is not None and start <= end
            else set()
        )
        scopes.append(scope)
    return scopes


def _match_score(source: SourceTable, rendered: RenderedTable) -> int:
    score = 0
    for index, source_row in enumerate(source.rows):
        row = rendered.rows.get(index)
        if row is None:
            continue
        for column, text in enumerate(source_row.cells):
            token = signature(text)
            if len(token) > 1 and token == row.cell_text(column):
                score += min(len(token), 32)
    return score


def _matched_tables(source: SourceLayout, rendered: RenderedDocument) -> dict[int, RenderedTable]:
    # Match both directions. Identical/repeated material is ambiguous even at a plausible ordinal.
    scores = [
        [_match_score(table, observed) for observed in rendered.tables] for table in source.tables
    ]
    result: dict[int, RenderedTable] = {}
    for index, row in enumerate(scores):
        top = max(row, default=0)
        if top < 4 or row.count(top) != 1:
            continue
        target = row.index(top)
        same_target = [candidate[target] for candidate in scores]
        if top == max(same_target) and same_target.count(top) == 1:
            result[index] = rendered.tables[target]
    return result


def _proof_of_row(source: SourceRow, observed: RenderedRow, *, split: bool) -> bool:
    if not observed.bounds:
        return False
    complete = [
        i
        for i, text in enumerate(source.cells)
        if signature(text) and signature(text) == observed.cell_text(i)
    ]
    if not complete:
        return False
    if split:
        # Two complete cells corroborate the row. Each tagged page must carry some
        # matched text, which can come from different cells on different pages.
        return len(complete) >= 2 and all(
            any(observed.cell_text(i, n) for i in complete) for n in observed.bounds
        )
    return len(complete) >= min(2, sum(bool(signature(text)) for text in source.cells))


def _full_row(source: SourceRow, observed: RenderedRow) -> bool:
    return all(signature(text) == observed.cell_text(i) for i, text in enumerate(source.cells))


def _paired_table_rules(
    page: RenderedPage, content: pymupdf.Rect, source_width: float | None
) -> pymupdf.Rect | None:
    top: list[pymupdf.Rect] = []
    bottom: list[pymupdf.Rect] = []
    for line, fill in page.drawings:
        if (
            fill is not None
            or line.height >= 2
            or line.width < content.width * 0.9
            or (
                line.width > content.width * 2
                and (source_width is None or abs(line.width - source_width) > 2)
            )
            or line.x0 > content.x0 + 2
            or line.x1 < content.x1 - 2
        ):
            continue
        if -8 <= line.y0 - content.y0 <= 2:
            top.append(line)
        if -2 <= line.y0 - content.y1 <= 8:
            bottom.append(line)
    pairs: dict[tuple[float, float], list[tuple[float, float]]] = defaultdict(list)
    for above in top:
        for below in bottom:
            if (
                below.y0 > above.y0
                and abs(above.x0 - below.x0) <= 2
                and abs(above.x1 - below.x1) <= 2
            ):
                extent = (min(above.x0, below.x0), max(above.x1, below.x1))
                pairs[extent].append((above.y0, below.y1))
    if len(pairs) != 1:
        return None
    [(left, right)] = pairs
    y = pairs[left, right]
    return pymupdf.Rect(left, min(top for top, _ in y), right, max(bottom for _, bottom in y))  # type: ignore[no-untyped-call]


def _table_overflow(
    table: SourceTable,
    rendered: RenderedTable,
    section: SourceSection,
    section_pages: set[int],
    report: LayoutReport,
    table_number: int,
    label: str,
) -> None:
    columns = _column_bounds(section)
    if not table.body_table or not columns or section.width is None:
        return
    overflow: dict[int, pymupdf.Rect] = {}
    for number, content in sorted(rendered.bounds.items()):
        page = report.document.pages[number]
        if (
            number not in section_pages
            or abs(section.width - page.rect.width) > _GEOMETRY_TOLERANCE
        ):
            continue
        rules = _paired_table_rules(page, content, table.width)
        rect = content | rules if rules is not None else content
        candidates = columns
        if len(columns) > 1:
            candidates = tuple((lo, hi) for lo, hi in columns if lo < rect.x1 and rect.x0 < hi)
            if len(candidates) > 1 and rules is not None:
                # Across a gutter, only a painted start edge aligned to a column
                # identifies the anchor. The first visible glyph need not be that edge.
                candidates = tuple(
                    (lo, hi) for lo, hi in candidates if abs(rect.x0 - lo) <= _GEOMETRY_TOLERANCE
                )
        if len(candidates) != 1:
            continue
        lo, hi = candidates[0]
        if rect.x1 > hi + _GEOMETRY_TOLERANCE or rect.x0 < lo - _GEOMETRY_TOLERANCE:
            overflow[number] = rect
    if overflow:
        report.add(
            "table_overflow",
            "The rendered table crosses its section column boundary.",
            overflow,
            path=table.path,
            table=table_number,
            label=label,
            bbox=_bbox(overflow[min(overflow)]),
        )


def _header_rows(source: SourceTable) -> int:
    count = 0
    for row in source.rows:
        if not row.header:
            break
        count += 1
    if not count and source.leading_header:
        count = 2 if len(source.rows) > 2 and source.rows[0].vertical_merge else 1
    return count


def _painted_header(
    page: RenderedPage, body: pymupdf.Rect, reference: list[TextSpan]
) -> tuple[Literal["missing", "verified", "ambiguous"], set[int]]:
    # Writer normally paints a repeat as an untagged artifact immediately above
    # the first tagged body row. Body rows and page headers cannot stand in for it.
    height = max(s.rect.y1 for s in reference) - min(s.rect.y0 for s in reference)
    band_top = body.y0 - max(36, height + 12)
    candidates = [
        (i, span)
        for i, span in enumerate(page.spans)
        if band_top <= span.baseline <= body.y0 + 1 and span.rect.y1 <= body.y0 + 3
    ]
    possible: list[list[tuple[int, TextSpan]]] = []
    for anchor in reference:
        exact = [
            (i, span)
            for i, span in candidates
            if span.text.strip() == anchor.text.strip()
            and abs(span.rect.x0 - anchor.rect.x0) <= _GEOMETRY_TOLERANCE
        ]
        possible.append(exact)
    if not any(possible):
        # A partial/incorrect line at the expected header position is ambiguous.
        if any(
            span.rect.y1 >= body.y0 - 8
            and any(abs(span.rect.x0 - anchor.rect.x0) <= 2 for anchor in reference)
            for _, span in candidates
        ):
            return "ambiguous", set()
        return "missing", set()
    if any(len(options) != 1 for options in possible):
        return "ambiguous", set()
    matches = [options[0] for options in possible]
    selected = {i for i, _ in matches}
    shifts = [
        span.baseline - anchor.baseline
        for (_, span), anchor in zip(matches, reference, strict=True)
    ]
    if (
        len(selected) != len(reference)
        or max(shifts) - min(shifts) > _GEOMETRY_TOLERANCE
        or abs(max(span.rect.y1 for _, span in matches) - body.y0) > 8
        or any(
            span.font != anchor.font
            or span.color != anchor.color
            or abs(span.rect.width - anchor.rect.width) > _GEOMETRY_TOLERANCE
            or abs(span.rect.height - anchor.rect.height) > _GEOMETRY_TOLERANCE
            for (_, span), anchor in zip(matches, reference, strict=True)
        )
    ):
        return "ambiguous", set()
    return "verified", selected


def _headers(
    source: SourceTable,
    rendered: RenderedTable,
    report: LayoutReport,
    number: int,
    label: str,
    count: int,
) -> JsonObject | None:
    pages = sorted(rendered.bounds)
    if len(pages) < 2 or not count:
        return None
    first, *continuations = pages
    leading = rendered.rows.get(0)
    reference: list[TextSpan] = []
    simple = count == 1 and not (source.rows[0].vertical_merge or source.rows[0].horizontal_merge)
    if (
        simple
        and leading is not None
        and set(leading.bounds) == {first}
        and _full_row(source.rows[0], leading)
    ):
        cells = [
            leading.cells.get(index, {}).get(first, [])
            for index, cell in enumerate(source.rows[0].cells)
            if signature(cell)
        ]
        if len(cells) >= 2 and all(len(cell_spans) == 1 for cell_spans in cells):
            reference = [cell_spans[0] for cell_spans in cells]
    complex_reference = [
        s
        for i in range(count)
        if (head := rendered.rows.get(i)) is not None and set(head.bounds) == {first}
        for by_page in head.cells.values()
        for s in by_page.get(first, ())
        if len(signature(s.text)) >= 3
    ]
    locations = {
        n: sorted(
            i
            for i, row in rendered.rows.items()
            if count <= i < len(source.rows) and not source.rows[i].header and n in row.bounds
        )
        for n in pages
    }

    def authored_title(index: int, n: int) -> bool:
        row = source.rows[index]
        observed = rendered.rows[index]
        if not row.continuation_title:
            return False
        return signature("".join(row.cells)) == "".join(
            observed.cell_text(i, n) for i in sorted(observed.cells)
        )

    verified: list[int] = []
    missing: list[int] = []
    for previous, n in zip(pages, continuations, strict=False):
        current_rows, previous_rows = locations[n], locations[previous]
        if (
            not current_rows
            or authored_title(current_rows[0], n)
            or (previous_rows and authored_title(previous_rows[-1], previous))
        ):
            continue
        body = min((rendered.rows[i].bounds[n] for i in current_rows), key=lambda rect: rect.y0)
        if reference:
            state, selected = _painted_header(report.document.pages[n], body, reference)
            if state == "missing":
                missing.append(n)
            elif state == "verified" and selected.isdisjoint(report.repeated_header_spans[n]):
                verified.append(n)
                report.repeated_header_spans[n].update(selected)
        elif not simple and len(complex_reference) >= 2:
            # A merged header can be recognized as absent when none of its
            # anchored labels is painted above the body. Partial or complete
            # repeats of merged headers do not yet qualify as positive proof.
            present = any(
                signature(span.text) == signature(anchor.text)
                and abs(span.rect.x0 - anchor.rect.x0) <= _GEOMETRY_TOLERANCE
                for span in report.document.pages[n].spans
                if body.y0 - 86 <= span.baseline < body.y0 + 1
                for anchor in complex_reference
            )
            if not present:
                missing.append(n)
    if missing:
        report.add(
            "table_header_missing",
            "The leading header is absent above the located continuation rows.",
            missing,
            path=source.path,
            table=number,
            label=label,
        )
    return {
        "row_count": count,
        "continuation_pages": continuations,
        "verified_pages": verified,
        "missing_pages": missing,
        "repairable": bool(
            reference
            and source.body_table
            and source.caption
            and source.leading_header
            and not source.rows[0].header_declared
            and source.rows[0].repairable
            and not any(
                row.header_declared or row.vertical_merge or row.continuation_title
                for row in source.rows
            )
            and missing == continuations
        ),
    }


def _table_findings(
    source: SourceLayout,
    ranges: list[set[int]],
    report: LayoutReport,
    mapped: dict[int, RenderedTable],
) -> None:
    for i, source_table in enumerate(source.tables):
        number = i + 1
        label = source_table.caption or f"Table {number} (document order)"
        table = mapped.get(i)
        table_evidence: JsonObject = {
            "part": MAIN,
            "path": list(source_table.path),
            "table": number,
            "row_count": len(source_table.rows),
            "pages": sorted(table.bounds) if table else [],
        }
        report.tables.append(table_evidence)
        if table is None:
            continue
        section = (
            source.sections[source_table.section]
            if source_table.section < len(source.sections)
            else None
        )
        if section:
            _table_overflow(
                source_table, table, section, ranges[source_table.section], report, number, label
            )
        header_rows = _header_rows(source_table)
        evidence = _headers(source_table, table, report, number, label, header_rows)
        if evidence is not None:
            table_evidence["header"] = evidence
        for index, source_row in enumerate(source_table.rows):
            row = table.rows.get(index)
            pages = sorted(row.bounds) if row is not None else []
            if row is None or not pages:
                continue
            split = len(pages) > 1
            if split and source_row.header:
                continue
            if not _proof_of_row(source_row, row, split=split):
                continue
            ref: JsonObject = {
                "part": MAIN,
                "path": list(source_row.path),
                "table": number,
                "row": index + 1,
            }
            full = _full_row(source_row, row)
            if full:
                report.rows.append({**ref, "pages": pages})
            if not split:
                continue
            repair = None
            if (
                source_row.repairable
                and full
                and section is not None
                and section.margins is not None
                and not section.mirrored
                and len(pages) == 2
                and pages[1] == pages[0] + 1
            ):
                next_page = report.document.pages[pages[1]]
                usable = next_page.rect.height - sum(abs(section.margins[j]) for j in (1, 3))
                # Require enough headroom before trialing the complete row on a fresh page.
                if sum(rect.height for rect in row.bounds.values()) + 8 < usable * 0.6:
                    repair = ref
            report.add(
                "table_row_split",
                "The same source row has rendered content on more than one page.",
                pages,
                path=source_row.path,
                table=number,
                row=index + 1,
                label=label,
                repair=repair,
            )
        for page_number in table.bounds:
            ordered = [
                table.rows[index].bounds[page_number]
                for index, row in enumerate(source_table.rows)
                if not row.vertical_merge
                and index in table.rows
                and page_number in table.rows[index].bounds
            ]
            if any(
                (before & after).height > 6
                for before, after in zip(ordered, ordered[1:], strict=False)
            ):
                report.add(
                    "table_row_overlap",
                    "Visible contents of adjacent tagged rows overlap.",
                    [page_number],
                    path=source_table.path,
                    table=number,
                    label=label,
                )


def _column_bounds(section: SourceSection) -> tuple[tuple[float, float], ...]:
    if not section.margins or section.mirrored:
        return ()
    edge = section.margins[0] + section.gutter
    return tuple((edge + left, edge + right) for left, right in section.columns)


def _layout_table_paint(
    source: SourceLayout, mapped: dict[int, RenderedTable]
) -> dict[int, set[TextSpan]]:
    paint: dict[int, Counter[TextSpan]] = defaultdict(Counter)
    for i, table in mapped.items():
        authored = source.tables[i]
        if authored.body_table:
            continue
        for j, row in table.rows.items():
            if j < len(authored.rows) and _full_row(authored.rows[j], row):
                for cell in row.cells.values():
                    for page, spans in cell.items():
                        paint[page].update(spans)
    if not paint:
        return {}
    cells = [signature(cell) for table in source.tables for row in table.rows for cell in row.cells]
    body = [signature(text) for text in source.body_paragraphs]
    # Writer can expose identical paint under a floating table and a neighboring P tag.
    return {
        page: {
            span
            for span, count in matches.items()
            if count == 1
            and len(token := signature(span.text)) >= 12
            and sum(token in cell for cell in cells) == 1
            and not any(token in paragraph for paragraph in body)
        }
        for page, matches in paint.items()
    }


def _line_number_paint(
    spans: list[TextSpan], *, step: int, left: float, top: float, bottom: float
) -> set[TextSpan]:
    body_baselines = sorted(
        {
            span.baseline
            for span in spans
            if span.rect.x0 >= left - 2 and any(c.isalpha() for c in span.text)
        }
    )
    by_style: dict[tuple[str, int], list[tuple[int, TextSpan]]] = defaultdict(list)
    for span in set(spans):
        if (
            top <= span.baseline <= bottom
            and left - 3 * span.size <= span.rect.x1 < left
            and re.fullmatch(r"[1-9][0-9]{0,8}", label_text := span.text.strip())
        ):
            by_style[span.font, span.color].append((int(label_text), span))
    result: set[TextSpan] = set()
    for observations in by_style.values():
        runs: list[list[tuple[int, TextSpan]]] = []
        for label, span in sorted(observations, key=lambda value: value[1].baseline):
            if not runs or (
                label != runs[-1][-1][0] + step
                or abs(span.rect.x1 - runs[-1][0][1].rect.x1) > 1
                or span.baseline <= runs[-1][-1][1].baseline + 0.5
            ):
                runs.append([])
            runs[-1].append((label, span))
        for run in runs:
            # Writer can number blank lines as well. Require two actual body baselines.
            aligned = 0
            for _, span in run:
                near = bisect_left(body_baselines, span.baseline - 1.5)
                if near < len(body_baselines) and body_baselines[near] <= span.baseline + 1.5:
                    aligned += 1
            if len(run) >= 3 and aligned >= 2:
                result.update(span for _, span in run)
    return result


def _story_band(page: RenderedPage, section: SourceSection | None, story: str) -> pymupdf.Rect:
    band = pymupdf.Rect(page.rect)  # type: ignore[no-untyped-call]
    if section is None or section.margins is None:
        return band
    if story == "header":
        band.y1 = max(abs(section.margins[1]), section.furniture_distance[0] or 0) + 6
    elif story == "footer":
        band.y0 = max(
            0, band.height - max(abs(section.margins[3]), section.furniture_distance[1] or 0) - 72
        )
    return band


def _variant(first: bool, alternates: bool, number: int) -> str:
    return "first" if first else "even" if alternates and number % 2 == 0 else "default"


def _number_from_furniture(
    page: RenderedPage, section: SourceSection, source: SourceLayout
) -> tuple[int | None, set[str]]:
    label = int(page.label) if page.label and re.fullmatch(r"[0-9]+", page.label) else None
    found: dict[str, set[int]] = defaultdict(set)
    for role in ("header", "footer"):
        fields = {
            (part, pattern)
            for (story, _), part in section.references.items()
            if story == role
            for pattern in source.page_fields.get(part, ())
        }
        if not fields or section.page_number_format not in {None, "decimal"}:
            continue
        lines: dict[float, list[TextSpan]] = defaultdict(list)
        band = _story_band(page, section, role)
        for span in page.furniture_spans:
            if not (band & span.rect).is_empty:
                lines[round(span.baseline, 1)].append(span)
        for line in lines.values():
            # A standalone field can share a baseline with unrelated footer furniture.
            for text in [
                _text_in(sorted(line, key=lambda span: span.rect.x0)),
                *(_text_in([s]) for s in line),
            ]:
                for part, pattern in fields:
                    match = re.fullmatch(
                        re.escape(signature(pattern.prefix))
                        + r"([0-9]+)"
                        + re.escape(signature(pattern.suffix)),
                        text,
                    )
                    if match is not None:
                        found[part].add(int(match[1]))
    numbers = {number for matches in found.values() for number in matches}
    if len(numbers) == 1:
        return next(iter(numbers)), set(found)
    return label, set()


def _observe_furniture(
    report: LayoutReport,
    page: int,
    role: str,
    section: SourceSection,
    first: bool,
    alternates: bool,
    displayed: int | None,
    stories: dict[str, set[str]],
    field_parts: set[str],
) -> set[str]:
    physical = _variant(first, alternates, page)
    numbered = _variant(first, alternates, displayed) if displayed is not None else None
    declared = {part for (story, _), part in section.references.items() if story == role and part}
    physical_part = section.references.get((role, physical)) or None
    displayed_part = (section.references.get((role, numbered)) or None) if numbered else None
    possible = {physical_part or ""}
    if numbered is not None:
        possible.add(displayed_part or "")
    elif alternates and not first:
        possible.update(
            section.references.get((role, variant), "") for variant in ("default", "even")
        )
    rendered = report.document.pages[page]
    band = _story_band(rendered, section, role)
    paint = [span for span in rendered.furniture_spans if not (band & span.rect).is_empty]
    visible = _text_in(paint)
    observed = {
        part
        for part in declared
        if (stories.get(part) or part in field_parts)
        and all(t in visible for t in stories.get(part, ()))
    }
    if len(observed) == 1:
        if observed.isdisjoint(possible):
            report.add(
                "section_furniture_mismatch",
                f"The painted {role} matches a different source variant on this physical page.",
                [page],
                path=section.path,
                label=role,
            )
        return observed
    return possible


def _section_findings(
    source: SourceLayout,
    ranges: list[set[int]],
    report: LayoutReport,
    layout_tables: dict[int, set[TextSpan]],
) -> tuple[dict[tuple[str, int], set[str]], dict[int, int]]:
    active: dict[tuple[str, int], set[str]] = {}
    members: dict[int, list[int]] = defaultdict(list)
    stories: dict[str, set[str]] = defaultdict(set)
    for item in source.containers:
        if item.story != "body" and (text := signature(item.text)):
            stories[item.part].add(text)
    numbers: dict[int, int | None] = {}
    previous_page = 0
    previous_number: int | None = 0
    for index, (section, scope) in enumerate(zip(source.sections, ranges, strict=True)):
        if not scope:
            previous_number = None
            continue
        start = min(scope)
        initial = section.page_number_start
        if initial is None and previous_number is not None:
            initial = previous_number + start - previous_page
        for number in sorted(scope):
            numbers.setdefault(number, None if initial is None else initial + number - start)
            members[number].append(index)
        previous_page = max(scope)
        previous_number = None if initial is None else initial + previous_page - start
    owners = {
        number: indices[0]
        for number, indices in members.items()
        if all(source.sections[i].continuous for i in indices[1:])
    }
    for index, (section, scope) in enumerate(zip(source.sections, ranges, strict=True)):
        columns = _column_bounds(section)
        mismatches: list[int] = []
        for number in sorted(scope):
            if owners.get(number) != index:
                continue
            page = report.document.pages[number]
            if section.references:
                painted_number, field_parts = _number_from_furniture(page, section, source)
                displayed = painted_number if painted_number is not None else numbers[number]
                for role in ("header", "footer"):
                    active[role, number] = _observe_furniture(
                        report,
                        number,
                        role,
                        section,
                        section.title_page and number == min(scope),
                        source.even_and_odd,
                        displayed,
                        stories,
                        field_parts,
                    )
            if (
                section.width is not None
                and section.height is not None
                and (
                    abs(page.rect.width - section.width) > _GEOMETRY_TOLERANCE
                    or abs(page.rect.height - section.height) > _GEOMETRY_TOLERANCE
                )
            ):
                mismatches.append(number)
            if len(members[number]) > 1 or not section.margins or not columns:
                continue
            floating_table_paint = layout_tables.get(number, set())
            paint = [
                span
                for para in page.body_paragraphs
                for span in para.spans
                if span not in floating_table_paint
            ]
            left, right = columns[0][0], columns[-1][1]
            top, bottom = abs(section.margins[1]), page.rect.height - abs(section.margins[3])
            if section.line_number_step > 0:
                numbers_in_margin = _line_number_paint(
                    paint,
                    step=section.line_number_step,
                    left=left,
                    top=top,
                    bottom=bottom,
                )
                paint = [span for span in paint if span not in numbers_in_margin]
            for span in paint:
                # Allow hanging punctuation and small glyph overhangs at column ends.
                tolerance = max(4, span.size + 2)
                crosses_gutter = any(
                    span.rect.x0 < before[1] - tolerance and span.rect.x1 > after[0] + tolerance
                    for before, after in zip(columns, columns[1:], strict=False)
                )
                if (
                    left - tolerance <= span.rect.x0
                    and span.rect.x1 <= right + tolerance
                    and top - tolerance <= span.baseline <= bottom + tolerance
                    and not crosses_gutter
                ):
                    continue
                report.add(
                    "section_body_overflow",
                    "Tagged body text crosses the declared body or column bounds.",
                    [number],
                    path=section.path,
                    bbox=_bbox(span.rect),
                )
                break
        if mismatches:
            report.add(
                "section_geometry",
                "The rendered page dimensions or orientation differ from the section.",
                mismatches,
                path=section.path,
            )
    return active, owners


def _text_in(spans: Iterable[TextSpan]) -> str:
    return signature(" ".join(span.text for span in spans))


def _nearby_spans(page: RenderedPage, rect: pymupdf.Rect) -> list[TextSpan]:
    return [
        span
        for span in page.spans
        if not (rect & span.rect).is_empty and rect.y0 <= span.baseline <= rect.y1 + 1
    ]


def _fixed_box_text(
    page: RenderedPage, box: pymupdf.Rect, expected: str
) -> tuple[list[TextSpan], list[TextSpan]]:
    inside = _nearby_spans(page, box)
    outside = []
    if expected not in _text_in(inside):
        below = [
            span
            for span in page.spans
            if box.y1 + 1 < span.baseline <= box.y1 + min(32, max(16, 1.75 * span.size))
            and box.x0 - 2 <= span.rect.x0 < box.x1 - 2
        ]
        # A nearby body sentence alone cannot prove overflow. Its preceding source text
        # must start inside the box and the complete text must be observed across the edge.
        for i, following in enumerate(inside):
            prefix = _text_in(inside[i:])
            if len(prefix) < 4 or not expected.startswith(prefix):
                continue
            for j in range(len(below)):
                tail = below[: j + 1]
                if (
                    abs(tail[0].rect.x0 - following.rect.x0) <= 6
                    and prefix + _text_in(tail) == expected
                ):
                    outside.append(tail)
    return inside, (outside[0] if len(outside) == 1 else [])


def _shape_candidates(
    container: SourceContainer,
    page: RenderedPage,
    band: pymupdf.Rect,
    section: SourceSection | None,
) -> list[pymupdf.Rect]:
    if container.width is None or container.height is None:
        return []
    allowed_x: list[float] = []
    if (
        section
        and section.margins
        and container.x_offset is not None
        and container.x_reference in {"page", "margin", "column"}
    ):
        if container.x_reference == "page":
            allowed_x = [container.x_offset]
        else:
            left = section.margins[0] + section.gutter
            starts = (
                [col[0] for col in section.columns] if container.x_reference == "column" else [0]
            )
            allowed_x = [left + start + container.x_offset for start in starts]
    return [
        rect
        for rect, fill in page.drawings
        if not (band & rect).is_empty
        and abs(rect.width - container.width) < 3
        and abs(rect.height - container.height) < 3
        and (not allowed_x or any(abs(rect.x0 - x) < 4 for x in allowed_x))
        and (
            container.fill is None
            or fill is not None
            and len(fill) == 3
            and max(abs(a - b) for a, b in zip(container.fill, fill, strict=True)) < 0.035
        )
    ]


type _GroupBox = tuple[int, pymupdf.Rect, tuple[pymupdf.Rect, ...]]


def _body_group_boxes(
    source: SourceLayout, pages: dict[int, RenderedPage]
) -> dict[SourceContainer, _GroupBox]:
    grouped: dict[tuple[str, tuple[int, ...]], list[SourceContainer]] = defaultdict(list)
    for item in source.containers:
        if item.story == "body" and item.group_path is not None:
            grouped[item.part, item.group_path].append(item)
    found: dict[SourceContainer, _GroupBox] = {}
    claims: Counter[tuple[int, tuple[float, float, float, float]]] = Counter()
    for items in grouped.values():
        if len(items) < 2 or any(
            item.group_offset is None or item.fill is None or not item.fixed for item in items
        ):
            continue
        offsets = [cast(tuple[float, float], item.group_offset) for item in items]
        locations = []
        for n, page in pages.items():
            candidates = [_shape_candidates(item, page, page.rect, None) for item in items]
            for anchor in candidates[0]:
                origin_x, origin_y = anchor.x0 - offsets[0][0], anchor.y0 - offsets[0][1]
                matches = [
                    [
                        box
                        for box in shapes
                        if abs(box.x0 - origin_x - x) <= _GEOMETRY_TOLERANCE
                        and abs(box.y0 - origin_y - y) <= _GEOMETRY_TOLERANCE
                    ]
                    for (x, y), shapes in zip(offsets, candidates, strict=True)
                ]
                if all(len(shapes) == 1 for shapes in matches):
                    boxes = tuple(shapes[0] for shapes in matches)
                    if len({_coordinates(box) for box in boxes}) == len(items):
                        locations.append((n, boxes))
        if len(locations) == 1:
            n, boxes = locations[0]
            claims.update((n, _coordinates(box)) for box in boxes)
            found.update((item, (n, box, boxes)) for item, box in zip(items, boxes, strict=True))
    return {
        item: (n, box, boxes)
        for item, (n, box, boxes) in found.items()
        if all(claims[n, _coordinates(sibling)] == 1 for sibling in boxes)
    }


def _group_box_blank(
    page: RenderedPage, box: pymupdf.Rect, group_boxes: tuple[pymupdf.Rect, ...]
) -> bool:
    # Text outlines and rasterized text can lack extractable spans. Other paint
    # inside the frame makes a completely missing text verdict unsafe.
    interior = pymupdf.Rect(  # type: ignore[no-untyped-call]
        box.x0 + 2, box.y0 + 2, box.x1 - 2, box.y1 - 2
    )
    marks = (
        *page.text_and_image_marks,
        *(rect for rect, _ in page.drawings if rect not in group_boxes),
    )
    return not any(not (interior & mark).is_empty for mark in marks)


def _container_findings(
    source: SourceLayout,
    active: dict[tuple[str, int], set[str]],
    owners: dict[int, int],
    report: LayoutReport,
) -> None:
    grouped_boxes = _body_group_boxes(source, report.document.pages)
    for item in source.containers:
        expected = signature(item.text)
        if not expected:
            continue
        group = grouped_boxes.get(item)
        candidates = (
            [group[0]]
            if group
            else [
                n
                for n in report.document.pages
                if item.story == "body" or active.get((item.story, n)) == {item.part}
            ]
        )
        missing: dict[int, list[float]] = {}
        overflow: dict[int, list[float]] = {}
        for n in candidates:
            page = report.document.pages[n]
            section = source.sections[owners[n]] if n in owners else None
            band = _story_band(page, section, item.story)
            if item.width and item.height:
                box: pymupdf.Rect | None = None
                if group is not None:
                    box = group[1]
                elif item.group_path is None:
                    shapes = _shape_candidates(item, page, band, section)
                    box = shapes[0] if len(shapes) == 1 else None
                if box is None:
                    continue
                spans, below = (
                    _fixed_box_text(page, box, expected)
                    if item.fixed
                    else (_nearby_spans(page, box), [])
                )
                actual = _text_in(spans)
                common = any(
                    len(token := signature(s.text)) >= 4 and token in expected for s in spans
                )
                complete = expected in actual
                if item.story == "body" and group is None and not common and not complete:
                    continue
                if item.text_expected and not complete and not below:
                    absent = (
                        group is not None and not spans and _group_box_blank(page, box, group[2])
                    )
                    if common or absent:
                        missing[n] = _bbox(box)
                tolerance = _GEOMETRY_TOLERANCE
                if (page.rect & box) != box or any(
                    signature(s.text) in expected
                    and (
                        s.rect.x0 < box.x0 - tolerance
                        or s.rect.x1 > box.x1 + tolerance
                        or s.baseline > box.y1 + tolerance
                    )
                    for s in [*spans, *below]
                ):
                    overflow[n] = _bbox(box)
            elif item.story != "body":
                spans = _nearby_spans(page, band)
                actual = _text_in(spans)
                if expected not in actual:
                    partial = next(
                        (
                            s
                            for s in spans
                            if len(token := signature(s.text)) >= 6 and token in expected
                        ),
                        None,
                    )
                    if partial is not None:
                        missing[n] = _bbox(partial.rect)
        if missing:
            report.add(
                "container_text_missing",
                "Expected text is missing from the located story or text box.",
                missing,
                part=item.part,
                path=item.path,
                bbox=missing[min(missing)],
            )
        if overflow:
            report.add(
                "container_overflow",
                "The located container or its text crosses its rendered boundaries.",
                overflow,
                part=item.part,
                path=item.path,
                bbox=overflow[min(overflow)],
            )


def _painted_paragraphs(report: LayoutReport, text: str) -> list[tuple[int, RenderedParagraph]]:
    token = signature(text)
    if len(token) < 12:
        return []
    return [
        (number, para)
        for number, page in report.document.pages.items()
        for para in page.body_paragraphs
        if token in para.text
    ]


def _body_line_findings(source: SourceLayout, report: LayoutReport) -> None:
    for item in source.exact_paragraphs:
        matches = _painted_paragraphs(report, item.text)
        if len(matches) != 1:
            continue
        page, para = matches[0]
        main_size = max(span.size for span in para.spans)
        overlap_scale = min(1.0, main_size / 10)
        baselines: dict[float, list[TextSpan]] = defaultdict(list)
        for span in para.spans:
            if span.size >= main_size * 0.8 and len(signature(span.text)) >= 2:
                previous = next(
                    (y for y in baselines if abs(y - span.baseline) < 0.5), span.baseline
                )
                baselines[previous].append(span)
        ordered = sorted(baselines)
        for y, next_y in zip(ordered, ordered[1:], strict=False):
            gap = next_y - y
            if gap >= main_size * 0.9:
                continue
            intersection = max(
                (a.rect & b.rect for a in baselines[y] for b in baselines[next_y]),
                key=lambda box: box.get_area(),
            )
            if intersection.height < 2 * overlap_scale or intersection.width < 8 * overlap_scale:
                continue
            report.add(
                "body_line_overlap",
                "Adjacent lines of the located fixed-spacing body paragraph overlap.",
                [page],
                path=item.path,
                bbox=_bbox(intersection),
            )
            break


def analyze_docx_render_layout(source_bytes: bytes, pdf: pymupdf.Document) -> JsonObject:
    """Find located layout defects and retain the evidence needed for pagination repairs."""
    source = read_render_layout_source(source_bytes)
    inspect_group_paint = any(
        item.group_path is not None and item.story == "body" for item in source.containers
    )
    report = LayoutReport(
        inspect_rendered_document(pdf, inspect_group_paint=inspect_group_paint),
        [],
        [],
        [],
        defaultdict(set),
    )
    ranges = _section_pages(source, report.document.pages)
    mapped_tables = _matched_tables(source, report.document)
    active, owners = _section_findings(
        source, ranges, report, _layout_table_paint(source, mapped_tables)
    )
    _table_findings(source, ranges, report, mapped_tables)
    _container_findings(source, active, owners, report)
    _body_line_findings(source, report)
    return report.result()
