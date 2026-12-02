"""Project metadata projections used by the local workbench service.

These functions keep storage reads and presentation shaping separate from the
HTTP and manuscript operation methods.  Callbacks are supplied by the service
so tests and callers retain the existing validation and lookup boundaries.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from pathlib import Path

from research_file_workbench.common.filesystem import require_no_reparse_points
from research_file_workbench.common.json_io import JsonObject, load_json_object
from research_file_workbench.journals.store import WorldStore
from research_file_workbench.projects.models import require_project_role
from research_file_workbench.projects.service import open_project
from research_file_workbench.workbench.manuscripts import manuscript_workspace

ProjectLookup = Callable[[str], JsonObject]
DiscoveryProjectLookup = Callable[[str, frozenset[str]], JsonObject]
CheckLookup = Callable[[str], JsonObject]
RootLookup = Callable[[str], Path]


def project_paths(root: Path) -> tuple[Path, ...]:
    """List validated project directories; unknown files are never skipped silently."""
    projects = root / "projects"
    require_no_reparse_points(projects)
    if not projects.exists():
        return ()
    paths: list[Path] = []
    for path in sorted(projects.iterdir()):
        require_no_reparse_points(path)
        if not path.is_dir():
            raise ValueError("论文存储目录包含未知文件，请检查应用数据。")
        paths.append(path)
    return tuple(paths)


def referenced_candidate_project_ids(paths: Iterable[Path]) -> frozenset[str]:
    """Resolve legacy candidates from reviewed relations; unlinked copies stay ordinary."""
    candidate_ids: set[str] = set()
    for path in paths:
        candidate_ids.update(open_project(path).referenced_candidate_project_ids())
    return frozenset(candidate_ids)


def project_details(
    *,
    project_id: str,
    project_root: RootLookup,
    store: WorldStore,
    check_record: CheckLookup,
    legacy_candidate_ids: frozenset[str] = frozenset(),
) -> JsonObject:
    """Return a managed project identity with binding and latest check."""
    path = project_root(project_id)
    project_store = open_project(path)
    baseline = project_store.get_baseline()
    display_path = path / "display.json"
    require_no_reparse_points(display_path)
    display = load_json_object(display_path)
    if set(display) - {"name", "filename", "role"} or not {"name", "filename"} <= set(display):
        raise ValueError("论文显示元数据字段不完整。")
    stored_role = display.get("role")
    role = require_project_role(stored_role) if stored_role is not None else None
    if role is None:
        role = "format_candidate" if project_id in legacy_candidate_ids else "manuscript"
    name = _display_name(display.get("name"))
    filename_value = display.get("filename")
    if not isinstance(filename_value, str):
        raise ValueError("论文显示元数据文件名无效。")
    filename = _name(filename_value)
    if Path(filename).suffix.lower() != ".docx":
        raise ValueError("论文显示元数据文件名无效。")
    binding = store.get_binding(project_id)
    checks = store.list_check_metadata(project_id=project_id)
    latest: JsonObject | None = None
    if checks:
        # The store returns commit order; a clock adjustment must not hide a later check.
        latest = check_record(_text(checks[-1], "check_id"))
    return {
        "project_id": project_id,
        "name": name,
        "baseline_id": baseline["baseline_id"],
        "binding": binding,
        "latest_check": latest,
        "role": role,
    }


def discover_state(
    *, root: Path, store: WorldStore, project_lookup: DiscoveryProjectLookup
) -> JsonObject:
    """Return discovery metadata without recording a content read or review."""
    store.validate_library()
    paths = project_paths(root)
    legacy_candidate_ids = referenced_candidate_project_ids(paths)
    records: list[JsonObject] = []
    for path in paths:
        project = project_lookup(path.name, legacy_candidate_ids)
        if project["role"] != "format_candidate":
            records.append(project)
    return {
        "worlds": store.list_worlds(),
        "projects": records,
        "capabilities": {
            "scope": "journal_sources_and_selected_docx_template_comparison",
            "selected_docx_templates": True,
            "core_format_snapshots": True,
            "object_template_checks": True,
            "package_queries": True,
            "manuscript_editing": False,
            "guide_pdf_analysis": True,
            "guide_pdf_fragments": True,
            "formal_full_journal_acceptance": False,
        },
    }


def manuscript_details(
    *,
    project_id: str,
    baseline_id: str | None,
    project_lookup: ProjectLookup,
    project_root: RootLookup,
    versions_only: bool = False,
) -> JsonObject:
    """Expose selected manuscript objects and page evidence."""
    project = project_lookup(project_id)
    workspace = manuscript_workspace(
        project_root(project_id), baseline_id, versions_only=versions_only
    )
    return {"project": project, **workspace}


def history_details(
    *,
    project_id: str,
    project_lookup: ProjectLookup,
    check_record: CheckLookup,
    store: WorldStore,
    project_root: RootLookup,
) -> JsonObject:
    """Present checks, bindings, and reads in storage commit order."""
    project_lookup(project_id)
    return {
        "project_id": project_id,
        "checks": [
            check_record(_text(record, "check_id"))
            for record in store.list_check_metadata(project_id=project_id)
        ],
        "bindings": store.list_bindings(project_id),
        "reads": open_project(project_root(project_id)).list_reads(),
    }


def diff_worlds(store: WorldStore, from_version: str, to_version: str) -> JsonObject:
    """Compare effective rule content while retaining context differences explicitly."""
    before = store.get_world(from_version)
    after = store.get_world(to_version)
    key = "rule_id" if "template" in before or "template" in after else "property"
    left = {_text(rule, key): rule for rule in _records(before, "rules")}
    right = {_text(rule, key): rule for rule in _records(after, "rules")}
    changes = []
    for property_name in sorted(left.keys() | right.keys()):
        prior, current = left.get(property_name), right.get(property_name)
        fields = ("expected", "basis_status", "scope", "unit", "evidence", "resolution")
        changed = (
            prior is None
            or current is None
            or any(prior.get(field) != current.get(field) for field in fields)
        )
        changes.append(
            {
                "property": (current or prior or {}).get("property", property_name),
                "before": prior,
                "after": current,
                "status": "added"
                if prior is None
                else "removed"
                if current is None
                else "changed"
                if changed
                else "unchanged",
            }
        )
    return {
        "from_version": from_version,
        "to_version": to_version,
        "scope_changed": before["scope"] != after["scope"],
        "journal_changed": before["journal_id"] != after["journal_id"],
        "changes": changes,
    }


def _name(value: str) -> str:
    if (
        not isinstance(value, str)
        or not value.strip()
        or Path(value).name != value
        or any(c in value for c in ("/", "\\", ":", "\0"))
    ):
        raise ValueError("请提供文件名，不要提供文件路径。")
    return value


def _display_name(value: object) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("请填写论文名称。")
    if any(ord(character) < 0x20 or ord(character) == 0x7F for character in value):
        raise ValueError("论文名称不能包含控制字符。")
    return value.strip()


def _text(value: JsonObject, key: str) -> str:
    field = value.get(key)
    if not isinstance(field, str) or not field:
        raise ValueError(f"Missing {key}")
    return field


def _records(value: JsonObject, key: str) -> list[JsonObject]:
    field = value.get(key)
    if not isinstance(field, list) or any(not isinstance(item, dict) for item in field):
        raise ValueError(f"Invalid {key}")
    return field
