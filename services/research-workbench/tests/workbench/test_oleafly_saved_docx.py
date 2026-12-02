"""Exercise the normal Oleafly stdio command against a separate Workbench process."""

import base64
import json
import os
import subprocess
import sys
import threading
from contextlib import contextmanager
from pathlib import Path

import pytest

from research_file_workbench.common.hashing import sha256_bytes
from research_file_workbench.journals.models import SourceInput
from research_file_workbench.projects.service import open_project
from research_file_workbench.workbench.service import WorkbenchService
from research_file_workbench.workbench.template_service import adopt_template, retain_format
from tests.journals.test_analysis import template_bytes
from tests.workbench.test_server import _render_bundle_for_project
from tests.workbench.test_strict_intake import office_docx
from tests.workbench.test_template_service import adopt_payload, snapshot

CLI_BINARY = os.environ.get("OLEAFLY_TEST_CLI_BINARY")
WORKBENCH_ROOT = Path(__file__).resolve().parents[2]
pytestmark = pytest.mark.skipif(
    not CLI_BINARY, reason="Set OLEAFLY_TEST_CLI_BINARY to the built oleaflyc executable."
)


@pytest.fixture
def cli(tmp_path):
    def command(*args):
        return [str(Path(CLI_BINARY).resolve()), *args]

    environment = {
        **os.environ,
        "OLEAFLY_DATA_DIR": str(tmp_path / "app-data"),
        "OLEAFLY_WORKBENCH_PYTHON": sys.executable,
        "PYTHONPATH": str(WORKBENCH_ROOT / "src"),
        "PYTHONDONTWRITEBYTECODE": "1",
    }

    @contextmanager
    def workbench(root):
        def lifecycle(action):
            result = subprocess.run(
                command("workbench", action, "--library-root", str(root)),
                env=environment,
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
            assert result.returncode == 0, result.stderr

        lifecycle("start")
        try:
            yield
        finally:
            lifecycle("stop")

    @contextmanager
    def mcp(*args):
        with subprocess.Popen(
            command("mcp", *args),
            cwd=tmp_path,
            env=environment,
            text=True,
            encoding="utf-8",
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as process:
            deadline = threading.Timer(45, process.kill)
            deadline.start()
            request_id = 0

            def request(method, **params):
                nonlocal request_id
                request_id += 1
                message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
                process.stdin.write(json.dumps(message) + "\n")
                process.stdin.flush()
                line = process.stdout.readline()
                assert line, process.stderr.read()
                response = json.loads(line)
                assert response["id"] == request_id
                return response

            try:
                yield request
            finally:
                process.stdin.close()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    raise
                finally:
                    deadline.cancel()
            assert process.returncode == 0, process.stderr.read()

    return workbench, mcp


def call(request, name, **arguments):
    response = request("tools/call", name=name, arguments=arguments)
    assert "result" in response, response
    return response["result"]


def success(request, name, **arguments):
    result = call(request, name, **arguments)
    assert not result.get("isError"), result
    return result["structuredContent"]


def test_saved_docx_stdio_rechecks_submitted_revision_with_selected_rules(cli, tmp_path):
    workbench, mcp = cli
    root = tmp_path / "library"
    service = WorkbenchService.create(root)
    original = template_bytes()
    revised = template_bytes(((12240, 16838, 1440, 1),))
    project = service.import_manuscript("Manuscript", "paper.docx", original)
    project_id, baseline_id = project["project_id"], project["baseline_id"]
    world = service.import_world(
        "journal-test", "Rules Journal", [SourceInput("rules.docx", "template_docx", original)]
    )
    binding = service.bind(project_id, world["version_id"], None)
    width_rule = next(rule for rule in world["rules"] if rule["property"] == "page_width_twips")
    newer_world = service.revise(
        world["version_id"], width_rule["rule_id"], 12240, "Updated guide."
    )
    assert newer_world["version_id"] != world["version_id"]
    args = {"project_id": project_id, "expected_baseline_id": baseline_id}

    with (
        workbench(root),
        mcp("--library-root", str(root), "--workbench-project", project_id) as request,
    ):
        old_check = success(request, "run_docx_check", **args, mode="rules")
        old_record = service.store.get_check(old_check["check_id"])
        saved = success(
            request,
            "submit_saved_docx",
            **args,
            filename="revision.docx",
            request_id="recheck-saved-revision",
            reason="Change the page width.",
            content_base64=base64.b64encode(revised).decode("ascii"),
        )
        new_baseline = saved["result_baseline_id"]
        assert service.store.get_binding(project_id) == binding

        stale = call(request, "run_docx_check", **args, mode="rules")
        assert stale["isError"] and stale["structuredContent"]["http_status"] == 409
        assert stale["structuredContent"]["workbench"]["previous_baseline_id"] == new_baseline
        assert service.store.list_checks(project_id) == [old_record]
        assert service.store.list_bindings(project_id) == [binding]

        checked = success(
            request,
            "run_docx_check",
            **{**args, "expected_baseline_id": new_baseline},
            mode="rules",
        )
        assert checked["baseline_id"] == new_baseline
        assert checked["source_sha256"] == sha256_bytes(revised)
        assert checked["world_version_id"] == world["version_id"]
        assert checked["validity"] == "CURRENT" and checked["update_available"]
        width = next(
            result
            for result in checked["rule_results"]
            if result["rule_id"] == width_rule["rule_id"]
        )
        assert width["verdict"] == "observed_difference"
        assert width["findings"][0]["observed"] == 12240
        retained = service.store.get_check(checked["check_id"])
        previous, current = service.store.list_bindings(project_id)
        assert previous == binding
        assert current["previous_binding_id"] == previous["binding_id"]
        assert current["binding_id"] == retained["binding_id"] == checked["binding_id"]
        assert current["baseline_id"] == retained["baseline_id"] == new_baseline
        assert current["world_version_id"] == retained["world_version_id"] == world["version_id"]
        assert service.store.get_binding(project_id) == current

        historical = success(
            request, "read_docx_check", project_id=project_id, check_id=old_check["check_id"]
        )
        assert historical["validity"] == "STALE"
        assert "source_baseline_changed" in historical["stale_reasons"]
        assert historical["rule_results"] == old_check["rule_results"]
        assert service.store.get_check(old_check["check_id"]) == old_record


def test_saved_docx_stdio_uses_retained_checks_and_compare_and_swap(cli, tmp_path):
    workbench, mcp = cli
    root = tmp_path / "library"
    service = WorkbenchService.create(root)
    old_docx = office_docx(strict=False, text="Saved manuscript text")
    original = service.import_manuscript("First paper", "paper.docx", old_docx)
    other = service.import_manuscript("Other paper", "other.docx", old_docx)
    candidate = service.import_manuscript(
        "Format candidate", "candidate.docx", old_docx, role="format_candidate"
    )
    project_id, baseline_id = original["project_id"], original["baseline_id"]
    project = {"project_id": project_id}
    version = {**project, "baseline_id": baseline_id}
    author_source = root / "inputs" / project_id / "manuscript.docx"
    rules = service.import_world(
        "journal-test",
        "Rules Journal",
        [SourceInput("rules.docx", "template_docx", template_bytes())],
    )
    binding = service.bind(project_id, rules["version_id"], None)
    service.bind(other["project_id"], rules["version_id"], None)
    other_check = service.run_check(other["project_id"])
    template = adopt_template(service, adopt_payload(old_docx))
    old_snapshot = retain_format(service, {**version, "snapshot": snapshot(old_docx, size=12)})
    new_docx = office_docx(strict=True, text="Strict revised manuscript text")
    submission = {
        **project,
        "expected_baseline_id": baseline_id,
        "filename": "revision.docx",
        "request_id": "mcp-saved-revision",
        "reason": "Submit an explicit source replacement.",
        "content_base64": base64.b64encode(new_docx).decode("ascii"),
        "source_upload": True,
    }
    scope = ("--library-root", str(root), "--workbench-project", project_id)
    store = open_project(service.project_root(project_id))

    with workbench(root), mcp(*scope) as request:
        assert request("initialize")["result"]["serverInfo"]["name"] == "oleafly"
        assert [p["project_id"] for p in success(request, "list_docx_manuscripts")["projects"]] == [
            project_id
        ]
        read = success(request, "read_saved_docx", **project)
        assert read["baseline"]["baseline_id"] == baseline_id
        assert "Saved manuscript text" in json.dumps(read["evidence"])
        assert store.list_reads() == []

        checked = success(
            request, "run_docx_check", **project, expected_baseline_id=baseline_id, mode="rules"
        )
        assert checked["baseline_id"] == baseline_id
        assert checked["summary"]["observed_match"] > 0
        assert call(request, "read_docx_check", **project, check_id=other_check["check_id"])[
            "isError"
        ]
        assert call(request, "read_saved_docx", project_id=other["project_id"])["isError"]

        check_args = {
            **project,
            "expected_baseline_id": baseline_id,
            "mode": "template",
            "world_version_id": template["version_id"],
            "expected_binding_id": binding["binding_id"],
            "request_id": "retained-format-check",
        }
        compared = success(request, "run_docx_check", **check_args)
        assert compared["template_comparison"]["finding_summary"]["observed_difference"] > 0
        assert compared["source_sha256"] == sha256_bytes(old_docx)
        retain_format(service, {**version, "snapshot": snapshot(old_docx, size=14)})
        assert success(request, "run_docx_check", **check_args) == compared
        saved_check = success(request, "read_docx_check", **project, check_id=compared["check_id"])
        assert (
            saved_check["dependencies"]["snapshot_artifact_version_id"]
            == (old_snapshot["snapshot_artifact_version_id"])
        )
        refused_rules = call(
            request, "run_docx_check", **project, expected_baseline_id=baseline_id, mode="rules"
        )
        assert refused_rules["isError"]
        assert refused_rules["structuredContent"]["http_status"] == 400
        assert refused_rules["structuredContent"]["workbench"]["code"] == "template_check_required"

        saved = success(request, "submit_saved_docx", **submission)
        assert success(request, "submit_saved_docx", **submission) == saved
        assert saved["status"] == "APPLIED"
        assert store.read_artifact(saved["original_artifact_version_id"]) == new_docx
        new_baseline = saved["result_baseline_id"]
        no_snapshot = call(
            request,
            "run_docx_check",
            **{
                **check_args,
                "expected_baseline_id": new_baseline,
                "request_id": "missing-format-facts",
            },
        )
        assert no_snapshot["isError"]
        assert no_snapshot["structuredContent"]["http_status"] == 400
        assert (
            no_snapshot["structuredContent"]["workbench"]["code"] == "manuscript_snapshot_required"
        )
        assert "Check Format" in no_snapshot["structuredContent"]["workbench"]["error"]
        refused_rules = call(
            request, "run_docx_check", **project, expected_baseline_id=new_baseline, mode="rules"
        )
        assert refused_rules["isError"]
        assert refused_rules["structuredContent"]["http_status"] == 400
        assert refused_rules["structuredContent"]["workbench"]["code"] == "template_check_required"
        assert service.store.get_binding(project_id)["binding_id"] == compared["binding_id"]
        refused = call(request, "submit_saved_docx", **{**submission, "request_id": "stale-save"})
        assert refused["isError"] and refused["structuredContent"]["http_status"] == 409
        raw = refused["structuredContent"]["workbench"]
        assert raw["status"] == "BASELINE_CONFLICT" and raw["previous_baseline_id"] == new_baseline
        assert {k: v for k, v in raw.items() if k != "error"} == store.get_request(
            "local-operator", "stale-save"
        )["result"]
        assert author_source.read_bytes() == old_docx
        history = success(request, "list_docx_versions", **project)
        assert [item["baseline_id"] for item in history["baselines"]] == [baseline_id, new_baseline]
        historical_check = success(
            request, "read_docx_check", **project, check_id=checked["check_id"]
        )
        assert historical_check["validity"] == "STALE"
        assert historical_check["rule_results"] == checked["rule_results"]

        with mcp("--library-root", str(root), "--read-only") as readonly:
            tools = {tool["name"] for tool in readonly("tools/list")["result"]["tools"]}
            assert {"submit_saved_docx", "run_docx_check", "compile", "read_file"}.isdisjoint(tools)
            assert "error" in readonly("tools/call", name="submit_saved_docx", arguments=submission)
            assert call(readonly, "read_saved_docx", project_id=candidate["project_id"])["isError"]
            exported = success(readonly, "export_saved_docx", **version)
            assert base64.b64decode(exported["content_base64"]) == old_docx
            replacement = success(
                readonly, "export_saved_docx", **project, baseline_id=new_baseline
            )
            assert replacement["source_sha256"] == sha256_bytes(
                base64.b64decode(replacement["content_base64"])
            )
            assert replacement["source_sha256"] != sha256_bytes(new_docx)


def test_saved_docx_stdio_exports_only_the_selected_pdf_baseline(cli, tmp_path):
    workbench, mcp = cli
    root = tmp_path / "pdf-library"
    service = WorkbenchService.create(root)
    fixture = "s1-figures-tables"
    source = WORKBENCH_ROOT / "tests/fixtures/docx/normal" / fixture / (fixture + ".docx")
    expected_pdf = WORKBENCH_ROOT / "reports/phase0/fixtures" / fixture / (fixture + ".pdf")
    project = service.import_manuscript("Figures and tables", source.name, source.read_bytes())
    project_id, baseline_id = project["project_id"], project["baseline_id"]
    bundle = _render_bundle_for_project(
        service.project_root(project_id), baseline_id, project["source_sha256"]
    )
    selected = {
        "project_id": project_id,
        "baseline_id": baseline_id,
        "format": "pdf",
        "render_bundle_id": bundle["bundle_id"],
    }
    revised = service.update_manuscript(
        project_id,
        baseline_id,
        source.name,
        source.read_bytes(),
        "Save another version.",
        "new-version",
    )

    with workbench(root), mcp("--library-root", str(root), "--read-only") as request:
        exported = success(request, "export_saved_docx", **selected)
        assert base64.b64decode(exported["content_base64"]) == expected_pdf.read_bytes()
        assert exported["sha256"] == bundle["manifest"]["pdf_sha256"]
        wrong_version = {**selected, "baseline_id": revised["result_baseline_id"]}
        assert call(request, "export_saved_docx", **wrong_version)["isError"]
