import type { DocxFindingVerdict } from "./docx-finding-review";
import type { DocxFormatSemanticIndex, DocxFormatSemanticLocation } from "./docx-format-finding-identity";

export interface DocxCandidateTarget {
  caseId: string;
  propertyPath: string;
  expected: unknown;
  location?: DocxFormatSemanticLocation;
}

export interface DocxCandidateVerificationTarget {
  case_id: string;
  property_path: string;
  object_ids: string[];
}

export interface DocxCandidateVerificationFinding {
  object_id: string;
  property_path: string;
  observed?: DocxCandidateFormatValue | null;
  verdict: DocxFindingVerdict;
}

type DocxCandidateFormatValue = string | number | boolean;

export function candidateVerificationTargets(
  targets: readonly DocxCandidateTarget[],
  finalIndex: DocxFormatSemanticIndex,
): DocxCandidateVerificationTarget[] {
  const byKey = new Map<string, string>();
  const runs = new Map<string, DocxFormatSemanticLocation[]>();
  for (const location of finalIndex.byObjectId.values()) {
    if (!location.run) {
      byKey.set(location.key, location.objectId);
      continue;
    }
    const list = runs.get(location.run.ownerKey) ?? [];
    list.push(location);
    runs.set(location.run.ownerKey, list);
  }
  return targets.map(({ caseId, propertyPath, location }) => {
    const object_ids: string[] = [];
    if (location?.run) {
      const span = location.run;
      const overlapping = (runs.get(span.ownerKey) ?? []).flatMap((item) => {
        const range = item.run;
        return range && range.start < span.end && range.end > span.start ? [{ item, range }] : [];
      });
      if (span.start < span.end && overlapping[0]?.range.start === span.start && overlapping.at(-1)?.range.end === span.end) {
        object_ids.push(...overlapping.map(({ item }) => item.objectId));
      }
    } else if (location) {
      const final = byKey.get(location.key);
      if (final) object_ids.push(final);
    }
    return { case_id: caseId, property_path: propertyPath, object_ids };
  });
}

export function readCandidateTargetValues(
  targets: readonly DocxCandidateTarget[],
  selection: readonly DocxCandidateVerificationTarget[],
  findings: readonly DocxCandidateVerificationFinding[],
): { confirmed: boolean; actual?: DocxCandidateFormatValue | DocxCandidateFormatValue[] }[] {
  const byField = new Map(findings.map((item) => [`${item.object_id}\0${item.property_path}`, item]));
  return targets.map((target, index) => {
    const records = selection[index].object_ids.map((objectId) => byField.get(`${objectId}\0${target.propertyPath}`));
    const confirmed = records.length > 0 && records.every((record) =>
      record?.verdict === "observed_match" && record.observed === target.expected);
    const values = records.map((record) => record?.observed).filter((value) => value != null);
    if (!values.length || values.length !== records.length) return { confirmed };
    const distinct = [...new Set(values)];
    return { confirmed, actual: distinct.length === 1 ? distinct[0] : distinct };
  });
}
