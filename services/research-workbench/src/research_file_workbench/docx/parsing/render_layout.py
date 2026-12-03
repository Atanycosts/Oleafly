"""Source geometry and stable locators for checks against a rendered DOCX."""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass, replace
from io import BytesIO
from xml.etree.ElementTree import Element
from zipfile import ZipFile

from research_file_workbench.docx.parsing.fields import read_fields
from research_file_workbench.docx.parsing.markup_compatibility import parse_docx_xml
from research_file_workbench.docx.parsing.package import package_part_names, read_relationships
from research_file_workbench.docx.parsing.revision_text import RevisionText
from research_file_workbench.docx.xml_support import (
    MATH_NAMESPACE,
    OFFICE_RELATIONSHIP_NAMESPACE,
    WORD_NAMESPACE,
    WORDPROCESSING_DRAWING_NAMESPACE,
    first_child,
    integer_attribute,
    iter_selected,
    on_off_value,
    paragraph_content,
    paragraphs,
    region_for_part,
    selected_children,
    string_attribute,
    tag_local_name,
    text_from_element,
    text_token,
)

MAIN = "/word/document.xml"
W = f"{{{WORD_NAMESPACE}}}"
WP = f"{{{WORDPROCESSING_DRAWING_NAMESPACE}}}"
WPG = "{http://schemas.microsoft.com/office/word/2010/wordprocessingGroup}"
WPS = "{http://schemas.microsoft.com/office/word/2010/wordprocessingShape}"
EMU_PER_POINT = 12700
_TABLE_CAPTION = re.compile(
    r"^(?:table\s+|表\s*)(?:[a-z]?\d+(?:[.-]\d+)*[a-z]?|[ivxlcdm]+)(?=$|\s*[.:：、–—-])",
    re.IGNORECASE,
)
_CONTINUATION_TITLE = re.compile(
    r"^(?:(?:s?\d+[a-z]?\s+table|table\s+[a-z]?\d+[a-z]?)[. :]*"
    r"\(?cont(?:inue[ds]?|\.)\)?\.?|(?:续表\s*\d*|表\s*\d+[（(]续[）)]))$",
    re.IGNORECASE,
)
_COMPLEX_ROW = {
    W + name
    for name in (
        "sdt",
        "ins",
        "del",
        "moveFrom",
        "moveTo",
        "vMerge",
        "hMerge",
        "trPrChange",
        "tbl",
        "sectPr",
    )
}


@dataclass(frozen=True)
class SourceRow:
    path: tuple[int, ...]
    cells: tuple[str, ...]
    header: bool
    header_declared: bool
    vertical_merge: bool
    horizontal_merge: bool
    continuation_title: bool
    repairable: bool


@dataclass(frozen=True)
class SourceTable:
    path: tuple[int, ...]
    caption: str
    rows: tuple[SourceRow, ...]
    section: int
    body_table: bool
    leading_header: bool
    width: float | None


@dataclass(frozen=True)
class SourceSection:
    path: tuple[int, ...]
    width: float | None
    height: float | None
    margins: tuple[float, float, float, float] | None
    gutter: float
    columns: tuple[tuple[float, float], ...]
    break_type: str
    title_page: bool
    mirrored: bool
    page_number_start: int | None
    page_number_format: str | None
    line_number_step: int
    furniture_distance: tuple[float | None, float | None]
    references: dict[tuple[str, str], str]
    first: tuple[str, ...]
    last: tuple[str, ...]
    empty: bool

    @property
    def continuous(self) -> bool:
        return self.break_type == "continuous"


@dataclass(frozen=True)
class SourceContainer:
    part: str
    path: tuple[int, ...]
    story: str
    text: str
    width: float | None = None
    height: float | None = None
    fill: tuple[float, float, float] | None = None
    x_offset: float | None = None
    x_reference: str | None = None
    fixed: bool = False
    group_path: tuple[int, ...] | None = None
    group_offset: tuple[float, float] | None = None
    text_expected: bool = True


@dataclass(frozen=True)
class SourcePageField:
    prefix: str
    suffix: str


@dataclass(frozen=True)
class SourceExactParagraph:
    path: tuple[int, ...]
    text: str


@dataclass(frozen=True)
class SourceLayout:
    sections: tuple[SourceSection, ...]
    tables: tuple[SourceTable, ...]
    body_paragraphs: tuple[str, ...]
    containers: tuple[SourceContainer, ...]
    even_and_odd: bool
    page_fields: dict[str, tuple[SourcePageField, ...]]
    exact_paragraphs: tuple[SourceExactParagraph, ...]


def _paths(
    element: Element, path: tuple[int, ...] = (0,)
) -> Iterator[tuple[Element, tuple[int, ...]]]:
    yield element, path
    for index, child in enumerate(element):
        yield from _paths(child, (*path, index))


def _val(element: Element | None, key: str = "val") -> str | None:
    return string_attribute(element, WORD_NAMESPACE, key)


def _measure(element: Element | None, name: str, unit: int = 20) -> float | None:
    v = integer_attribute(element, WORD_NAMESPACE, name)
    return v / unit if v is not None else None


def _section(
    node: Element,
    path: tuple[int, ...],
    anchors: list[str],
    inherited: dict[tuple[str, str], str],
    relationships: dict[str, str],
    mirrored: bool,
    empty: bool,
) -> SourceSection:
    page, margin = first_child(node, "pgSz"), first_child(node, "pgMar")
    width, height = _measure(page, "w"), _measure(page, "h")
    left, top, right, bottom = (
        _measure(margin, side) for side in ("left", "top", "right", "bottom")
    )
    margins = (
        (left, top, right, bottom)
        if left is not None and top is not None and right is not None and bottom is not None
        else None
    )
    gutter = _measure(margin, "gutter") or 0
    cols = first_child(node, "cols")
    count = integer_attribute(cols, WORD_NAMESPACE, "num") or 1
    columns: list[tuple[float, float]] = []
    if margins and width is not None and 1 <= count <= 45:
        text_width = width - margins[0] - margins[2] - gutter
        gap = _measure(cols, "space")
        explicit = list(cols.findall(W + "col")) if cols is not None else []
        if explicit and _val(cols, "equalWidth") in {"0", "false", "off"}:
            start = 0.0
            for entry in explicit:
                col_width = _measure(entry, "w")
                if col_width is None or col_width <= 0:
                    columns.clear()
                    break
                columns.append((start, start + col_width))
                start += col_width + (_measure(entry, "space") or 0)
        else:
            gap = gap if gap is not None else 36
            col_width = (text_width - (count - 1) * gap) / count
            columns = [
                (i * (col_width + gap), i * (col_width + gap) + col_width)
                for i in range(count)
                if col_width > 0
            ]
    refs = dict(inherited)
    for role in ("header", "footer"):
        for ref in node.findall(W + role + "Reference"):
            kind = _val(ref, "type")
            rel = ref.get(f"{{{OFFICE_RELATIONSHIP_NAMESPACE}}}id")
            if kind is not None and rel is not None:
                refs[role, kind] = relationships.get(rel, "")
    page_numbering = first_child(node, "pgNumType")
    line_numbers = first_child(node, "lnNumType")
    return SourceSection(
        path,
        width,
        height,
        margins,
        gutter,
        tuple(columns),
        _val(first_child(node, "type")) or "nextPage",
        on_off_value(first_child(node, "titlePg")),
        mirrored or on_off_value(first_child(node, "bidi")),
        integer_attribute(page_numbering, WORD_NAMESPACE, "start"),
        _val(page_numbering, "fmt"),
        integer_attribute(line_numbers, WORD_NAMESPACE, "countBy") or 0,
        (_measure(margin, "header"), _measure(margin, "footer")),
        refs,
        tuple(anchors[:5]),
        tuple(anchors[-5:]),
        empty,
    )


def _visible_text(element: Element, revisions: RevisionText) -> str:
    text = text_from_element(element)
    accepted = revisions.project(element, text)
    return text if accepted is None else accepted.text or ""


def _paragraph_text(content: list[Element]) -> str:
    return "".join(text_token(n) for n in content if not n.tag.startswith(f"{{{MATH_NAMESPACE}}}"))


def _page_fields(roots: dict[str, Element]) -> dict[str, tuple[SourcePageField, ...]]:
    stories = {
        name: root for name, root in roots.items() if region_for_part(name) in {"header", "footer"}
    }
    observed: dict[str, list[SourcePageField]] = {}
    story_paragraphs = {name: paragraphs(root) for name, root in stories.items()}
    for field in read_fields(stories)[0]:
        if field.nested_level or not re.fullmatch(
            r"page(?:\s+\\\*\s+(?:mergeformat|charformat))*", field.instruction, re.IGNORECASE
        ):
            continue
        number = int(field.node_locator.rsplit("[", 1)[1][:-1])
        paragraph, _ = story_paragraphs[field.part_path][number - 1]
        text = _paragraph_text(paragraph_content(paragraph)).strip()
        cached = field.result_text.strip()
        if not text:
            prefix, suffix = "", ""
        elif cached and text.count(cached) == 1:
            prefix, _, suffix = text.partition(cached)
        else:
            continue
        observed.setdefault("/" + field.part_path, []).append(SourcePageField(prefix, suffix))
    return {part: tuple(fields) for part, fields in observed.items()}


def _style_carries_row_rule(styles: Element | None, table: Element) -> bool:
    if styles is None:
        return False
    by_id = {
        name: s
        for s in styles.findall(W + "style")
        if _val(s, "type") == "table" and (name := _val(s, "styleId"))
    }
    name = _val(first_child(first_child(table, "tblPr"), "tblStyle"))
    name = name or next((key for key, s in by_id.items() if _val(s, "default") == "1"), None)
    seen: set[str] = set()
    while name and name not in seen:
        seen.add(name)
        style = by_id.get(name)
        if style is None:
            return True
        if any(prop.find(W + "cantSplit") is not None for prop in style.iter(W + "trPr")):
            return True
        name = _val(first_child(style, "basedOn"))
    return bool(name)


def _source_tables(
    body: Element,
    paths: dict[Element, tuple[int, ...]],
    sections: dict[Element, int],
    revisions: RevisionText,
    styles: Element | None,
    protected: bool,
) -> Iterator[SourceTable]:
    body_children = list(selected_children(body))
    preceding: dict[Element, str] = {}
    previous = ""
    for element in body_children:
        if element.tag == W + "p":
            text = " ".join(_visible_text(element, revisions).split())
            if text:
                style = _val(first_child(first_child(element, "pPr"), "pStyle"))
                previous = text if _TABLE_CAPTION.match(text) or style == "TableCaption" else ""
        elif element.tag == W + "tbl":
            preceding[element] = previous[:130]
            previous = ""
        else:
            previous = ""
        for table in (node for node in iter_selected(element) if node.tag == W + "tbl"):
            props = first_child(table, "tblPr")
            width = first_child(props, "tblW")
            rows: list[SourceRow] = []
            in_body = table is element and first_child(props, "tblpPr") is None
            can_repair = in_body and not protected and not _style_carries_row_rule(styles, table)
            for row in (child for child in selected_children(table) if child.tag == W + "tr"):
                row_props = first_child(row, "trPr")
                cells = [child for child in selected_children(row) if child.tag == W + "tc"]
                repairable = (
                    can_repair
                    and first_child(row_props, "cantSplit") is None
                    and len(cells) >= 2
                    and row in table
                    and _val(first_child(row_props, "trHeight"), "hRule") != "exact"
                    and not any(child.tag in _COMPLEX_ROW for child in iter_selected(row))
                    and not any(
                        first_child(first_child(cell, "tcPr"), "textDirection") is not None
                        or (_val(first_child(first_child(cell, "tcPr"), "gridSpan")) or "1") != "1"
                        for cell in cells
                    )
                )
                cell_text = tuple(_visible_text(cell, revisions) for cell in cells)
                nonempty = [" ".join(text.split()) for text in cell_text if text.strip()]
                header = first_child(row_props, "tblHeader")
                rows.append(
                    SourceRow(
                        paths[row],
                        cell_text,
                        on_off_value(header),
                        header is not None,
                        any(cell.find(f"{W}tcPr/{W}vMerge") is not None for cell in cells),
                        any(
                            cell.find(f"{W}tcPr/{W}hMerge") is not None
                            or (_val(cell.find(f"{W}tcPr/{W}gridSpan")) or "1") != "1"
                            for cell in cells
                        ),
                        len(nonempty) == 1
                        and _CONTINUATION_TITLE.fullmatch(nonempty[0]) is not None,
                        repairable,
                    )
                )
            look = first_child(props, "tblLook")
            first_row = _val(look, "firstRow")
            mask = _val(look)
            styled_header = first_row in {"1", "on", "true"} or (
                first_row is None
                and mask is not None
                and re.fullmatch(r"[0-9a-fA-F]{4}", mask) is not None
                and bool(int(mask, 16) & 0x20)
            )
            yield SourceTable(
                paths[table],
                preceding.get(table, ""),
                tuple(rows),
                sections.get(element, 0),
                in_body,
                styled_header,
                _measure(width, "w") if _val(width, "type") == "dxa" else None,
            )


def _drawing_container(
    part: str,
    story: str,
    owner: Element,
    path: tuple[int, ...],
    text: str,
    shape: Element | None,
) -> SourceContainer:
    extent = first_child(owner, "extent")
    body = first_child(shape, "bodyPr")
    props = first_child(shape, "spPr")
    shade = first_child(first_child(props, "solidFill"), "srgbClr")
    color = _val(shade)
    fill = (
        tuple(int(color[i : i + 2], 16) / 255 for i in (0, 2, 4))
        if color and re.fullmatch(r"[\da-fA-F]{6}", color)
        else None
    )
    if fill is not None:
        fill = (fill[0], fill[1], fill[2])
    position = first_child(owner, "positionH")
    offset = first_child(position, "posOffset")
    x = (
        float(offset.text) / EMU_PER_POINT
        if offset is not None and offset.text and re.fullmatch(r"-?\d+", offset.text)
        else None
    )
    if owner.tag in {WP + "anchor", WP + "inline"}:
        fixed = body is not None and first_child(body, "noAutofit") is not None
        return SourceContainer(
            part,
            path,
            story,
            text,
            _measure(extent, "cx", EMU_PER_POINT),
            _measure(extent, "cy", EMU_PER_POINT),
            fill,
            x,
            _val(position, "relativeFrom"),
            fixed,
        )
    # VML fallback uses point dimensions on the shape.
    style = dict(
        term.strip().split(":", 1) for term in owner.get("style", "").split(";") if ":" in term
    )

    def points(value: str) -> float | None:
        match = re.fullmatch(r"(-?(?:\d+(?:\.\d+)?|\.\d+))pt", value.strip())
        return float(match[1]) if match else None

    vml_fill = owner.get("fillcolor", "").removeprefix("#")
    rgb = (
        tuple(int(vml_fill[i : i + 2], 16) / 255 for i in (0, 2, 4))
        if re.fullmatch(r"[\da-fA-F]{6}", vml_fill)
        else None
    )
    return SourceContainer(
        part,
        path,
        story,
        text,
        points(style.get("width", "")),
        points(style.get("height", "")),
        (rgb[0], rgb[1], rgb[2]) if rgb else None,
        points(style.get("margin-left", "")),
        "column",
        style.get("mso-fit-shape-to-text") != "t",
    )


def _group_geometry(
    group: Element, shape: Element
) -> tuple[float, float, tuple[float, float]] | None:
    parent = first_child(first_child(group, "grpSpPr"), "xfrm")
    child = first_child(first_child(shape, "spPr"), "xfrm")
    if group.tag != WPG + "wgp" or any(
        _val(transform, "rot") not in {None, "0"}
        or _val(transform, "flipH") in {"true", "1"}
        or _val(transform, "flipV") in {"true", "1"}
        for transform in (parent, child)
    ):
        return None

    def axis(position: str, length: str) -> tuple[float, float] | None:
        outer = _measure(first_child(parent, "ext"), length, EMU_PER_POINT)
        domain = _measure(first_child(parent, "chExt"), length, 1)
        origin = _measure(first_child(parent, "chOff"), position, 1)
        start = _measure(first_child(child, "off"), position, 1)
        size = _measure(first_child(child, "ext"), length, 1)
        if not outer or not domain or not size or origin is None or start is None:
            return None
        scale = outer / domain
        return size * scale, (start - origin) * scale

    x, y = axis("x", "cx"), axis("y", "cy")
    return (x[0], y[0], (x[1], y[1])) if x is not None and y is not None else None


def _declares_hidden_text(root: Element) -> bool:
    return any(
        child.tag in {W + "vanish", W + "webHidden"} and on_off_value(child)
        for child in iter_selected(root)
    )


def _containers(roots: dict[str, Element]) -> Iterator[SourceContainer]:
    styles = roots.get("word/styles.xml")
    hidden_styles = styles is not None and _declares_hidden_text(styles)
    for name, root in roots.items():
        story = region_for_part(name)
        if story not in {"header", "footer", "body"}:
            continue
        part = "/" + name
        paths = dict(_paths(root))
        selected = tuple(iter_selected(root))
        parents = {child: parent for parent in selected for child in selected_children(parent)}
        revisions = RevisionText(root)
        if story != "body":
            for p, in_box in paragraphs(root):
                if in_box:
                    continue
                content = paragraph_content(p)
                if any(n.tag in {W + "fldSimple", W + "fldChar", W + "instrText"} for n in content):
                    continue
                text = "".join(text_token(n) for n in content).strip()
                accepted = revisions.project(p, text, paragraph_only=True)
                if accepted is not None:
                    text = accepted.text or ""
                if len(text.strip()) >= 4:
                    yield SourceContainer(part, paths[p], story, text)
        for node in selected:
            if node.tag != W + "txbxContent":
                continue
            text = _visible_text(node, revisions).strip()
            if not text:
                continue
            owner = parents.get(node)
            shape = parents.get(owner) if owner is not None and owner.tag == WPS + "txbx" else None
            group = parents.get(shape) if shape is not None else None
            vml_textbox = (
                owner if owner is not None and tag_local_name(owner.tag) == "textbox" else None
            )
            while owner is not None and owner.tag not in {WP + "anchor", WP + "inline"}:
                if vml_textbox is not None and tag_local_name(owner.tag) in {
                    "shape",
                    "rect",
                    "roundrect",
                }:
                    break
                owner = parents.get(owner)
            if owner is not None:
                item = _drawing_container(
                    part,
                    story,
                    owner,
                    paths[node],
                    text,
                    shape,
                )
                if group is not None and group.tag in {WPG + "wgp", WPG + "grpSp"}:
                    assert shape is not None
                    geometry = _group_geometry(group, shape)
                    width, height, offset = geometry if geometry is not None else (None, None, None)
                    item = replace(
                        item,
                        group_path=paths[group],
                        group_offset=offset,
                        width=width,
                        height=height,
                        text_expected=not (
                            hidden_styles
                            or _declares_hidden_text(node)
                            or any(
                                tag_local_name(child.tag) == "cNvPr"
                                and _val(child, "hidden") in {"1", "true"}
                                for shape_owner in (owner, shape)
                                for child in selected_children(shape_owner)
                            )
                        ),
                    )
                yield item


def read_render_layout_source(source: bytes) -> SourceLayout:
    with ZipFile(BytesIO(source)) as archive:
        names = package_part_names(archive)
        roots = {
            name: parse_docx_xml(archive.read(name))
            for name in names
            if name in {"word/styles.xml", "word/settings.xml"}
            or (name.startswith("word/_rels/") and name.endswith(".rels"))
            or region_for_part(name) is not None
        }
    root = roots[MAIN[1:]]
    paths = dict(_paths(root))
    body = root.find(W + "body")
    if body is None:
        raise ValueError("The DOCX has no main document body for layout inspection.")
    settings = roots.get("word/settings.xml")
    mirrored = on_off_value(first_child(settings, "mirrorMargins")) or on_off_value(
        first_child(settings, "gutterAtTop")
    )
    protected = on_off_value(first_child(settings, "documentProtection"))
    relations, _ = read_relationships(names, roots)
    main_relationships = {
        r.relationship_id: "/" + r.resolved_target
        for r in relations
        if r.source_part == MAIN[1:] and r.resolved_target
    }
    sections: list[SourceSection] = []
    by_block: dict[Element, int] = {}
    anchors: list[str] = []
    exact_paragraphs: list[SourceExactParagraph] = []
    has_content = False
    revisions = RevisionText(root)
    for node in selected_children(body):
        by_block[node] = len(sections)
        boundary = node if node.tag == W + "sectPr" else node.find(f"{W}pPr/{W}sectPr")
        if node.tag == W + "p":
            content = paragraph_content(node)
            text = "".join(text_token(n) for n in content).strip()
            spacing = first_child(first_child(node, "pPr"), "spacing")
            if _val(spacing, "lineRule") == "exact" and _measure(spacing, "line"):
                plain = _paragraph_text(content).strip()
                if len(plain) >= 12 and not any(
                    n.tag in {W + "ins", W + "del", W + "moveFrom", W + "moveTo"} for n in content
                ):
                    exact_paragraphs.append(SourceExactParagraph(paths[node], plain))
            has_content |= bool(text) or any(
                child.tag
                in {W + "drawing", W + "pict", W + "object", W + "fldSimple", W + "fldChar"}
                for child in content
            )
            if len(text) >= 28:
                anchors.append(text[:160])
        elif node.tag != W + "sectPr":
            has_content = True
        if boundary is not None:
            sections.append(
                _section(
                    boundary,
                    paths[boundary],
                    anchors,
                    sections[-1].references if sections else {},
                    main_relationships,
                    mirrored,
                    not has_content,
                )
            )
            anchors = []
            has_content = False
    tables = tuple(
        _source_tables(body, paths, by_block, revisions, roots.get("word/styles.xml"), protected)
    )
    body_paragraphs: tuple[str, ...] = ()
    if any(not table.body_table for table in tables):
        table_paths = {table.path for table in tables}
        body_paragraphs = tuple(
            text
            for paragraph, in_box in paragraphs(body)
            if not in_box
            and not any(
                paths[paragraph][:i] in table_paths for i in range(3, len(paths[paragraph]))
            )
            and (text := "".join(text_token(node) for node in paragraph_content(paragraph))).strip()
        )
    return SourceLayout(
        tuple(sections),
        tables,
        body_paragraphs,
        tuple(_containers(roots)),
        on_off_value(first_child(settings, "evenAndOddHeaders")),
        _page_fields(roots),
        tuple(exact_paragraphs),
    )
