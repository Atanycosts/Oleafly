"""Exact-read-range projection for DOCX reports."""

from __future__ import annotations

from research_file_workbench.common.json_io import JsonObject
from research_file_workbench.docx.models import DocxReadResult


def actual_read_ranges(result: DocxReadResult) -> list[JsonObject]:
    """Return source, package-part, and located paragraph read ranges."""

    ranges: list[JsonObject] = [
        {
            "range_type": "source_file",
            "locator": result.source_path,
            "sha256": result.source_sha256,
            "parse_status": "parsed",
            "read_status": "read",
        }
    ]
    ranges.extend(
        {
            "range_type": "zip_part",
            "locator": item.part_path,
            "sha256": item.sha256,
            "parse_status": "unverified" if item.status == "registered" else item.status,
            "read_status": "read",
        }
        for item in result.parts
    )
    # A paragraph whose source bytes were located is reported with its exact offsets, so the
    # receipt names the bytes that were read rather than only the part that contains them. A
    # paragraph without offsets is omitted here and its gap stays visible through the issues.
    ranges.extend(
        {
            "range_type": "paragraph",
            "locator": item.node_locator,
            "part_path": item.part_path,
            "start": item.byte_start,
            "end": item.byte_end,
            "parse_status": item.parse_status,
            "read_status": "read",
        }
        for item in result.text_blocks
        if item.byte_start is not None and item.byte_end is not None
    )
    return ranges
