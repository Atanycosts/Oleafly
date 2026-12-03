"""Synthetic DOCX and PDF pairs for source-bound layout observations."""

# mypy: disable-error-code="no-untyped-call"

from collections import defaultdict
from collections.abc import Callable
from typing import NamedTuple, cast

import pymupdf
import pytest

from research_file_workbench.common.json_io import JsonObject
from research_file_workbench.docx.render_layout import analyze_docx_render_layout
from tests.docx.test_package_query import RELATIONSHIP, WORD, package, relationships

_PORTRAIT = (612, 792)
_LANDSCAPE = (792, 612)
_HEADER = "International Hydrology Journal"
_TABLE_LABELS = ("Metric name", "Measured result")
_RED = (0.8, 0.0, 0.0)
_BOX_WIDTH = 235
_BOX_HEIGHT = 28
_AUTHOR_BODY = "Department of Water Resources"
_AUTHOR_HEADING = "About Author"


def _paragraph(text: str) -> str:
    return f"<w:p><w:r><w:t>{text}</w:t></w:r></w:p>"


def _section(
    size: tuple[int, int], refs: str = "", *, first_page: bool = False, properties: str = ""
) -> str:
    width, height = size
    orientation = "landscape" if width > height else "portrait"
    return (
        f'<w:sectPr>{refs}<w:pgSz w:w="{20 * width}" w:h="{20 * height}" '
        f'w:orient="{orientation}"/>'
        '<w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/>'
        + ("<w:titlePg/>" if first_page else "")
        + properties
        + "</w:sectPr>"
    )


def _source(
    body: str,
    *,
    size: tuple[int, int] = _PORTRAIT,
    stories: tuple[tuple[str, str, str], ...] = (),
    first_page: bool = False,
    settings: str = "",
    section_properties: str = "",
    raw_stories: dict[str, str] | None = None,
) -> bytes:
    refs = []
    entries: list[tuple[str, str, str, str | None]] = []
    parts: dict[str, bytes | str] = {}
    for index, (role, kind, text) in enumerate(stories, start=1):
        ref = f"rId{index}"
        target = f"{role}{index}.xml"
        refs.append(f'<w:{role}Reference w:type="{kind}" r:id="{ref}"/>')
        entries.append((ref, f"{RELATIONSHIP}/{role}", target, None))
        parts[f"word/{target}"] = (raw_stories or {}).get(target) or _boxed_story(
            "hdr" if role == "header" else "ftr", text
        )
    if settings:
        parts["word/settings.xml"] = f'<w:settings xmlns:w="{WORD}">{settings}</w:settings>'
        entries.append(("rIdSettings", f"{RELATIONSHIP}/settings", "settings.xml", None))
    return package(
        document=(
            f'<w:document xmlns:w="{WORD}" xmlns:r="{RELATIONSHIP}">'
            f"<w:body>{body}"
            + _section(size, "".join(refs), first_page=first_page, properties=section_properties)
            + "</w:body></w:document>"
        ),
        relationships=relationships(*entries),
        extra=parts,
    )


def _boxed_story(tag: str, text: str) -> str:
    return (
        f'<w:{tag} xmlns:w="{WORD}" '
        'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
        '<w:p><w:r><w:drawing><wp:anchor><wp:positionH relativeFrom="page">'
        f"<wp:posOffset>{72 * 12700}</wp:posOffset></wp:positionH>"
        f'<wp:extent cx="{_BOX_WIDTH * 12700}" cy="{_BOX_HEIGHT * 12700}"/>'
        "<a:graphic><a:graphicData><wps:wsp>"
        '<wps:spPr><a:solidFill><a:srgbClr val="CC0000"/></a:solidFill></wps:spPr>'
        f"<wps:txbx><w:txbxContent>{_paragraph(text)}</w:txbxContent></wps:txbx>"
        "<wps:bodyPr><a:noAutofit/></wps:bodyPr>"
        f"</wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p></w:{tag}>"
    )


def _add_box(page: pymupdf.Page, y: int, text: str) -> None:
    page.draw_rect((72, y, 72 + _BOX_WIDTH, y + _BOX_HEIGHT), width=0, fill=_RED)
    page.insert_text((80, y + 18), text, color=(1, 1, 1))


def _inspect(source: bytes, paint: Callable[[pymupdf.Document], None]) -> JsonObject:
    with pymupdf.open() as pdf:
        paint(pdf)
        output = pdf.tobytes()
    with pymupdf.open(stream=output, filetype="pdf") as pdf:
        return analyze_docx_render_layout(source, pdf)


@pytest.mark.parametrize(("role", "y"), [("header", 18), ("footer", 732)])
def test_missing_text_is_bound_to_the_story_box_and_page(role: str, y: int) -> None:
    source = _source(_paragraph(_HEADER), stories=((role, "default", _HEADER),))

    def paint(pdf: pymupdf.Document) -> None:
        for page_number in (1, 2, 3):
            page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
            page.insert_text((72, 360), _HEADER)
            _add_box(page, y, "Hydrology Journal" if page_number == 2 else _HEADER)

    result = _inspect(source, paint)

    [finding] = cast(list[JsonObject], result["findings"])
    assert finding["code"] == "container_text_missing"
    assert finding["pages"] == [2]
    assert finding["bbox"] == [72, y, 72 + _BOX_WIDTH, y + _BOX_HEIGHT]
    assert "severity" not in finding
    part = f"/word/{role}1.xml"
    assert finding["location"] == {"part": part, "path": [0, 0, 0, 0, 0, 2, 0, 0, 1, 0]}


def test_header_story_uses_the_first_even_and_default_page_references() -> None:
    source = _source(
        _paragraph("Manuscript content"),
        stories=(
            ("header", "first", "First page heading"),
            ("header", "even", "Even page heading"),
            ("header", "default", "Odd page heading"),
        ),
        first_page=True,
        settings="<w:evenAndOddHeaders/>",
    )

    def paint(pdf: pymupdf.Document) -> None:
        for header in (
            "First page heading",
            "Even page heading",
            "Odd page heading",
            "Even page heading",
        ):
            page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
            _add_box(page, 18, header)

    result = _inspect(source, paint)

    assert result["findings"] == []


def test_header_story_without_a_located_section_produces_no_finding() -> None:
    first = "The first section is printed on the first page"
    second = "The second section begins on a separate page"
    body = f"<w:p><w:pPr>{_section(_PORTRAIT)}</w:pPr><w:r><w:t>{first}</w:t></w:r></w:p>"
    source = _source(body + _paragraph(second), stories=(("header", "default", _HEADER),))

    def paint(pdf: pymupdf.Document) -> None:
        for text in (first, second):
            page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
            page.insert_text((72, 360), text)

    result = _inspect(source, paint)

    assert result["findings"] == []


def test_landscape_source_section_detects_a_portrait_pdf_page() -> None:
    source = _source(_paragraph("Landscape table notes"), size=_LANDSCAPE)

    def paint(pdf: pymupdf.Document) -> None:
        for width, height in (_LANDSCAPE, _PORTRAIT):
            pdf.new_page(width=width, height=height)

    result = _inspect(source, paint)

    [finding] = cast(list[JsonObject], result["findings"])
    assert finding["code"] == "section_geometry"
    assert finding["pages"] == [2]
    assert finding["location"] == {"part": "/word/document.xml", "path": [0, 0, 1]}


def test_continuous_section_on_shared_page_does_not_assign_all_paint_to_one_column() -> None:
    first = "The complete title and author affiliations are above the abstract."
    abstract = "The first abstract paragraph starts the manuscript's two-column section."
    continuous = '<w:type w:val="continuous"/>'
    body = (
        _paragraph(first)
        + f"<w:p><w:pPr>{_section(_PORTRAIT)}</w:pPr></w:p>"
        + f"<w:p><w:pPr>{_section(_PORTRAIT, properties=continuous)}</w:pPr>"
        + '<w:r><w:br w:type="column"/></w:r></w:p>'
        + _paragraph(abstract)
    )
    source = _source(body, section_properties=continuous + '<w:cols w:num="2" w:space="360"/>')

    def paint(pdf: pymupdf.Document) -> None:
        _paint_tables(pdf, ((_Text(1, 72, 120, first), _Text(1, 72, 320, abstract)),))

    result = _inspect(source, paint)

    assert result["findings"] == []


def test_restarted_page_numbers_report_only_a_confirmed_header_mismatch() -> None:
    source = _source(
        _paragraph("Manuscript content"),
        stories=(
            ("header", "first", "First page heading"),
            ("header", "even", "Even page heading"),
            ("header", "default", "Odd page heading"),
            ("footer", "default", ""),
            ("footer", "even", ""),
        ),
        first_page=True,
        settings="<w:evenAndOddHeaders/>",
        section_properties='<w:pgNumType w:start="2"/>',
        raw_stories={
            f"footer{n}.xml": (
                f'<w:ftr xmlns:w="{WORD}"><w:p><w:fldSimple w:instr=" PAGE ">'
                "<w:r><w:t>2</w:t></w:r></w:fldSimple></w:p></w:ftr>"
            )
            for n in (4, 5)
        },
    )

    def paint(pdf: pymupdf.Document) -> None:
        for number, header in enumerate(
            ("First page heading", "Even page heading", "Odd page heading", "First page heading"), 2
        ):
            page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
            _add_box(page, 18, header)
            if number > 2:
                page.insert_text((290, 760), str(number))

    result = _inspect(source, paint)

    [finding] = cast(list[JsonObject], result["findings"])
    assert (finding["code"], finding["pages"], finding["label"]) == (
        "section_furniture_mismatch",
        [4],
        "header",
    )


@pytest.mark.parametrize("last_line_y", [45, 50, None])
def test_fixed_box_distinguishes_a_painted_last_line_below_from_missing_text(
    last_line_y: int | None,
) -> None:
    source = _source(
        _paragraph("Manuscript content"), stories=(("header", "default", "Affiliation Department"),)
    )

    def paint(pdf: pymupdf.Document) -> None:
        page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
        page.draw_rect((72, 18, 72 + _BOX_WIDTH, 18 + _BOX_HEIGHT), width=0, fill=_RED)
        page.insert_text((80, 31), "Affiliation", color=(1, 1, 1))
        if last_line_y is not None:
            page.insert_text((80, last_line_y), "Department", color=(1, 1, 1))
        else:
            page.insert_text((160, 50), "Department")  # unrelated bottom text elsewhere

    result = _inspect(source, paint)

    expected = {45: [], 50: ["container_overflow"], None: ["container_text_missing"]}
    assert [f["code"] for f in cast(list[JsonObject], result["findings"])] == expected[last_line_y]


def _grouped_boxes() -> str:
    # 300 x 80 pt group scaled from a smaller coordinate system with its own origin.
    shapes = []
    for (x, y, width, height), fill, text in (
        ((10, 25, 150, 35), "FFFFFF", _AUTHOR_BODY),
        ((65, 20, 40, 10), "622423", _AUTHOR_HEADING),
    ):
        shapes.append(
            "<wps:wsp><wps:spPr><a:xfrm>"
            f'<a:off x="{x}" y="{y}"/><a:ext cx="{width}" cy="{height}"/>'
            f'</a:xfrm><a:solidFill><a:srgbClr val="{fill}"/></a:solidFill></wps:spPr>'
            f"<wps:txbx><w:txbxContent>{_paragraph(text)}</w:txbxContent></wps:txbx>"
            "<wps:bodyPr><a:noAutofit/></wps:bodyPr></wps:wsp>"
        )
    return (
        '<w:p xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
        'xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup" '
        'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">'
        '<w:r><w:drawing><wp:inline><wp:extent cx="3810000" cy="1016000"/>'
        "<a:graphic><a:graphicData><wpg:wgp><wpg:grpSpPr><a:xfrm>"
        '<a:ext cx="3810000" cy="1016000"/><a:chOff x="10" y="20"/>'
        '<a:chExt cx="150" cy="40"/></a:xfrm></wpg:grpSpPr>'
        + "".join(shapes)
        + "</wpg:wgp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"
    )


@pytest.mark.parametrize("painted", ["blank", "text", "outline", "duplicate"])
def test_body_group_child_shapes_require_unique_geometry_and_blank_paint(painted: str) -> None:
    source = _source(_grouped_boxes())
    body, heading = (72, 310, 372, 380), (182, 300, 262, 320)

    def paint(pdf: pymupdf.Document) -> None:
        pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
        for _ in range(2 if painted == "duplicate" else 1):
            page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
            page.draw_rect(body, width=0.5, fill=(1, 1, 1))
            page.draw_rect(heading, width=0.5, fill=(98 / 255, 36 / 255, 35 / 255))
            if painted == "text":
                page.insert_text((85, 346), _AUTHOR_BODY, fontsize=11)
                page.insert_text((188, 315), _AUTHOR_HEADING, fontsize=8)
            elif painted == "outline":
                page.draw_line((85, 346), (93, 351))

    result = _inspect(source, paint)
    findings = cast(list[JsonObject], result["findings"])

    expected = {
        "blank": [
            ("container_text_missing", [2], list(body)),
            ("container_text_missing", [2], list(heading)),
        ],
        "text": [],
        "outline": [("container_text_missing", [2], list(heading))],
        "duplicate": [],
    }
    assert [(f["code"], f["pages"], f.get("bbox")) for f in findings] == expected[painted]


class _Text(NamedTuple):
    page: int
    x: int
    y: float
    text: str


type _PdfRow = tuple[_Text, ...]
type _PdfTable = tuple[_PdfRow, ...]


def _paint_tagged_text(
    pdf: pymupdf.Document,
    text: _Text,
    parents: list[str],
    owner: int,
    tag: str,
    fontsize: float = 11,
) -> int:
    number, x, y, value = text
    page = pdf[number - 1]
    page.insert_text((x, y), value, fontsize=fontsize)
    index = len(parents)
    stream = page.get_contents()[-1]
    pdf.update_stream(
        stream,
        f"/{tag} <</MCID {index}>> BDC\n".encode() + pdf.xref_stream(stream) + b"\nEMC",
    )
    parents.append(f"{owner} 0 R")
    return index


def _paint_paragraphs(
    pdf: pymupdf.Document, *paragraphs: tuple[_Text, ...], fontsize: float = 11
) -> None:
    page = pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
    root = pdf.get_new_xref()
    document = pdf.get_new_xref()
    paragraph_refs = []
    parents = []
    for lines in paragraphs:
        paragraph = pdf.get_new_xref()
        indices = [
            str(_paint_tagged_text(pdf, line, parents, paragraph, "P", fontsize)) for line in lines
        ]
        pdf.update_object(
            paragraph,
            f"<< /Type /StructElem /S /P /P {document} 0 R /Pg {page.xref} 0 R "
            f"/K [{' '.join(indices)}] >>",
        )
        paragraph_refs.append(f"{paragraph} 0 R")
    pdf.update_object(
        document,
        f"<< /Type /StructElem /S /Document /P {root} 0 R /K [{' '.join(paragraph_refs)}] >>",
    )
    pdf.xref_set_key(page.xref, "StructParents", "0")
    pdf.update_object(
        root,
        f"<< /Type /StructTreeRoot /K [{document} 0 R] "
        f"/ParentTree << /Nums [0 [{' '.join(parents)}]] >> >>",
    )
    pdf.xref_set_key(pdf.pdf_catalog(), "StructTreeRoot", f"{root} 0 R")
    pdf.xref_set_key(pdf.pdf_catalog(), "MarkInfo", "<< /Marked true >>")


def test_tagged_body_column_geometry_reports_gutter_crossing() -> None:
    first = "The first column describes the method."
    second = "The next column reports two observations."
    crossing = "This visibly overlong third line crosses into the other column."
    source = _source(
        _paragraph(first) + _paragraph(second) + _paragraph(crossing),
        section_properties='<w:cols w:num="2" w:space="720"/>',
    )
    result = _inspect(
        source,
        lambda pdf: _paint_paragraphs(
            pdf,
            (_Text(1, 72, 100, first),),
            (_Text(1, 324, 100, second),),
            (_Text(1, 72, 140, crossing),),
        ),
    )

    [finding] = cast(list[JsonObject], result["findings"])
    assert (finding["code"], finding["pages"]) == ("section_body_overflow", [1])
    assert cast(list[float], finding["bbox"])[2] > 324


@pytest.mark.parametrize(
    ("numbering", "expected"),
    [("", True), ('<w:lnNumType w:countBy="2"/>', True), ('<w:lnNumType w:countBy="1"/>', False)],
    ids=["no-source-line-numbering", "inconsistent-sequence", "confirmed-line-numbers"],
)
def test_left_margin_numbers_require_a_declared_aligned_sequence(
    numbering: str, expected: bool
) -> None:
    lines = ("The manuscript describes the first observation.", "The result confirms the second.")
    source = _source(_paragraph(" ".join(lines)), section_properties=numbering)
    result = _inspect(
        source,
        lambda pdf: _paint_paragraphs(
            pdf,
            (
                _Text(1, 72, 100, lines[0]),
                _Text(1, 72, 120, lines[1]),
                _Text(1, 45, 100, "10"),
                _Text(1, 45, 120, "11"),
                _Text(1, 45, 140, "12"),
            ),
        ),
    )

    findings = cast(list[JsonObject], result["findings"])
    if expected:
        [finding] = findings
        assert finding["code"] == "section_body_overflow"
        assert cast(list[float], finding["bbox"])[0] == 45
    else:
        assert findings == []


@pytest.mark.parametrize(
    ("size", "gap", "overlaps"),
    [(11, 8, True), (11, 20, False), (4, 3.55, True), (4, 5.5, False)],
)
def test_fixed_body_spacing_checks_overlapping_tagged_lines(
    size: int, gap: float, overlaps: bool
) -> None:
    first = "The orientation and scale are shown in panel"
    second = "(a) and the site is shown in panel"
    third = "(b)."
    source = _source(
        f'<w:p><w:pPr><w:spacing w:lineRule="exact" w:line="{round(gap * 20)}"/></w:pPr>'
        f'<w:r><w:rPr><w:sz w:val="{size * 2}"/></w:rPr>'
        f"<w:t>{first}</w:t><w:br/><w:t>{second}</w:t><w:br/><w:t>{third}</w:t></w:r></w:p>"
    )
    result = _inspect(
        source,
        lambda pdf: _paint_paragraphs(
            pdf,
            (
                _Text(1, 72, 100, first),
                _Text(1, 72, 100 + gap, second),
                _Text(1, 72, 100 + 2 * gap, third),
            ),
            fontsize=size,
        ),
    )

    findings = cast(list[JsonObject], result["findings"])
    if overlaps:
        [finding] = findings
        assert finding["code"] == "body_line_overlap"
        assert finding["location"] == {"part": "/word/document.xml", "path": [0, 0, 0]}
        assert finding["pages"] == [1]
        if size == 4:
            top, bottom = cast(list[float], finding["bbox"])[1::2]
            assert 0 < bottom - top < 2
    else:
        assert not findings


def _table_markup(
    rows: tuple[tuple[str, ...], ...],
    *,
    repeat_header: bool = False,
    first_row_rule: str = "",
    properties: str = "",
) -> str:
    body = "<w:tbl>" + properties
    for i, cells in enumerate(rows):
        rule = ("<w:tblHeader/>" if repeat_header else first_row_rule) if i == 0 else ""
        props = f"<w:trPr>{rule}</w:trPr>" if rule else ""
        body += (
            "<w:tr>" + props + "".join(f"<w:tc>{_paragraph(t)}</w:tc>" for t in cells) + "</w:tr>"
        )
    return body + "</w:tbl>"


def _table_source(
    rows: tuple[tuple[str, ...], ...], *, repeat_header: bool = False, first_row_rule: str = ""
) -> bytes:
    return _source(
        _paragraph("Table 1")
        + _table_markup(rows, repeat_header=repeat_header, first_row_rule=first_row_rule)
    )


def _paint_tables(
    pdf: pymupdf.Document, *tables: _PdfTable, tagged: bool = True, body: _PdfRow = ()
) -> None:
    page_count = max(cell.page for table in tables for row in table for cell in row)
    for _ in range(page_count):
        pdf.new_page(width=_PORTRAIT[0], height=_PORTRAIT[1])
    root = pdf.get_new_xref()
    document = pdf.get_new_xref()
    cell_refs: dict[int, list[str]] = defaultdict(list)
    table_refs: list[str] = []
    for rows in tables:
        table = pdf.get_new_xref()
        table_refs.append(f"{table} 0 R")
        row_refs = []
        for cells in rows:
            row = pdf.get_new_xref()
            row_refs.append(f"{row} 0 R")
            row_cells = []
            for text in cells:
                number, x, y, value = text
                page = pdf[number - 1]
                if not tagged:
                    page.insert_text((x, y), value)
                    continue
                cell = pdf.get_new_xref()
                row_cells.append(f"{cell} 0 R")
                mcid = _paint_tagged_text(pdf, text, cell_refs[number], cell, "TD")
                pdf.update_object(
                    cell,
                    f"<< /Type /StructElem /S /TD /P {row} 0 R /Pg {page.xref} 0 R /K {mcid} >>",
                )
            if tagged:
                pdf.update_object(
                    row, f"<< /Type /StructElem /S /TR /P {table} 0 R /K [{' '.join(row_cells)}] >>"
                )
        if tagged:
            pdf.update_object(
                table,
                f"<< /Type /StructElem /S /Table /P {document} 0 R /K [{' '.join(row_refs)}] >>",
            )
    if tagged:
        if body:
            paragraph = pdf.get_new_xref()
            page = pdf[0]
            indices = [
                str(_paint_tagged_text(pdf, item, cell_refs[1], paragraph, "P")) for item in body
            ]
            pdf.update_object(
                paragraph,
                f"<< /Type /StructElem /S /P /P {document} 0 R /Pg {page.xref} 0 R "
                f"/K [{' '.join(indices)}] >>",
            )
            table_refs.insert(0, f"{paragraph} 0 R")
        pdf.update_object(
            document,
            f"<< /Type /StructElem /S /Document /P {root} 0 R /K [{' '.join(table_refs)}] >>",
        )
        parent_tree = []
        for number, refs in sorted(cell_refs.items()):
            pdf.xref_set_key(pdf[number - 1].xref, "StructParents", str(number - 1))
            parent_tree.append(f"{number - 1} [{' '.join(refs)}]")
        pdf.update_object(
            root,
            f"<< /Type /StructTreeRoot /K [{document} 0 R] "
            f"/ParentTree << /Nums [{' '.join(parent_tree)}] >> >>",
        )
        pdf.xref_set_key(pdf.pdf_catalog(), "StructTreeRoot", f"{root} 0 R")
        pdf.xref_set_key(pdf.pdf_catalog(), "MarkInfo", "<< /Marked true >>")


@pytest.mark.parametrize(
    ("repeat_in_source", "same_paint", "expected"),
    [(False, True, False), (True, True, True), (False, False, True)],
    ids=["same-floating-table-paint", "source-body-repeats-text", "separate-placement"],
)
def test_floating_table_paint_is_excluded_only_with_unique_source_and_geometry(
    repeat_in_source: bool, same_paint: bool, expected: bool
) -> None:
    label = "The journal affiliation appears in the layout table."
    body = label if repeat_in_source else "The first paragraph introduces the manuscript."
    source = _source(
        _paragraph(body)
        + _table_markup(
            ((label,),),
            properties='<w:tblPr><w:tblpPr w:horzAnchor="page" w:vertAnchor="page"/></w:tblPr>',
        )
    )
    result = _inspect(
        source,
        lambda pdf: _paint_tables(
            pdf,
            ((_Text(1, 36, 90, label),),),
            body=(_Text(1, 36, 90 if same_paint else 120, label), _Text(1, 72, 140, body)),
        ),
    )

    [table] = cast(list[JsonObject], result["tables"])
    assert table["pages"] == [1]
    findings = cast(list[JsonObject], result["findings"])
    if expected:
        [finding] = findings
        assert finding["code"] == "section_body_overflow"
        assert cast(list[float], finding["bbox"])[0] == 36
    else:
        assert findings == []


@pytest.mark.parametrize(
    ("tagged", "tables"), [(False, 1), (True, 2)], ids=["untagged", "ambiguous"]
)
def test_missing_or_ambiguous_pdf_table_tags_do_not_prove_a_defect(
    tagged: bool, tables: int
) -> None:
    source = _table_source(tuple((label,) for label in _TABLE_LABELS))
    rendered = tuple(
        (
            (_Text(1, 72, 120 + 100 * i, _TABLE_LABELS[0]),),
            (_Text(1, 72, 142 + 100 * i, _TABLE_LABELS[1]),),
        )
        for i in range(tables)
    )
    positive = _inspect(source, lambda pdf: _paint_tables(pdf, rendered[0]))
    assert set(positive) == {"method_version", "findings", "rows", "tables", "content_fingerprint"}
    assert positive["findings"] == []
    assert [row["pages"] for row in cast(list[JsonObject], positive["rows"])] == [[1], [1]]

    result = _inspect(source, lambda pdf: _paint_tables(pdf, *rendered, tagged=tagged))

    assert result["findings"] == []
    assert result["rows"] == []
    [table] = cast(list[JsonObject], result["tables"])
    assert table["pages"] == []


def test_split_row_can_be_verified_across_different_complete_cells() -> None:
    first, second = _TABLE_LABELS
    source = _table_source(((first, second),))
    rendered = ((_Text(1, 72, 710, first), _Text(2, 200, 85, second)),)

    result = _inspect(source, lambda pdf: _paint_tables(pdf, rendered))

    [finding] = cast(list[JsonObject], result["findings"])
    assert finding["code"] == "table_row_split"
    assert finding["pages"] == [1, 2]
    repair = {"part": "/word/document.xml", "path": [0, 0, 1, 0], "table": 1, "row": 1}
    assert finding["repair"] == repair
    assert result["rows"] == [{**repair, "pages": [1, 2]}]


def test_split_row_with_explicit_opt_out_keeps_the_authored_rule() -> None:
    first, second = _TABLE_LABELS
    source = _table_source(((first, second),), first_row_rule='<w:cantSplit w:val="0"/>')
    rendered = ((_Text(1, 72, 710, first), _Text(2, 200, 85, second)),)

    result = _inspect(source, lambda pdf: _paint_tables(pdf, rendered))

    [finding] = cast(list[JsonObject], result["findings"])
    assert finding["code"] == "table_row_split"
    assert finding["pages"] == [1, 2]
    assert "repair" not in finding


def test_split_row_without_a_complete_cell_on_each_tagged_page_has_no_finding() -> None:
    first, second = _TABLE_LABELS
    source = _table_source(((first, second, "QA follow-up pending"),))
    rendered = (
        (_Text(1, 72, 710, first), _Text(2, 200, 710, second), _Text(3, 300, 85, "pending")),
    )

    result = _inspect(source, lambda pdf: _paint_tables(pdf, rendered))

    assert result["findings"] == []
    assert result["rows"] == []


def test_split_tags_without_a_unique_source_table_do_not_locate_a_repair() -> None:
    first, second = _TABLE_LABELS
    source = _table_source(((first, second), ("Measurement", "Observation")))
    first_table = (
        (_Text(1, 72, 635, first), _Text(2, 200, 85, second)),
        (_Text(2, 72, 106, "Measurement"), _Text(2, 200, 106, "Observation")),
    )
    second_table = (
        (_Text(1, 72, 710, first), _Text(2, 200, 165, second)),
        (_Text(2, 72, 186, "Measurement"), _Text(2, 200, 186, "Observation")),
    )

    result = _inspect(source, lambda pdf: _paint_tables(pdf, first_table, second_table))

    assert result["findings"] == []
    assert result["rows"] == []


def test_repeated_header_tags_do_not_prove_a_split_body_row() -> None:
    first, second = _TABLE_LABELS
    source = _table_source(((first, second), ("Measurement", "Observation")), repeat_header=True)
    rendered = (
        (_Text(1, 72, 90, first), _Text(2, 200, 90, second)),
        (_Text(2, 72, 115, "Measurement"), _Text(2, 200, 115, "Observation")),
    )

    def paint(pdf: pymupdf.Document) -> None:
        _paint_tables(pdf, rendered)
        # A renderer can paint repeated headers outside the structured PDF content.
        pdf[0].insert_text((200, 90), second, overlay=False)
        pdf[1].insert_text((72, 90), first, overlay=False)

    result = _inspect(source, paint)

    assert result["findings"] == []
    [table] = cast(list[JsonObject], result["tables"])
    assert table["header"] == {
        "row_count": 1,
        "continuation_pages": [2],
        "verified_pages": [],
        "missing_pages": [],
        "repairable": False,
    }
    assert [row["row"] for row in cast(list[JsonObject], result["rows"])] == [2]


@pytest.mark.parametrize("start", [55, 72], ids=["overflow", "within-column"])
def test_single_column_table_reports_content_past_the_left_boundary(start: int) -> None:
    first, second = _TABLE_LABELS
    source = _table_source(((first, second),))
    rendered = ((_Text(1, start, 120, first), _Text(1, 200, 120, second)),)

    result = _inspect(source, lambda pdf: _paint_tables(pdf, rendered))

    findings = cast(list[JsonObject], result["findings"])
    if start < 72:
        [finding] = findings
        assert finding["code"] == "table_overflow"
        assert finding["pages"] == [1]
        assert cast(list[float], finding["bbox"])[0] == start
    else:
        assert findings == []
    [table] = cast(list[JsonObject], result["tables"])
    assert "header" not in table


def test_uncaptioned_table_uses_document_order_next_to_a_matching_printed_number() -> None:
    first, second = _TABLE_LABELS
    third, fourth = "Screening status", "Final observation"
    source = _source(
        _paragraph("Table Type Styles")
        + _table_markup(((first, second),))
        + _paragraph("Table 1: Screening observations")
        + _table_markup(((third, fourth),))
    )

    def paint(pdf: pymupdf.Document) -> None:
        _paint_tables(
            pdf,
            ((_Text(1, 60, 120, first), _Text(1, 200, 120, second)),),
            ((_Text(1, 60, 220, third), _Text(1, 200, 220, fourth)),),
        )

    result = _inspect(source, paint)

    findings = cast(list[JsonObject], result["findings"])
    assert [(f["object_id"], f["label"]) for f in findings] == [
        ("/word/document.xml#0.0.1", "Table 1 (document order)"),
        ("/word/document.xml#0.0.3", "Table 1: Screening observations"),
    ]


@pytest.mark.parametrize("painted", ["within", "overflow", "single", "straddles"])
def test_two_column_table_uses_paired_edges_without_assigning_an_ambiguous_column(
    painted: str,
) -> None:
    first, second = _TABLE_LABELS
    source = _source(
        _table_markup(((first, second),)), section_properties='<w:cols w:num="2" w:space="360"/>'
    )

    def paint(pdf: pymupdf.Document) -> None:
        # Declared columns are 72--297 and 315--540 pt. The tagged text ends inside
        # the right column, while the paired borders give its actual horizontal extent.
        left, right = (279, 449) if painted == "straddles" else (330, 449)
        _paint_tables(pdf, ((_Text(1, left, 120, first), _Text(1, right, 120, second)),))
        edge = 538 if painted == "within" else 554
        if painted != "straddles":
            pdf[0].draw_line((315, 105), (edge, 105), width=0.5)
        if painted in {"within", "overflow"}:
            pdf[0].draw_line((315, 129), (edge, 129), width=0.5)

    result = _inspect(source, paint)
    findings = cast(list[JsonObject], result["findings"])
    [table] = cast(list[JsonObject], result["tables"])
    assert set(table) == {"part", "path", "table", "row_count", "pages"}
    if painted == "overflow":
        [finding] = findings
        assert finding["code"] == "table_overflow"
        assert finding["pages"] == [1]
        assert finding["bbox"] == [315, 105, 554, 129]
    else:
        assert findings == []


@pytest.mark.parametrize(
    ("painted", "finding_code", "verified", "missing", "repairable"),
    [
        ("absent", "table_header_missing", [], [2], False),
        ("styled but absent", "table_header_missing", [], [2], True),
        ("matching", None, [2], [], False),
        ("duplicate", None, [], [], False),
        ("other font", None, [], [], False),
    ],
)
def test_continuation_header_is_checked_above_the_first_body_row(
    painted: str,
    finding_code: str | None,
    verified: list[int],
    missing: list[int],
    repairable: bool,
) -> None:
    first, second = _TABLE_LABELS
    rows = (first, second), ("Measurement", "Observation"), (first, second)
    if painted == "styled but absent":
        source = _source(
            _paragraph("Table 1: Reported measurements")
            + _table_markup(rows, properties='<w:tblPr><w:tblLook w:firstRow="1"/></w:tblPr>')
        )
    else:
        source = _table_source(rows, repeat_header=True)
    rendered = (
        (_Text(1, 72, 650, first), _Text(1, 200, 650, second)),
        (_Text(1, 72, 663, "Measurement"), _Text(1, 200, 663, "Observation")),
        (_Text(2, 72, 120, first), _Text(2, 200, 120, second)),
    )

    def paint(pdf: pymupdf.Document) -> None:
        _paint_tables(pdf, rendered)
        if painted in {"absent", "styled but absent"}:
            return
        baselines = (94, 107) if painted == "duplicate" else (107,)
        font = "tiro" if painted == "other font" else "helv"
        for y in baselines:
            pdf[1].insert_text((72, y), first, fontname=font, overlay=False)
            pdf[1].insert_text((200, y), second, fontname=font, overlay=False)

    result = _inspect(source, paint)

    findings = cast(list[JsonObject], result["findings"])
    assert [(f["code"], f["pages"]) for f in findings] == (
        [(finding_code, [2])] if finding_code is not None else []
    )
    [table] = cast(list[JsonObject], result["tables"])
    assert table["header"] == {
        "row_count": 1,
        "continuation_pages": [2],
        "verified_pages": verified,
        "missing_pages": missing,
        "repairable": repairable,
    }
    if painted == "matching":
        without_repeat = _inspect(source, lambda pdf: _paint_tables(pdf, rendered))
        before = cast(dict[str, str], without_repeat["content_fingerprint"])
        after = cast(dict[str, str], result["content_fingerprint"])
        assert before["text_sha256"] != after["text_sha256"]
        assert (
            before["text_without_repeat_headers_sha256"]
            == (after["text_without_repeat_headers_sha256"])
        )


def test_authored_continuation_title_does_not_trigger_a_header_repair() -> None:
    first, second = _TABLE_LABELS
    title = "S4 Table. (continue)"
    source = _table_source(
        ((first, second), ("Measurement", "Observation"), (title, ""), ("Parameter", "Result")),
        repeat_header=True,
    )
    rendered = (
        (_Text(1, 72, 650, first), _Text(1, 200, 650, second)),
        (_Text(1, 72, 663, "Measurement"), _Text(1, 200, 663, "Observation")),
        (_Text(2, 72, 101, title),),
        (_Text(2, 72, 120, "Parameter"), _Text(2, 200, 120, "Result")),
    )

    result = _inspect(source, lambda pdf: _paint_tables(pdf, rendered))

    assert result["findings"] == []
    [table] = cast(list[JsonObject], result["tables"])
    assert table["header"] == {
        "row_count": 1,
        "continuation_pages": [2],
        "verified_pages": [],
        "missing_pages": [],
        "repairable": False,
    }
