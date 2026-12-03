"""Persist and restore one reviewed DOCX format candidate for a target project."""

from __future__ import annotations

import re
from typing import cast

from research_file_workbench.common.json_io import JsonObject
from research_file_workbench.journals.models import (
    require_identifier,
    require_keys,
    require_object,
    require_objects,
    require_text,
)
from research_file_workbench.journals.store_records import BindingConflictError
from research_file_workbench.projects.format_records import FormatSnapshotReference
from research_file_workbench.projects.models import BaselineConflictError, ProjectStoreError
from research_file_workbench.projects.service import open_project
from research_file_workbench.projects.store import ProjectStore
from research_file_workbench.projects.template_candidate_review_records import (
    CandidateReviewConflictError,
)
from research_file_workbench.workbench.finding_queries import render_finding_anchors
from research_file_workbench.workbench.service import WorkbenchService
from research_file_workbench.workbench.template_service import remaining_template_review_groups

__all__ = [
    "CandidateReviewConflictError",
    "get_template_candidate_review",
    "get_template_candidate_summary",
    "save_template_candidate_review",
]

_SUMMARY_VERSION = 1
_COLLECTION_FIELDS = {
    "confirmed": "confirmed_items",
    "unconfirmed": "unconfirmed_items",
    "remaining": "remaining_groups",
}
_REVIEW_FIELDS = {
    "candidate_project_id",
    "input_baseline_id",
    "input_source_sha256",
    "candidate_baseline_id",
    "candidate_source_sha256",
    "candidate_binding_id",
    "candidate_check_id",
    "world_version_id",
    "snapshot_artifact_version_id",
    "snapshot_method_version",
    "target_baseline_id",
    "target_source_sha256",
    "target_binding_id",
    "original_source_sha256",
    "confirmed_items",
    "unconfirmed_items",
}
_LAYOUT_FIELDS = {"candidate_render_bundle_id", "repair_base", "issue"}
_LAYOUT_ISSUES = {"renderer_unavailable", "render_failed", "repair_not_applied"}
_ITEM_FIELDS = {"id", "property", "role", "group"}
_ITEM_OPTIONAL_FIELDS = {
    "para_id",
    "location",
    "before",
    "actual",
    "expected",
    "template_location",
    "template_object_id",
    "row",
    "basis",
}
_GROUP_FIELDS = {"category", "action"}
_GROUP_OPTIONAL_FIELDS = {"heading_level", "object_number", "table_area"}
_TABLE_AREAS = {"header", "body", "exception"}


def get_template_candidate_review(service: WorkbenchService, project_id: str) -> JsonObject:
    """Restore exact reviewed metadata while deriving current adoptability."""
    project_id = require_identifier(project_id, "project ID")
    target_root = service.project_root(project_id)
    if not target_root.is_dir():
        raise ValueError("论文不在当前工作台库中。")
    target = open_project(target_root)
    review = target.get_template_candidate_review()
    if review is None:
        return {"review": None}
    try:
        review.pop("checklist", None)
        _validate_review(review)
        candidate = _candidate(service, review)
        reason, _, snapshot = _verify_review(service, project_id, review, target, candidate)
        layout = _layout_view(candidate, review, snapshot)
    except (KeyError, ValueError) as exc:
        raise ProjectStoreError("Stored format candidate review is invalid") from exc
    return _envelope(review, reason, layout)


def save_template_candidate_review(service: WorkbenchService, payload: JsonObject) -> JsonObject:
    """Save reviewed metadata only after all pinned identities still agree."""
    require_keys(payload, {"project_id", "expected_candidate_check_id", "review"})
    project_id = require_identifier(payload["project_id"], "project ID")
    expected_check_id = _optional_identifier(
        payload["expected_candidate_check_id"], "expected candidate check ID"
    )
    review = require_object(payload["review"], "format candidate review")
    _validate_review(review)
    target_root = service.project_root(project_id)
    if not target_root.is_dir():
        raise ValueError("论文不在当前工作台库中。")
    target = open_project(target_root)
    candidate = _candidate(service, review)
    reason, check, snapshot = _verify_review(service, project_id, review, target, candidate)
    if reason == "candidate_baseline_changed":
        raise BaselineConflictError("The candidate baseline changed before the review was saved.")
    if reason == "candidate_binding_changed":
        raise BindingConflictError(
            "The candidate template binding changed before the review was saved."
        )
    layout = _layout_view(candidate, review, snapshot)
    checklist = _build_checklist(service, review, check, snapshot)
    target.save_template_candidate_review({**review, "checklist": checklist}, expected_check_id)
    return _envelope(review, reason, layout)


def get_template_candidate_summary(
    service: WorkbenchService,
    project_id: str,
    *,
    check_id: str | None,
    collection: str | None,
    offset: int,
    limit: int,
) -> JsonObject:
    """Read one pending checklist; the captured candidate is never changed or adopted."""
    if check_id is not None:
        require_identifier(check_id, "candidate check ID")
    if collection is not None and collection not in _COLLECTION_FIELDS:
        raise ValueError("Unsupported candidate checklist collection")
    if offset and check_id is None:
        raise ValueError("Candidate checklist pages after offset zero require check_id")
    target_root = service.project_root(project_id)
    if not target_root.is_dir():
        raise ValueError("论文不在当前工作台库中。")
    target = open_project(target_root)
    review = target.get_template_candidate_review()
    if check_id is not None and (review is None or review["candidate_check_id"] != check_id):
        raise CandidateReviewConflictError("待审候选已更换或采用，请重新读取清单。")
    if review is None:
        return {"schema_version": _SUMMARY_VERSION, "summary": None}

    retained = review.pop("checklist", None)
    try:
        candidate = _candidate(service, review)
        if retained is None:
            _validate_review(review)
            reason, check, snapshot = _verify_review(service, project_id, review, target, candidate)
            checklist = _build_checklist(service, review, check, snapshot)
        else:
            checklist = require_object(retained, "candidate checklist")
            if checklist["schema_version"] != _SUMMARY_VERSION:
                raise ValueError("Unsupported stored candidate checklist version")
            reason = _review_conflict(service, project_id, review, target, candidate)
    except (KeyError, ValueError) as exc:
        raise ProjectStoreError("Stored format candidate checklist is invalid") from exc

    summary: JsonObject = {
        **{
            field: review[field]
            for field in _REVIEW_FIELDS - {"confirmed_items", "unconfirmed_items"}
        },
        **{
            field: checklist[field]
            for field in (
                "template",
                "checker_version",
                "counts",
                "source_coverage_gaps",
                "candidate_reader_gaps",
            )
        },
        "target_project_id": project_id,
        "status": "conflict" if reason is not None else "ready",
    }
    if reason is not None:
        summary["reason"] = reason
    response: JsonObject = {"schema_version": _SUMMARY_VERSION, "summary": summary}
    if collection is not None:
        fields = review if collection != "remaining" else checklist
        items = cast(list[JsonObject], fields[_COLLECTION_FIELDS[collection]])
        end = min(offset + limit, len(items))
        response["page"] = {
            "collection": collection,
            "items": items[offset:end],
            "total": len(items),
            "next_offset": end if end < len(items) else None,
        }
    return response


def _build_checklist(
    service: WorkbenchService, review: JsonObject, check: JsonObject, snapshot: JsonObject
) -> JsonObject:
    """Combine the exact final check and the saved write audit, not new verdicts."""
    world = service.store.get_world_metadata(_review_id(review, "world_version_id"))
    template = require_object(world["template"], "checked template")
    original = next(
        source
        for source in require_objects(world["sources"], "checked template sources")
        if source["source_id"] == template["source_id"]
    )
    comparison = require_object(check["template_comparison"], "template comparison")
    finding_counts = require_object(comparison["finding_summary"], "finding summary")
    remaining = remaining_template_review_groups(service, check, snapshot)
    candidate_gaps: list[JsonObject] = []
    for gap in require_objects(comparison["unsupported"], "candidate unsupported observations"):
        object_ids = cast(list[str], gap["object_ids"])
        candidate_gaps.append(
            {
                "code": gap["code"],
                "detail": gap["detail"],
                "object_count": len(object_ids),
                "example_object_id": object_ids[0] if object_ids else None,
            }
        )
    return {
        "schema_version": _SUMMARY_VERSION,
        "template": {
            **{
                field: world[field]
                for field in (
                    "version_id",
                    "version_ordinal",
                    "journal_id",
                    "journal_name",
                    "scope",
                )
            },
            **{
                field: template[field]
                for field in (
                    "source_id",
                    "normalized_source_id",
                    "snapshot_source_id",
                    "source_sha256",
                    "original_sha256",
                    "authority",
                )
            },
            "name": original["name"],
        },
        "checker_version": check["checker_version"],
        "counts": {
            "confirmed": len(cast(list[JsonObject], review["confirmed_items"])),
            "unconfirmed": len(cast(list[JsonObject], review["unconfirmed_items"])),
            "remaining": len(remaining),
            "observed_difference": finding_counts["observed_difference"],
            "cannot_determine": finding_counts["cannot_determine"],
        },
        "source_coverage_gaps": check["coverage_gaps"],
        "candidate_reader_gaps": candidate_gaps,
        "remaining_groups": remaining,
    }


def _verify_review(
    service: WorkbenchService,
    target_project_id: str,
    review: JsonObject,
    target: ProjectStore,
    candidate: ProjectStore,
) -> tuple[str | None, JsonObject, JsonObject]:
    """Validate exact retained evidence and return the first current-state conflict."""
    target_baseline = target.get_baseline(_review_id(review, "target_baseline_id"))
    _require_sha_match(
        target_baseline, _review_sha(review, "target_source_sha256"), "target baseline"
    )
    target_binding = _binding(
        service,
        target_project_id,
        cast(str | None, review["target_binding_id"]),
        "target",
    )
    if target_binding is not None and target_binding["project_id"] != target_project_id:
        raise ValueError("The target binding belongs to a different manuscript project.")

    candidate_project_id = _review_id(review, "candidate_project_id")
    baselines = candidate.list_baselines()
    if not baselines:
        raise ProjectStoreError("Candidate project has no retained baseline")
    initial = baselines[0]
    if initial["baseline_id"] != review["input_baseline_id"]:
        raise ValueError("The recorded candidate input is not the project's initial baseline.")
    _require_sha_match(initial, _review_sha(review, "input_source_sha256"), "candidate input")
    candidate_baseline = candidate.get_baseline(_review_id(review, "candidate_baseline_id"))
    _require_sha_match(
        candidate_baseline,
        _review_sha(review, "candidate_source_sha256"),
        "candidate baseline",
    )
    candidate_binding = _binding(
        service,
        candidate_project_id,
        _review_id(review, "candidate_binding_id"),
        "candidate",
    )
    if candidate_binding is None:
        raise ValueError("The candidate binding is missing from the review.")
    if (
        candidate_binding["project_id"] != candidate_project_id
        or candidate_binding["baseline_id"] != review["candidate_baseline_id"]
        or candidate_binding["world_version_id"] != review["world_version_id"]
    ):
        raise ValueError("The candidate binding differs from the reviewed candidate check.")

    check = service.store.get_check(_review_id(review, "candidate_check_id"))
    comparison = require_object(check.get("template_comparison"), "template comparison")
    dependencies = require_object(check.get("dependencies"), "check dependencies")
    if (
        check.get("project_id") != candidate_project_id
        or check.get("baseline_id") != review["candidate_baseline_id"]
        or check.get("binding_id") != review["candidate_binding_id"]
        or check.get("world_version_id") != review["world_version_id"]
        or check.get("source_sha256") != review["candidate_source_sha256"]
        or check.get("reader_version") != review["snapshot_method_version"]
        or comparison.get("source_sha256") != review["candidate_source_sha256"]
        or dependencies.get("snapshot_artifact_version_id")
        != review["snapshot_artifact_version_id"]
    ):
        raise ValueError("The candidate check differs from the reviewed candidate record.")
    snapshot = candidate.get_format_snapshot(
        cast(str, review["candidate_baseline_id"]),
        reference=FormatSnapshotReference(
            baseline_id=cast(str, review["candidate_baseline_id"]),
            source_sha256=cast(str, review["candidate_source_sha256"]),
            snapshot_artifact_version_id=cast(str, review["snapshot_artifact_version_id"]),
            method_version=cast(str, review["snapshot_method_version"]),
        ),
    )
    return _review_conflict(service, target_project_id, review, target, candidate), check, snapshot


def _candidate(service: WorkbenchService, review: JsonObject) -> ProjectStore:
    candidate_root = service.project_root(_review_id(review, "candidate_project_id"))
    if not candidate_root.is_dir():
        raise ValueError("候选项目不在当前工作台库中。")
    return open_project(candidate_root)


def _review_conflict(
    service: WorkbenchService,
    target_project_id: str,
    review: JsonObject,
    target: ProjectStore,
    candidate: ProjectStore,
) -> str | None:
    if target.info()["current_baseline_id"] != review["target_baseline_id"]:
        return "target_baseline_changed"
    target_current_binding = service.store.get_binding(target_project_id)
    if _binding_id(target_current_binding) != review["target_binding_id"]:
        return "target_binding_changed"
    if candidate.info()["current_baseline_id"] != review["candidate_baseline_id"]:
        return "candidate_baseline_changed"
    if (
        _binding_id(service.store.get_binding(_review_id(review, "candidate_project_id")))
        != (review["candidate_binding_id"])
    ):
        return "candidate_binding_changed"
    return None


def _binding(
    service: WorkbenchService, project_id: str, binding_id: str | None, label: str
) -> JsonObject | None:
    if binding_id is None:
        return None
    binding = next(
        (
            item
            for item in service.store.list_bindings(project_id)
            if item["binding_id"] == binding_id
        ),
        None,
    )
    if binding is None:
        raise ValueError(f"The {label} binding is no longer retained.")
    return binding


def _binding_id(binding: JsonObject | None) -> str | None:
    return None if binding is None else cast(str, binding["binding_id"])


def _render_manifest(
    candidate: ProjectStore, baseline_id: str, bundle_id: str, expected_hash: object
) -> JsonObject:
    bundle = next(
        (
            item
            for item in candidate.list_derived_renders(baseline_id)
            if item["bundle_id"] == bundle_id
        ),
        None,
    )
    if bundle is None:
        raise ValueError("The render is not registered for the exact reviewed candidate version.")
    manifest = require_object(bundle["manifest"], "render manifest")
    if (
        manifest.get("evidence_kind") != "derived_pdf"
        or manifest.get("source_sha256") != expected_hash
    ):
        raise ValueError("The render does not describe the exact reviewed candidate version.")
    return manifest


def _layout_view(
    candidate: ProjectStore, review: JsonObject, snapshot: JsonObject
) -> JsonObject | None:
    if "layout" not in review:
        return None
    references = cast(JsonObject, review["layout"])
    result: JsonObject = {}
    if "issue" in references:
        result["issue"] = references["issue"]
    if "candidate_render_bundle_id" not in references:
        return result
    final = _render_manifest(
        candidate,
        cast(str, review["candidate_baseline_id"]),
        cast(str, references["candidate_render_bundle_id"]),
        review["candidate_source_sha256"],
    )
    layout = final.get("layout")
    if "repair_base" in references:
        repair = cast(JsonObject, references["repair_base"])
        baseline = cast(str, repair["baseline_id"])
        manifest = _render_manifest(
            candidate,
            baseline,
            cast(str, repair["bundle_id"]),
            candidate.get_baseline(baseline)["source_sha256"],
        )
        profile = manifest.get("render_profile_id")
        if (
            not isinstance(layout, dict)
            or not isinstance(manifest.get("layout"), dict)
            or baseline == review["candidate_baseline_id"]
            or not profile
            or profile != final.get("render_profile_id")
        ):
            raise ValueError(
                "The rendered repair must compare exact distinct versions under the same renderer."
            )
    findings: list[JsonObject] = []
    if layout is not None:
        report = require_object(layout, "rendered layout")
        for item in require_objects(report["findings"], "rendered findings"):
            if item.get("severity") not in (None, "warning") or item["code"] in (
                "floating_image_outside_page",
                "render_font_missing",
            ):
                continue
            # Project old findings without rewriting the registered render.
            findings.append(
                {
                    key: value
                    for key, value in item.items()
                    if key not in {"severity", "repair_skip", "width_pt", "page_bounds", "font"}
                    and (key != "repair" or value is not None)
                }
            )
        for item, para_id in zip(findings, render_finding_anchors(snapshot, findings), strict=True):
            if para_id is not None:
                item["para_id"] = para_id
    publication_review = final.get("publication_review")
    if layout is not None or publication_review is not None:
        view: JsonObject = {"findings": findings}
        if publication_review is not None:
            publication = require_object(publication_review, "PDF publication review")
            if publication.get("method_version") == "docx-pdf-publication-review-1.0.0":
                publication = {
                    "method_version": publication["method_version"],
                    "findings": [
                        {"code": item["code"], "pages": item["pages"]}
                        for item in require_objects(
                            publication["findings"], "PDF publication findings"
                        )
                        if item["code"] != "pdf_revisions_unverified"
                    ],
                }
            view["publication_review"] = publication
        result["candidate"] = view
    return result


def _envelope(review: JsonObject, reason: str | None, layout: JsonObject | None) -> JsonObject:
    result: JsonObject = {
        "review": review,
        "status": "conflict" if reason is not None else "ready",
    }
    if reason is not None:
        result["reason"] = reason
    if layout is not None:
        result["layout"] = layout
    return result


def _validate_review(review: JsonObject) -> None:
    require_keys(review, _REVIEW_FIELDS, {"layout"})
    for name in (
        "candidate_project_id",
        "input_baseline_id",
        "candidate_baseline_id",
        "candidate_binding_id",
        "candidate_check_id",
        "world_version_id",
        "snapshot_artifact_version_id",
        "target_baseline_id",
    ):
        require_identifier(review[name], name)
    _optional_identifier(review["target_binding_id"], "target_binding_id")
    require_text(review["snapshot_method_version"], "snapshot_method_version")
    for name in ("input_source_sha256", "candidate_source_sha256", "target_source_sha256"):
        _sha256(review[name], name)
    if review["original_source_sha256"] is not None:
        _sha256(review["original_source_sha256"], "original_source_sha256")
    _validate_items(review["confirmed_items"], "confirmed items")
    _validate_items(review["unconfirmed_items"], "unconfirmed items")
    if "layout" in review:
        layout = require_object(review["layout"], "candidate layout evidence")
        require_keys(layout, set(), _LAYOUT_FIELDS)
        if "issue" not in layout and "candidate_render_bundle_id" not in layout:
            raise ValueError("Candidate layout requires a retained candidate render or an issue.")
        if "candidate_render_bundle_id" in layout:
            require_identifier(layout["candidate_render_bundle_id"], "candidate_render_bundle_id")
        if (
            "issue" in layout
            and require_text(layout["issue"], "layout issue") not in _LAYOUT_ISSUES
        ):
            raise ValueError("Unknown candidate layout issue.")
        if "repair_base" in layout:
            if "candidate_render_bundle_id" not in layout:
                raise ValueError("A repair base requires a retained candidate render.")
            repair = require_object(layout["repair_base"], "row repair render")
            require_keys(repair, {"baseline_id", "bundle_id"})
            for field in ("baseline_id", "bundle_id"):
                require_identifier(repair[field], field)


def _validate_items(value: object, label: str) -> None:
    for item in require_objects(value, label):
        require_keys(item, _ITEM_FIELDS, _ITEM_OPTIONAL_FIELDS)
        require_text(item["id"], f"{label} id")
        require_text(item["property"], f"{label} property")
        require_text(item["role"], f"{label} role")
        if "basis" in item and (item["basis"], item["property"]) not in (
            ("rendered_split", "row.cantSplit"),
            ("rendered_header", "row.isHeader"),
        ):
            raise ValueError(f"{label} has an unsupported layout repair basis")
        for name in ("para_id", "location", "template_location", "template_object_id"):
            if name in item:
                require_text(item[name], f"{label} {name}")
        if "row" in item:
            _positive_integer(item["row"], f"{label} row")
        if "actual" in item:
            actual = item["actual"]
            observed = actual if isinstance(actual, list) else [actual]
            if not observed or any(
                not isinstance(value, (str, bool, int, float)) for value in observed
            ):
                raise ValueError(f"{label} actual must contain observed format values")
        group = require_object(item["group"], f"{label} group")
        require_keys(group, _GROUP_FIELDS, _GROUP_OPTIONAL_FIELDS)
        require_text(group["category"], f"{label} category")
        require_text(group["action"], f"{label} action")
        if "heading_level" in group:
            _positive_integer(group["heading_level"], f"{label} heading level")
        if "object_number" in group:
            _positive_integer(group["object_number"], f"{label} object number")
        if "table_area" in group and (
            not isinstance(group["table_area"], str) or group["table_area"] not in _TABLE_AREAS
        ):
            raise ValueError(f"{label} table area must be header, body or exception")


def _positive_integer(value: object, label: str) -> int:
    if type(value) is not int or value < 1:
        raise ValueError(f"{label} must be a positive integer")
    return value


def _optional_identifier(value: object, label: str) -> str | None:
    return None if value is None else require_identifier(value, label)


def _sha256(value: object, label: str) -> str:
    text = require_text(value, label)
    if re.fullmatch(r"[0-9a-f]{64}", text) is None:
        raise ValueError(f"{label} must be 64 lowercase hexadecimal characters")
    return text


def _review_id(review: JsonObject, name: str) -> str:
    return require_identifier(review[name], name)


def _review_sha(review: JsonObject, name: str) -> str:
    return _sha256(review[name], name)


def _require_sha_match(baseline: JsonObject, expected: str, label: str) -> None:
    if baseline["source_sha256"] != expected:
        raise ValueError(f"The retained {label} source hash differs from the review.")
