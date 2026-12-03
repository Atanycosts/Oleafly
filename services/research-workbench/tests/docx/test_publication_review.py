from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

import pymupdf

from research_file_workbench.docx.publication_review import inspect_pdf_publication_review
from research_file_workbench.docx.xml_support import WORD_NAMESPACE

_FIXTURE = (
    Path(__file__).resolve().parents[1]
    / "fixtures/docx/normal/s1-regions-fields/s1-regions-fields.docx"
)


def test_publication_review_reports_pdf_exposure_without_retaining_private_values():
    with ZipFile(_FIXTURE) as package:
        root = ElementTree.fromstring(package.read("word/document.xml"))
        deleted = root.find(f".//{{{WORD_NAMESPACE}}}delText").text
    assert deleted
    with pymupdf.open() as pdf:
        first = pdf.new_page()
        first.insert_text((72, 72), deleted)
        second = pdf.new_page()
        note = second.add_text_annot((72, 72), "Private response to a reviewer")
        note.set_info(title="Reviewer fixture", modDate="D:20261031130500Z")
        note.update()
        pdf.set_metadata({"author": "Manuscript author fixture"})
        pdf.set_xml_metadata(
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/">'
            "<rdf:Description><dc:creator>Author fixture</dc:creator></rdf:Description></rdf:RDF>"
        )
        payload = pdf.tobytes()

    with pymupdf.open(stream=payload, filetype="pdf") as pdf:
        report = inspect_pdf_publication_review(_FIXTURE.read_bytes(), pdf)

    assert report == {
        "method_version": "docx-pdf-publication-review-1.1.0",
        "findings": [
            {"code": "pdf_review_annotations", "pages": [2]},
            {"code": "pdf_deleted_revision_text", "pages": [1]},
            {"code": "pdf_author_metadata", "pages": []},
        ],
    }


def test_source_revisions_alone_do_not_report_pdf_disclosure():
    with pymupdf.open() as pdf:
        page = pdf.new_page()
        page.insert_text((72, 72), "Current manuscript results")
        report = inspect_pdf_publication_review(_FIXTURE.read_bytes(), pdf)

    assert report["findings"] == []
