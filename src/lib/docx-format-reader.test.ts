import type { DocxEditorInstance } from "@docx-editor.dev/core/editor";
import type { DocxFormatReadQuery } from "@oleafly/ai-tools";
import { docxFormatQuery } from "@oleafly/ai-tools";
import { openTreeSession } from "@docx-editor.dev/core/binding";
import { writeOoxmlPackage } from "@docx-editor.dev/core/store";
import { strToU8, zipSync } from "fflate";
import { assert, describe, expect, it, vi } from "vitest";
import { createDocxSession } from "./docx-session";
import { createDocxFormatReader } from "./docx-format-reader";
import { openDocxFormatFacts } from "./docx-format";
import { packToolOutput, TOOL_RESULT_MAX_CHARS } from "./ai-context-pack";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const W14 = "http://schemas.microsoft.com/office/word/2010/wordml";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const MC = "http://schemas.openxmlformats.org/markup-compatibility/2006";
const O = "urn:schemas-microsoft-com:office:office";
const p = (text: string, props = "", run = "", paraId = "") =>
  `<w:p${paraId ? ` w14:paraId="${paraId}"` : ""}><w:pPr>${props}</w:pPr><w:r><w:rPr>${run}</w:rPr><w:t>${text}</w:t></w:r></w:p>`;
interface FixtureOptions {
  relationships?: string;
  parts?: Record<string, Uint8Array>;
  contentTypes?: string;
  styles?: string;
}
function nestedDocx(text: string) {
  return zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/document.xml": strToU8(`<w:document xmlns:w="${W}"><w:body>${p(text)}<w:sectPr/></w:body></w:document>`),
  });
}
function fixture(body: string, options: FixtureOptions = {}) {
  const bytes = zipSync({
    "[Content_Types].xml": strToU8(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${options.contentTypes ?? ""}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    "_rels/.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/_rels/document.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="styles" Type="${R}/styles" Target="styles.xml"/><Relationship Id="header" Type="${R}/header" Target="header1.xml"/><Relationship Id="footnotes" Type="${R}/footnotes" Target="footnotes.xml"/>${options.relationships ?? ""}</Relationships>`),
    "word/document.xml": strToU8(`<w:document xmlns:w="${W}" xmlns:w14="${W14}"><w:body>${body}<w:sectPr/></w:body></w:document>`),
    "word/styles.xml": strToU8(`<w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:keepNext/></w:pPr><w:rPr><w:sz w:val="24"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Unused"><w:basedOn w:val="Base"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style><w:style w:type="character" w:styleId="Strong"><w:rPr><w:b/></w:rPr></w:style><w:style w:type="table" w:styleId="Grid"><w:tblPr><w:tblBorders/></w:tblPr></w:style>${options.styles ?? ""}</w:styles>`),
    "word/header1.xml": strToU8(`<w:hdr xmlns:w="${W}">${p("Header text")}</w:hdr>`),
    "word/footnotes.xml": strToU8(`<w:footnotes xmlns:w="${W}"><w:footnote w:id="1">${p("Note text")}</w:footnote></w:footnotes>`),
    ...(options.parts ?? {}),
  });
  const opened = openTreeSession(bytes);
  if (!opened.ok) throw new Error(opened.reason);
  const tree = opened.session;
  const surface = {
    session: tree, packageRevision: () => tree.packageRevision(), flushPendingInput() {},
    applyAutomationOps(stage: (relate: (url: string) => string) => Parameters<typeof tree.applyTreeOps>[0] | null) {
      const ops = stage((url) => url);
      return ops === null ? { committed: false, rejected: true, opCount: 0 } : tree.applyTreeOps(ops);
    },
    editingMode: () => "edit", collaborationSession: () => null, revisionDisplayMode: () => "allMarkup",
    replacementLanding: () => null,
    save: () => writeOoxmlPackage(tree.currentPackage()),
  };
  const session = createDocxSession({ surface, exec: () => ({ ok: true }), on: () => () => {}, can: () => ({ ok: false }) } as unknown as DocxEditorInstance);
  const captureSnapshot = vi.fn(() => ({
    revision: session.revision(),
    bytes: Promise.resolve(new Uint8Array(writeOoxmlPackage(tree.currentPackage())).buffer),
  }));
  const openFacts = vi.fn(openDocxFormatFacts);
  const read = createDocxFormatReader({ session, captureSnapshot, openFacts,
    document: () => ({ sessionId: "live", filename: "test.docx", baselineId: "saved-baseline", savedRevision: 0 }) });
  return { session, tree, read, captureSnapshot, openFacts };
}

describe("live DOCX format reader", () => {
  it("paginates live altChunk and OLE gaps by object type and binds readSource to exported node bytes", async () => {
    const altMarker = "ALTCHUNK-INTERNAL-ONLY";
    const oleMarker = "OLE-INTERNAL-ONLY";
    const rel = (id: string, type: string, target: string) =>
      `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`;
    const alt = (id: string) => `<w:altChunk xmlns:r="${R}" r:id="${id}"/>`;
    const ole = (id: string) => `<w:p><w:r><w:object><o:OLEObject xmlns:o="${O}" xmlns:r="${R}" r:id="${id}" ProgID="Package"/></w:object></w:r></w:p>`;
    const f = fixture(
      p("Before") + alt("alt1") + alt("alt2") + ole("ole1") + ole("ole2") +
        `<w:p><w:r><w:object><w:objectPr/></w:object><w:t>Plain object</w:t></w:r></w:p>` + p("After"),
      {
        contentTypes: '<Default Extension="docx" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"/><Default Extension="bin" ContentType="application/octet-stream"/>',
        relationships: rel("alt1", "aFChunk", "afchunk1.docx") + rel("alt2", "aFChunk", "afchunk2.docx") +
          rel("ole1", "oleObject", "embeddings/oleObject1.bin") + rel("ole2", "oleObject", "embeddings/oleObject2.bin"),
        parts: {
          "word/afchunk1.docx": nestedDocx(altMarker),
          "word/afchunk2.docx": nestedDocx(altMarker),
          "word/embeddings/oleObject1.bin": strToU8(oleMarker),
          "word/embeddings/oleObject2.bin": strToU8(oleMarker),
        },
      },
    );

    const altPage = await f.read({ kind: "objects", objectKind: "alt_chunk", limit: 1 });
    expect(altPage.total).toBe(2);
    const altObjects: Record<string, unknown>[] = [...(altPage.objects ?? [])];
    let nextAlt = altPage.nextQuery;
    while (nextAlt) {
      const page = await f.read(docxFormatQuery(nextAlt));
      altObjects.push(...(page.objects ?? []));
      nextAlt = page.nextQuery;
    }
    expect(altObjects.map((object) => object.kind)).toEqual(["alt_chunk", "alt_chunk"]);
    expect(altObjects.map((object) => (object.read_gap as Record<string, unknown>).code)).toEqual([
      "alt_chunk_not_expanded", "alt_chunk_not_expanded",
    ]);
    expect(altObjects.map((object) => (object.read_gap as Record<string, unknown>).relationship_id)).toEqual(["alt1", "alt2"]);
    expect(altObjects.map((object) => (object.read_gap as Record<string, unknown>).related_part)).toEqual([
      "/word/afchunk1.docx", "/word/afchunk2.docx",
    ]);

    const olePage = await f.read({ kind: "objects", objectKind: "ole", limit: 1 });
    expect(olePage.total).toBe(2);
    const oleObjects: Record<string, unknown>[] = [...(olePage.objects ?? [])];
    let nextOle = olePage.nextQuery;
    while (nextOle) {
      const page = await f.read(docxFormatQuery(nextOle));
      oleObjects.push(...(page.objects ?? []));
      nextOle = page.nextQuery;
    }
    expect(oleObjects.map((object) => object.kind)).toEqual(["ole", "ole"]);
    expect(oleObjects.map((object) => (object.read_gap as Record<string, unknown>).code)).toEqual([
      "ole_payload_not_read", "ole_payload_not_read",
    ]);
    expect(oleObjects.map((object) => (object.read_gap as Record<string, unknown>).relationship_id)).toEqual(["ole1", "ole2"]);
    expect(oleObjects.map((object) => (object.read_gap as Record<string, unknown>).related_part)).toEqual([
      "/word/embeddings/oleObject1.bin", "/word/embeddings/oleObject2.bin",
    ]);

    const facts: Awaited<ReturnType<typeof openDocxFormatFacts>> = await f.openFacts.mock.results[0]!.value;
    expect(facts.snapshot.engine).toEqual({ name: "@docx-editor.dev/core", version: "2.36.0" });
    const altPart = facts.snapshot.parts.find((part) => part.name === "/word/afchunk1.docx");
    expect(altPart).toMatchObject({ byte_length: expect.any(Number) });
    expect(altPart?.status).not.toBe("parsed");
    expect(facts.snapshot.parts.find((part) => part.name === "/word/embeddings/oleObject1.bin")).toMatchObject({ status: "binary" });
    expect(facts.snapshot.objects.map((object) => object.text ?? "").join(" ")).not.toContain(altMarker);
    expect(facts.snapshot.objects.map((object) => object.text ?? "").join(" ")).not.toContain(oleMarker);
    const paragraphs = await f.read({ kind: "paragraphs", limit: 50 });
    expect(paragraphs.paragraphs?.map((paragraph) => paragraph.text ?? paragraph.modelText ?? "").join(" ")).not.toContain(altMarker);
    expect(paragraphs.paragraphs?.map((paragraph) => paragraph.text ?? paragraph.modelText ?? "").join(" ")).not.toContain(oleMarker);
    const overview = await f.read({ kind: "overview" });
    expect(overview.overview).toMatchObject({ counts: { byKind: { alt_chunk: 2, ole: 2 } } });
    expect(overview.overview?.counts).toMatchObject({ objects: (await f.read({ kind: "objects" })).total });
    expect((overview.overview?.gaps ?? []) as { code: string; count: number; unit: string }[]).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "alt_chunk_not_expanded", count: 2, unit: "object" }),
      expect.objectContaining({ code: "ole_payload_not_read", count: 2, unit: "object" }),
    ]));

    for (const object of [altObjects[0], oleObjects[0]]) {
      const route = object.readSource;
      expect(route).toMatchObject({ kind: "nodes", node_address: { part: "/word/document.xml", source_sha256: altPage.sourceSha256 } });
      const source = await f.read(docxFormatQuery(route));
      const gap = object.read_gap as Record<string, unknown>;
      expect(source.nodes?.[0]).toMatchObject({
        node: {
          localName: object.kind === "alt_chunk" ? "altChunk" : "OLEObject",
          attributes: expect.arrayContaining([expect.objectContaining({ namespaceUri: R, localName: "id", value: gap.relationship_id })]),
        },
        node_address: { version: "xml-element-path-1", source_sha256: altPage.sourceSha256, part: "/word/document.xml" },
      });
      expect(source.sourceSha256).toBe(altPage.sourceSha256);
    }

    const other = fixture(p("Different bytes"));
    await expect(other.read(docxFormatQuery(altObjects[0]!.readSource))).rejects.toThrow("different DOCX bytes");
  });

  it("does not read semantic text or embedded objects from an unselected AlternateContent branch", async () => {
    const visible = "SELECTED-BRANCH-CONTENT";
    const hidden = "HIDDEN-BRANCH-CONTENT";
    const branch = `<mc:AlternateContent xmlns:mc="${MC}">` +
      `<mc:Choice Requires="w"><w:p><w:r><w:t>${visible}</w:t></w:r></w:p><w:altChunk xmlns:r="${R}" r:id="visible-alt"/></mc:Choice>` +
      `<mc:Fallback><w:p><w:r><w:t>${hidden}</w:t></w:r></w:p><w:altChunk xmlns:r="${R}" r:id="hidden-alt"/>` +
      `<w:p><w:r><w:object><o:OLEObject xmlns:o="${O}" xmlns:r="${R}" r:id="hidden-ole" ProgID="Package"/></w:object></w:r></w:p></mc:Fallback>` +
      `</mc:AlternateContent>`;
    const f = fixture(branch, {
      contentTypes: '<Default Extension="docx" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"/><Default Extension="bin" ContentType="application/octet-stream"/>',
      relationships: `<Relationship Id="visible-alt" Type="${R}/aFChunk" Target="visible.docx"/>` +
        `<Relationship Id="hidden-alt" Type="${R}/aFChunk" Target="hidden.docx"/>` +
        `<Relationship Id="hidden-ole" Type="${R}/oleObject" Target="embeddings/hidden.bin"/>`,
      parts: {
        "word/visible.docx": nestedDocx("VISIBLE-ALTCHUNK-BODY"),
        "word/hidden.docx": nestedDocx(hidden),
        "word/embeddings/hidden.bin": strToU8(hidden),
      },
    });

    const paragraphs = await f.read({ kind: "paragraphs", limit: 50 });
    expect(paragraphs.paragraphs?.map((paragraph) => paragraph.text ?? paragraph.modelText ?? "").join(" ")).toContain(visible);
    expect(paragraphs.paragraphs?.map((paragraph) => paragraph.text ?? paragraph.modelText ?? "").join(" ")).not.toContain(hidden);
    const alt = await f.read({ kind: "objects", objectKind: "alt_chunk", limit: 50 });
    expect(alt.total).toBe(1);
    expect(alt.objects?.[0]).toMatchObject({ kind: "alt_chunk", read_gap: { relationship_id: "visible-alt" } });
    expect((await f.read({ kind: "objects", objectKind: "ole", limit: 50 })).total).toBe(0);
    const facts: Awaited<ReturnType<typeof openDocxFormatFacts>> = await f.openFacts.mock.results[0]!.value;
    expect(facts.embeddedGaps.map((object) => [object.kind, object.read_gap.relationship_id])).toEqual([["alt_chunk", "visible-alt"]]);
    expect(facts.snapshot.objects.some((object) => object.text?.includes(hidden))).toBe(false);
  });

  it("does not report a plain w:object container as an unread OLE payload", async () => {
    const f = fixture(p("Before") + `<w:p><w:r><w:object><w:objectPr/></w:object><w:t>Plain object</w:t></w:r></w:p>`);
    expect((await f.read({ kind: "objects", objectKind: "ole", limit: 50 })).total).toBe(0);
    const overview = await f.read({ kind: "overview" });
    const gaps = (overview.overview?.gaps ?? []) as { code: string }[];
    expect(gaps.some((gap) => gap.code === "ole_payload_not_read")).toBe(false);
    const facts: Awaited<ReturnType<typeof openDocxFormatFacts>> = await f.openFacts.mock.results[0]!.value;
    expect(facts.embeddedGaps).toEqual([]);
  });

  it("rejects an embedded gap's old source address after a package-only edit", async () => {
    const f = fixture(p("Before") + `<w:altChunk xmlns:r="${R}" r:id="import"/>`);
    const first = await f.read({ kind: "objects", objectKind: "alt_chunk" });
    const address = docxFormatQuery(first.objects?.[0]?.readSource);
    expect((await f.read(address)).nodes?.[0]).toMatchObject({ node: { localName: "altChunk" } });
    expect(f.captureSnapshot).toHaveBeenCalledTimes(1);

    expect(f.tree.ensureHyperlinkRelationship("https://example.invalid/new-relationship")).toBeTruthy();
    expect(f.session.revision()).toBe(first.revision);
    await expect(f.read(address)).rejects.toThrow("different DOCX bytes");
    const current = await f.read({ kind: "objects", objectKind: "alt_chunk" });
    expect(current.sourceSha256).not.toBe(first.sourceSha256);
    expect((await f.read(docxFormatQuery(current.objects?.[0]?.readSource))).nodes?.[0])
      .toMatchObject({ node: { localName: "altChunk" } });
    expect(f.captureSnapshot).toHaveBeenCalledTimes(2);
  });

  it("keeps paragraph identities across a filtered branch and exposes branch-dependent text as read-only", async () => {
    const branch = (choice: string, fallback: string) => `<mc:AlternateContent xmlns:mc="${MC}">` +
      `<mc:Choice Requires="w">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`;
    const f = fixture(p("Same") + branch(p("Selected"), p("Hidden1") + p("Hidden2")) +
      `<w:p>${branch("<w:r><w:t>Chosen inline</w:t></w:r>", "<w:r><w:t>Fallback inline</w:t></w:r>")}</w:p>` + p("Same"));
    const duplicates = f.session.listParagraphs().filter((paragraph) => paragraph.text === "Same");
    expect(duplicates).toHaveLength(2);
    const first = await f.read({ kind: "paragraphs", part: "/word/document.xml", limit: 4 });
    expect(first.total).toBe(4);
    const paragraphs = [...(first.paragraphs ?? [])];
    for (let offset = first.nextOffset; offset !== null;) {
      const next = await f.read({ kind: "paragraphs", part: "/word/document.xml", limit: 4, offset, expectedRevision: first.revision });
      paragraphs.push(...(next.paragraphs ?? []));
      offset = next.nextOffset;
    }
    expect(paragraphs.map((paragraph) => [paragraph.text, paragraph.paragraphRef, paragraph.textProjection])).toEqual([
      ["Same", duplicates[0].handle.ref, "model"],
      ["Selected", undefined, "export_text"],
      ["Chosen inline", undefined, "export_text"],
      ["Same", duplicates[1].handle.ref, "model"],
    ]);
    expect(paragraphs[1]).toMatchObject({
      node_address: { path: [0, 0, 1, 0, 0] }, liveAddressing: "unavailable", modelTextAddressable: false,
    });
  });

  it("distinguishes retained XML node counts from semantic reading and links model placeholders to content atoms", async () => {
    const f = fixture(p("First") + `<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:sSub><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sub><m:r><m:t>1</m:t></m:r></m:sub></m:sSub></m:oMath></w:p>`);
    const semantics = vi.spyOn(f.session, "readParagraph");
    const overview = await f.read({ kind: "overview" });
    expect(overview.overview).toMatchObject({
      countUnits: { unsupported_node: "xml_node" },
      gaps: expect.arrayContaining([expect.objectContaining({ code: "structural_only", unit: "xml_node", semanticReading: "read_docx_document" })]),
      read: { content: { tool: "read_docx_document", arguments: { offset: 0, expected_revision: 0 } } },
    });
    expect(semantics).not.toHaveBeenCalled();
    const result = await f.read({ kind: "paragraphs", part: "/word/document.xml", offset: 1, limit: 1 });
    expect(result.paragraphs?.[0]).toMatchObject({
      modelText: "\uFFFC",
      contentCoverage: { projection: "addressing_text", semanticAtomsIncluded: false },
      contentRead: { tool: "read_docx_document", arguments: { offset: 1, limit: 1, expected_revision: 0 } },
    });
  });

  it("keeps format pages and continuation queries intact through the Agent transport", async () => {
    const text = '中文😀 "quoted"\\path '.repeat(1500).trimEnd();
    const f = fixture(p(text));
    f.openFacts.mockImplementationOnce(async (bytes) => {
      const facts = await openDocxFormatFacts(bytes);
      const style = facts.snapshot.style_definitions?.[0];
      if (!style) throw new Error("Missing style");
      style.properties.run.large_metadata = '"\\\n格式'.repeat(3000);
      return facts;
    });
    for (const kind of ["overview", "paragraphs", "objects", "nodes", "styles"] as const) {
      const result = await f.read({ kind, limit: 50, textLimit: 16000 });
      expect(JSON.stringify(result).length, kind).toBeLessThanOrEqual(10_000);
      expect(JSON.stringify(result).length).toBeLessThan(TOOL_RESULT_MAX_CHARS);
      expect(packToolOutput(result), kind).toEqual(result);
      expect(result).toHaveProperty("nextQuery");
      expect(result).not.toHaveProperty("preview");
    }
    let offset = 0;
    let reconstructed = "";
    do {
      const result = await f.read({ kind: "paragraphs", part: "/word/document.xml", textOffset: offset, textLimit: 16000, limit: 1 });
      expect(packToolOutput(result)).toEqual(result);
      const paragraph = result.paragraphs?.[0];
      reconstructed += paragraph?.modelText;
      const next = paragraph?.textContinuation as { text_offset: number; expected_revision: number } | null;
      if (!next) break;
      expect(next.expected_revision).toBe(result.revision);
      expect(next.text_offset).toBeGreaterThan(offset);
      offset = next.text_offset;
    } while (offset < text.length);
    expect(reconstructed).toBe(text);
  });

  it("reads raw nodes and declared styles without building the live paragraph directory", async () => {
    const f = fixture(p("First") + p("Second"));
    const list = vi.spyOn(f.session, "listParagraphs");
    const locate = vi.spyOn(f.session, "paragraphLocator");
    const nodes = await f.read({ kind: "nodes", part: "/word/document.xml", localName: "t", limit: 1 });
    const next = await f.read({ kind: "nodes", part: "/word/document.xml", localName: "t", offset: nodes.nextOffset ?? 1, limit: 1 });
    expect(nodes.nextOffset).toBe(1);
    expect(nodes.nextQuery).toMatchObject({ kind: "nodes", part: "/word/document.xml", local_name: "t", offset: 1, limit: 1, expected_revision: nodes.revision });
    expect(nodes.nodes).toHaveLength(1);
    expect(next.nodes).toHaveLength(1);
    expect(next.nextOffset).toBeNull();
    expect(next.nextQuery).toBeNull();
    const stylesPage = await f.read({ kind: "styles", limit: 1 });
    expect(stylesPage.nextQuery).toMatchObject({ kind: "styles", offset: 1, limit: 1, expected_revision: stylesPage.revision });
    const styles = await f.read({ kind: "styles", styleId: "Unused" });
    expect(styles.styles?.[0]).toMatchObject({ style_id: "Unused" });
    expect(list).not.toHaveBeenCalled();
    expect(locate).not.toHaveBeenCalled();
    expect(f.captureSnapshot).toHaveBeenCalledTimes(1);
    expect(f.openFacts).toHaveBeenCalledTimes(1);
  });

  it("preserves attribute selectors while continuing a raw node page", async () => {
    const f = fixture(p("Text"));
    const first = await f.read({
      kind: "nodes",
      part: "/word/styles.xml",
      namespaceUri: W,
      localName: "style",
      attribute: { namespaceUri: W, localName: "type", value: "paragraph" },
      limit: 1,
    });
    expect(first.nextQuery).toMatchObject({
      kind: "nodes",
      part: "/word/styles.xml",
      namespace_uri: W,
      local_name: "style",
      attribute: { namespace_uri: W, local_name: "type", value: "paragraph" },
      offset: 1,
      limit: 1,
      expected_revision: first.revision,
    });
    const continuation = first.nextQuery as Record<string, unknown>;
    const attribute = continuation.attribute as Record<string, unknown>;
    const second = await f.read({
      kind: "nodes",
      part: String(continuation.part),
      namespaceUri: String(continuation.namespace_uri),
      localName: String(continuation.local_name),
      attribute: {
        namespaceUri: String(attribute.namespace_uri),
        localName: String(attribute.local_name),
        value: String(attribute.value),
      },
      offset: Number(continuation.offset),
      limit: Number(continuation.limit),
      expectedRevision: Number(continuation.expected_revision),
    });
    const styleIds = [first, second].flatMap((result) => result.nodes ?? []).map((record) => {
      const node = record.node as { attributes?: { localName: string; value: string }[] };
      return node.attributes?.find((entry) => entry.localName === "styleId")?.value;
    });
    expect(styleIds).toEqual(["Base", "Unused"]);
    expect(second.nextQuery).toBeNull();
  });

  it("reuses the live paragraph directory across pages and rebuilds it after mutation", async () => {
    const f = fixture(p("First") + p("Second"));
    const list = vi.spyOn(f.session, "listParagraphs");
    const locate = vi.spyOn(f.session, "paragraphLocator");
    const [first, second] = await Promise.all([
      f.read({ kind: "paragraphs", part: "/word/document.xml", limit: 1 }),
      f.read({ kind: "paragraphs", part: "/word/document.xml", offset: 1, limit: 1 }),
    ]);
    expect(first.paragraphs?.[0]).toMatchObject({ modelText: "First" });
    expect(second.paragraphs?.[0]).toMatchObject({ modelText: "Second" });
    expect(first.nextQuery).toMatchObject({ kind: "paragraphs", part: "/word/document.xml", offset: 1, limit: 1,
      expected_revision: first.revision });
    const overview = await f.read({ kind: "overview", limit: 1 });
    expect(overview.nextQuery).toMatchObject({ kind: "overview", offset: 1, limit: 1, expected_revision: overview.revision });
    const objects = await f.read({ kind: "objects", limit: 1 });
    expect(objects.nextQuery).toMatchObject({ kind: "objects", offset: 1, limit: 1, expected_revision: objects.revision });
    await f.read({ kind: "objects", paragraphRef: String(second.paragraphs?.[0].paragraphRef) });
    expect(list).toHaveBeenCalledTimes(1);
    expect(locate).toHaveBeenCalledTimes(2);
    const paragraph = list.mock.results[0].value[0];
    expect(f.session.formatParagraph?.(paragraph.handle, f.session.revision(), { paragraph: { keepNext: true } })?.ok).toBe(true);
    const changed = await f.read({ kind: "paragraphs", part: "/word/document.xml", limit: 1 });
    expect(changed.paragraphs?.[0]).toMatchObject({ modelText: "First", properties: { paragraph: { keepNext: true } } });
    expect(changed.document).toMatchObject({ sessionRevision: 1, dirty: true });
    await f.read({ kind: "paragraphs", part: "/word/document.xml", offset: 1, limit: 1 });
    expect(list).toHaveBeenCalledTimes(2);
    expect(locate).toHaveBeenCalledTimes(4);
    expect(f.captureSnapshot).toHaveBeenCalledTimes(2);
    expect(f.openFacts).toHaveBeenCalledTimes(2);
  });

  it("does not replace the current directory when an older facts read finishes after mutation", async () => {
    const f = fixture(p("Before"));
    const paragraph = f.session.listParagraphs()[0];
    const list = vi.spyOn(f.session, "listParagraphs");
    const locate = vi.spyOn(f.session, "paragraphLocator");
    let complete!: () => void;
    f.openFacts.mockImplementationOnce(async (bytes) => {
      const facts = await openDocxFormatFacts(bytes);
      return new Promise((resolve) => { complete = () => resolve(facts); });
    });
    const pending = f.read({ kind: "paragraphs" });
    const rejected = expect(pending).rejects.toThrow("session changed");
    await vi.waitFor(() => expect(complete).toBeTypeOf("function"));
    expect(f.session.formatParagraph?.(paragraph.handle, 0, { paragraph: { keepNext: true } })?.ok).toBe(true);
    const current = await f.read({ kind: "paragraphs", part: "/word/document.xml" });
    expect(current.paragraphs?.[0]).toMatchObject({ properties: { paragraph: { keepNext: true } } });
    complete();
    await rejected;
    expect((await f.read({ kind: "paragraphs", part: "/word/document.xml" })).sourceSha256).toBe(current.sourceSha256);
    expect(list).toHaveBeenCalledTimes(1);
    expect(locate).toHaveBeenCalledTimes(1);
    expect(f.openFacts).toHaveBeenCalledTimes(2);
  });

  it("keeps the serialized paragraph stable while following oversized record continuation", async () => {
    const text = "变化中文😀".repeat(2000);
    const f = fixture(p(text));
    f.openFacts.mockImplementationOnce(async (bytes) => {
      const facts = await openDocxFormatFacts(bytes);
      const paragraph = facts.snapshot.objects.find((object) => object.kind === "paragraph");
      if (!paragraph) throw new Error("Missing paragraph");
      paragraph.properties.large_metadata = "格式".repeat(10000);
      return facts;
    });
    let offset = 0;
    let json = "";
    let recordLength: unknown;
    do {
      const result = await f.read({ kind: "paragraphs", part: "/word/document.xml", textOffset: offset, limit: 1 });
      const record = result.paragraphs?.[0];
      recordLength ??= record?.recordJsonLength;
      expect(record?.recordJsonLength).toBe(recordLength);
      expect(record?.recordJsonOffset).toBe(offset);
      json += record?.recordJson;
      const next = record?.recordJsonContinuation as { text_offset: number } | null;
      if (!next) break;
      expect(next).toMatchObject({ expected_revision: result.revision });
      offset = next.text_offset;
    } while (offset < Number(recordLength));
    expect(JSON.parse(json)).toMatchObject({ text, modelText: text, modelTextOffset: 0, textOffset: 0 });
  });

  it("bounds final Chinese paragraph and shallow-node UTF8 pages and reconstructs every text unit", async () => {
    const text = "中文长段😀".repeat(3000);
    const f = fixture(p(text));
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    let offset = 0;
    let reconstructed = "";
    do {
      const result = await f.read({ kind: "paragraphs", part: "/word/document.xml", textOffset: offset, textLimit: 16000, limit: 50 });
      expect(bytes(result)).toBeLessThanOrEqual(24 * 1024);
      const paragraph = result.paragraphs?.[0];
      expect(paragraph?.modelTextOffset).toBe(offset);
      reconstructed += paragraph?.modelText;
      const next = paragraph?.textContinuation as { text_offset: number } | null;
      if (!next) break;
      expect(next).toMatchObject({ expected_revision: result.revision });
      expect(next.text_offset).toBeGreaterThan(offset);
      offset = next.text_offset;
    } while (offset < text.length);
    expect(reconstructed).toBe(text);
    const initial = await f.read({ kind: "nodes", part: "/word/document.xml", localName: "t", limit: 50 });
    expect(bytes(initial)).toBeLessThanOrEqual(24 * 1024);
    const node = initial.nodes?.[0];
    let json = String(node?.nodeJson);
    let next = node?.nodeJsonContinuation as Record<string, unknown> | null;
    expect(node?.node_address).toBeDefined();
    expect(next).toMatchObject({ node_address: node?.node_address, expected_revision: initial.revision });
    expect(next).not.toHaveProperty("path");
    while (next) {
      const result = await f.read(docxFormatQuery(next));
      expect(bytes(result)).toBeLessThanOrEqual(24 * 1024);
      json += result.nodes?.[0].nodeJson;
      next = result.nodes?.[0].nodeJsonContinuation as typeof next;
      if (next) expect(next).toMatchObject({ expected_revision: result.revision });
    }
    expect(JSON.parse(json).textValues.map((item: { value: string }) => item.value).join("")).toBe(text);
  });

  it("reads inherited formats, unused styles and nonbody text from the actual core export", async () => {
    const f = fixture(p("Inherited", '<w:pStyle w:val="Base"/>') + p("Override", '<w:pStyle w:val="Base"/><w:keepNext w:val="0"/>', '<w:b/>'));
    const overview = await f.read({ kind: "overview", limit: 1 });
    expect(overview.overview).toMatchObject({ counts: { paragraphs: 4, styles: 4 }, capabilities: { rawPathsWritable: false },
      gaps: expect.arrayContaining([expect.objectContaining({ code: "live_handle_coverage", count: 2 })]),
      read: { paragraphs: { kind: "paragraphs", offset: 0, limit: 1 } } });
    expect(overview.total).toBeGreaterThan(1);
    const inherited = await f.read({ kind: "paragraphs", text: "Inherited" });
    expect(inherited.paragraphs?.[0]).toMatchObject({ paragraphRef: expect.any(String), modelText: "Inherited",
      properties: { paragraph: { keepNext: true } }, evidence: { style_chain: [{ style_id: "Base" }] } });
    const override = await f.read({ text: "Override", objectKind: "paragraph" });
    expect(override.objects?.[0]).toMatchObject({ properties: { paragraph: { keepNext: false } },
      source: { addressing: "export_evidence_only" }, paragraphRef: expect.any(String) });
    const styles = await f.read({ kind: "styles" });
    const styleRecords = [...(styles.styles ?? [])];
    let nextStyle = styles.nextOffset;
    while (nextStyle !== null) {
      const page = await f.read({ kind: "styles", offset: nextStyle, expectedRevision: styles.revision });
      styleRecords.push(...(page.styles ?? []));
      nextStyle = page.nextOffset;
    }
    expect(styleRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ style_id: "Unused", effective_status: "paragraph_and_run", properties: expect.objectContaining({ run: expect.objectContaining({ fontSizePt: 12 }) }) }),
      expect.objectContaining({ style_id: "Strong", effective_status: "run", properties: expect.objectContaining({ run: expect.objectContaining({ bold: true }) }) }),
      expect.objectContaining({ style_id: "Grid", effective_status: "declaration_only", properties: expect.objectContaining({ paragraph: {}, run: {} }), declared: expect.any(Object) }),
    ]));
    const header = await f.read({ kind: "paragraphs", role: "header" });
    expect(header.paragraphs?.[0]).toMatchObject({ text: "Header text", liveAddressing: "unavailable", textProjection: "export_text" });
    expect(header.paragraphs?.[0]).not.toHaveProperty("modelText");
    expect((await f.read({ kind: "paragraphs", role: "footnote" })).paragraphs?.[0]).toMatchObject({ text: "Note text" });
    expect(f.captureSnapshot).toHaveBeenCalledTimes(1);
    expect(f.openFacts).toHaveBeenCalledTimes(1);
  });

  it("reports paragraph coverage by part and gives a direct route to export-only stories", async () => {
    const f = fixture(`${p("Body")}<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>${p("Cell")}</w:tc></w:tr></w:tbl>`);
    const overview = await f.read({ kind: "overview", limit: 10 });
    expect(overview.overview).toMatchObject({
      coverage: {
        paragraphs: {
          total: 4,
          live: 2,
          exportOnly: 2,
          table: 1,
          tableLive: 1,
          byRole: { unknown: 2, header: 1, footnote: 1 },
          byPart: {
            "/word/document.xml": { total: 2, live: 2, exportOnly: 0, table: 1, tableLive: 1, unknown: 2 },
            "/word/header1.xml": { total: 1, live: 0, exportOnly: 1, table: 0, tableLive: 0, unknown: 0 },
            "/word/footnotes.xml": { total: 1, live: 0, exportOnly: 1, table: 0, tableLive: 0, unknown: 0 },
          },
        },
      },
      gaps: expect.arrayContaining([expect.objectContaining({
        code: "live_handle_coverage",
        count: 2,
        byPart: { "/word/header1.xml": 1, "/word/footnotes.xml": 1 },
        read: expect.objectContaining({ kind: "paragraphs", object_id: expect.any(String) }),
      })]),
    });
    assert(overview.overview, "Expected overview details.");
    const gaps = overview.overview.gaps;
    assert(Array.isArray(gaps), "Expected overview gaps.");
    const gap = (gaps as { code: string; read: Record<string, unknown> }[])
      .find((item) => item.code === "live_handle_coverage");
    assert(gap, "Expected a live handle coverage gap.");
    const drilldown = await f.read({ kind: "paragraphs", objectId: String(gap.read.object_id), offset: 0, limit: 1 });
    expect(drilldown.paragraphs?.[0]).toMatchObject({ text: "Header text", liveAddressing: "unavailable", textProjection: "export_text" });
  });

  it("preserves unknown paragraph and run roles through public reads", async () => {
    const f = fixture(p("Unclassified observation"));
    const paragraph = (await f.read({ kind: "paragraphs", role: "unknown", limit: 10 })).paragraphs?.[0];
    expect(paragraph).toMatchObject({
      role: "unknown",
      role_basis: expect.arrayContaining([expect.objectContaining({ source: "context", value: "No supported semantic role evidence" })]),
      modelText: "Unclassified observation",
    });
    const objects = await f.read({ paragraphRef: String(paragraph?.paragraphRef), limit: 10 });
    expect(objects.objects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "paragraph", role: "unknown" }),
      expect.objectContaining({ kind: "run", role: "unknown", text: "Unclassified observation" }),
    ]));
    expect(objects.objects?.some((object) => object.role === "body")).toBe(false);
  });

  it("paginates without loss and links duplicate/empty/table paragraphs by live structural identity", async () => {
    const f = fixture(`${p("Duplicate")}${p("")}<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc>${p("Duplicate")}</w:tc></w:tr></w:tbl>${p("End")}`);
    const refs = f.session.listParagraphs().map((item) => item.handle.ref);
    const first = await f.read({ kind: "paragraphs", part: "/word/document.xml", limit: 2 });
    const second = await f.read({ kind: "paragraphs", part: "/word/document.xml", offset: first.nextOffset ?? 0, limit: 2 });
    expect([...(first.paragraphs ?? []), ...(second.paragraphs ?? [])].map((item) => item.paragraphRef)).toEqual(refs);
    expect(second.nextOffset).toBeNull();
    const duplicate = await f.read({ kind: "paragraphs", text: "Duplicate" });
    expect(duplicate.paragraphs?.map((item) => item.paragraphRef)).toEqual([refs[0], refs[2]]);
    const focused = await f.read({ paragraphRef: refs[2] });
    expect(focused.objects).toHaveLength(2);
    expect(focused.objects?.every((item) => item.paragraphRef === refs[2])).toBe(true);
  });

  it("returns bounded direct formatting and object text for an oversized live paragraph", async () => {
    const text = "A".repeat(1200);
    const f = fixture(p(text, "<w:keepNext/>", "<w:b/>"));
    const listed = await f.read({ kind: "paragraphs", text: "A", limit: 1, textLimit: 20 });
    const focused = await f.read({ paragraphRef: String(listed.paragraphs?.[0].paragraphRef), textLimit: 100 });
    expect(focused.paragraph).toMatchObject({
      paragraphRef: listed.paragraphs?.[0].paragraphRef,
      text: "A".repeat(1000),
      textTruncated: true,
      textLength: text.length,
      paragraph: { keepNext: true },
      readText: { kind: "paragraphs", paragraph_ref: listed.paragraphs?.[0].paragraphRef, text_offset: 0, limit: 1, expected_revision: focused.revision },
    });
    const paragraph = focused.objects?.find((object) => object.kind === "paragraph");
    const run = focused.objects?.find((object) => object.kind === "run");
    expect(paragraph).toMatchObject({
      text: "A".repeat(100),
      textTruncated: true,
      textLength: text.length,
      readText: { object_id: paragraph?.object_id, text_offset: 0, text_limit: 100, limit: 1, expected_revision: focused.revision },
    });
    expect(run).toMatchObject({
      text: "A".repeat(100),
      textTruncated: true,
      textLength: text.length,
      readText: { object_id: paragraph?.object_id, text_offset: 0, text_limit: 100, limit: 1, expected_revision: focused.revision },
    });
  });

  it("reads model fields without inventing snapshot offsets and leaves missing model interfaces read-only", async () => {
    const f = fixture(`<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>99</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve"> tail😀</w:t></w:r></w:p>`);
    const read = await f.read({ kind: "paragraphs", part: "/word/document.xml" });
    expect(read.paragraphs?.[0]).toMatchObject({ modelText: "\uFFFC tail😀", modelTextLength: 8,
      modelTextAddressable: true, rangeWritePolicy: "protected_plain_text" });
    expect(read.paragraphs?.[0]).not.toHaveProperty("writableTextRange");
    f.session.readParagraphModelText = undefined;
    const readOnly = await f.read({ kind: "paragraphs", part: "/word/document.xml" });
    expect(readOnly.paragraphs?.[0]).toMatchObject({ modelTextAddressable: false, textProjection: "export_text" });
    expect(readOnly.paragraphs?.[0]).not.toHaveProperty("modelText");
  });

  it("preserves live field handles and pairs cached results with exact field and bookmark locations", async () => {
    const field = (instruction: string, result: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${instruction}</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${result}</w:t></w:r>` +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const simple = (instruction: string, result: string) =>
      `<w:fldSimple w:instr="${instruction}"><w:r><w:t>${result}</w:t></w:r></w:fldSimple>`;
    const caption = (id: string, name: string, text: string) =>
      `<w:p w14:paraId="${id}"><w:pPr><w:pStyle w:val="Caption"/></w:pPr>` +
      `<w:bookmarkStart w:id="${name}" w:name="${name}"/><w:r><w:t>${text}</w:t></w:r>` +
      `<w:bookmarkEnd w:id="${name}"/></w:p>`;
    const header = `<w:hdr xmlns:w="${W}"><w:p>${simple("PAGE", "7")}</w:p></w:hdr>`;
    const f = fixture(
      caption("1A2B3C4D", "Figure_1", "Figure 1. Result") +
      `<w:p w14:paraId="2B3C4D5E">${field("REF Figure_1 \\h", "1")}${field("PAGEREF Figure_1", "4")}` +
      `${field("NOTEREF Figure_1 \\f", "1")}${field('STYLEREF "Heading 1" \\s', "Intro")}</w:p>` +
      `<w:p w14:paraId="3C4D5E6F"><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t>Figure </w:t></w:r>` +
      `${simple("SEQ Figure \\* ARABIC", "2")}<w:r><w:t xml:space="preserve">. Second</w:t></w:r></w:p>` +
      `<w:p>${simple("TOC \\o &quot;1-3&quot;", "Contents")}</w:p>` +
      `<w:p>${field("REF Missing_Bookmark", "?")}</w:p>`,
      {
        styles: '<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/></w:style>',
        parts: { "word/header1.xml": strToU8(header) },
      },
    );

    const first = await f.read({ kind: "review", limit: 50 });
    expect(first.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.review).toEqual(expect.any(Array));
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(10_000);
    const records: Record<string, unknown>[] = [];
    let page = first;
    while (page) {
      records.push(...(page.review as Record<string, unknown>[]));
      if (!page.nextQuery) break;
      page = await f.read(page.nextQuery as DocxFormatReadQuery);
    }
    const fields = records.filter((record) => record.kind === "field");
    const byKind = (kind: string) => fields.find((record) => record.field_kind === kind);
    expect(byKind("REF")).toMatchObject({
      category: "reference",
      support: "supported",
      target: { name: "Figure_1", status: "present", paragraph: { node_address: { source_sha256: first.sourceSha256 } } },
      result: { status: "cached_not_recalculated", text_preview: "1" },
      paragraph_ref: expect.any(String),
      atom_object_ref: expect.any(String),
      model_range: { start: 0, end: 1 },
      live_addressing: "paragraphRef",
      paragraph_read: { kind: "paragraphs", expected_revision: first.revision },
      read: { expected_revision: first.revision, node_address: { source_sha256: first.sourceSha256 } },
      review: { status: "not_performed", applications: ["Microsoft Word", "WPS Office"],
        detail: expect.stringContaining("Update fields") },
    });
    expect(byKind("PAGEREF")).toMatchObject({ target: { name: "Figure_1", status: "present" },
      result: { status: "cached_not_recalculated" } });
    expect(byKind("NOTEREF")).toMatchObject({ target: { name: "Figure_1", status: "present" } });
    const headingStyle = fields.find((record) => record.field_kind === "STYLEREF" &&
      (record.target as Record<string, unknown>).name === "Heading 1");
    expect(headingStyle).toMatchObject({ target: { kind: "style", status: "cannot_determine" } });
    expect(headingStyle).not.toHaveProperty("target.read");
    expect(fields.find((record) => record.target && (record.target as Record<string, unknown>).name === "Missing_Bookmark"))
      .toMatchObject({ target: { status: "missing" }, result: { status: "cached_not_recalculated", text_preview: "?" } });
    expect(byKind("SEQ")).toMatchObject({
      category: "numbering",
      target: { name: "Figure", status: "present" },
      numbering: { status: "not_recalculated", evidence: "seq_field", cached_value: "2" },
    });
    expect(JSON.stringify(byKind("SEQ"))).not.toContain("observed_sequence_index");
    expect(byKind("TOC")).toMatchObject({ category: "toc", target: { status: "not_applicable" } });
    expect(byKind("PAGE")).toMatchObject({ category: "page", story: "header",
      support: "supported", read_status: "export_story_field",
      live_addressing: "unavailable", target: { status: "not_applicable" },
      result: { status: "cached_not_recalculated", text_preview: "7" } });
    expect(records.filter((record) => record.kind === "caption")).toEqual(expect.arrayContaining([
      expect.objectContaining({ caption: expect.objectContaining({ label: "figure", number_text: "1",
          role_evidence_scope: "style_evidence_not_constraint",
          role_evidence: expect.arrayContaining([
            expect.objectContaining({ source: "style_id", value: "Caption", certainty: "uncertain" }),
          ]) }),
        numbering: expect.objectContaining({ evidence: "manual_text" }),
        review: expect.objectContaining({ status: "not_performed", applications: ["Microsoft Word", "WPS Office"],
          detail: expect.stringContaining("numbering, order and cross-references") }) }),
      expect.objectContaining({ caption: expect.objectContaining({ label: "figure", number_text: "2" }),
        numbering: expect.objectContaining({ evidence: "seq_field", cached_value: "2" }) }),
    ]));
    const captionOnly = await f.read({ kind: "review", objectKind: "caption", limit: 50 });
    expect(captionOnly.review?.every((record) => record.kind === "caption")).toBe(true);
    const firstPage = await f.read({ kind: "review", limit: 1 });
    expect(firstPage.nextQuery).toMatchObject({ kind: "review", offset: 1, limit: 1,
      expected_source_sha256: first.sourceSha256,
      expected_revision: firstPage.revision });
    const next = await f.read(firstPage.nextQuery as DocxFormatReadQuery);
    expect(next.revision).toBe(firstPage.revision);
    const pinnedPage = await f.read({ kind: "review", limit: 1, expectedSourceSha256: first.sourceSha256 });
    expect(pinnedPage.nextQuery).toMatchObject({ expected_source_sha256: first.sourceSha256 });
    await expect(f.read({ kind: "review", expectedSourceSha256: "0".repeat(64) }))
      .rejects.toThrow("Start a fresh format query without the old nextQuery");
    const route = records[0].read as Record<string, unknown>;
    const source = await f.read(docxFormatQuery(route));
    expect(source.nodes).toHaveLength(1);
    expect(source.sourceSha256).toBe(first.sourceSha256);
    expect(source.nodes?.[0]).toMatchObject({ node: { localName: "p" } });
    const refSource = byKind("REF")?.field_source as { read: unknown };
    expect((await f.read(docxFormatQuery(refSource.read))).nodes?.[0]).toMatchObject({ node: { localName: "fldChar" } });
    const headerRoute = byKind("PAGE")?.read;
    const headerSource = await f.read(docxFormatQuery(headerRoute));
    expect(headerSource.nodes?.[0]).toMatchObject({
      node_address: { part: "/word/header1.xml" },
      node: { localName: "fldSimple" },
    });
  });

  it("reports a textbox field once with a bookmark and cache, bound to its export location", async () => {
    const field = (instruction: string, result: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>${instruction}</w:instrText>` +
      `<w:fldChar w:fldCharType="separate"/><w:t>${result}</w:t><w:fldChar w:fldCharType="end"/></w:r>`;
    const textbox =
      `<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:textbox>` +
      `<w:txbxContent><w:p><w:bookmarkStart w:id="textbox-target" w:name="TextboxTarget"/>` +
      `<w:r><w:t>Target</w:t></w:r><w:bookmarkEnd w:id="textbox-target"/>` +
      `${field("REF TextboxTarget \\h", "1")}</w:p></w:txbxContent>` +
      `</v:textbox></v:shape></w:pict></w:r></w:p>`;
    const f = fixture(textbox);

    const records: Record<string, unknown>[] = [];
    let page = await f.read({ kind: "review", limit: 10 });
    while (true) {
      records.push(...(page.review as Record<string, unknown>[]));
      if (!page.nextQuery) break;
      page = await f.read(page.nextQuery as DocxFormatReadQuery);
    }

    const fields = records.filter((record) => record.kind === "field");
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({
      story: "textbox",
      field_kind: "REF",
      support: "supported",
      read_status: "export_story_field",
      target: { name: "TextboxTarget", status: "present" },
      result: { status: "cached_not_recalculated", text_preview: "1" },
      live_addressing: "unavailable",
      read: { kind: "nodes", node_address: { part: "/word/document.xml" } },
    });
    expect(fields[0]).not.toHaveProperty("paragraph_ref");
    expect(fields[0]).not.toHaveProperty("paragraph_read");
  });

  it("filters review evidence by source, location, identity and text", async () => {
    const field = (instruction: string, result = "1") =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${instruction}</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
      (result ? `<w:r><w:t>${result}</w:t></w:r>` : "") +
      `<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const simple = (instruction: string | undefined, result: string) =>
      `<w:fldSimple${instruction === undefined ? "" : ` w:instr="${instruction}"`}>` +
      (result ? `<w:r><w:t>${result}</w:t></w:r>` : "") + `</w:fldSimple>`;
    const caption = (id: string, name: string, text: string) =>
      `<w:p w14:paraId="${id}"><w:pPr><w:pStyle w:val="Caption"/></w:pPr>` +
      `<w:bookmarkStart w:id="${name}" w:name="${name}"/><w:r><w:t>${text}</w:t></w:r>` +
      `<w:bookmarkEnd w:id="${name}"/></w:p>`;
    const textboxCaption = `<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:textbox>` +
      `<w:txbxContent><w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr>` +
      `<w:r><w:t>Table 4. Textbox caption</w:t></w:r></w:p></w:txbxContent>` +
      `</v:textbox></v:shape></w:pict></w:r></w:p>`;
    const header = `<w:hdr xmlns:w="${W}"><w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr>` +
      `<w:r><w:t>Table 2. Header caption</w:t></w:r></w:p>${simple("PAGE", "7")}` +
      `${simple(undefined, "No header instruction")}</w:hdr>`;
    const f = fixture(
      caption("1A2B3C4D", "Figure_1", "Figure 1. Result") +
      `<w:p w14:paraId="2B3C4D5E">${field("REF Figure_1 \\h")}${field("PAGEREF Figure_1", "4")}` +
      `${field('STYLEREF "Heading 1" \\s', "Intro")}</w:p>` +
      `<w:p w14:paraId="3C4D5E6F"><w:pPr><w:pStyle w:val="Caption"/></w:pPr>` +
      `<w:r><w:t>Table 3. Third</w:t></w:r>${simple("SEQ Table \\* ARABIC", "")}</w:p>` +
      `<w:p w14:paraId="4D5E6F70"><w:pPr><w:pStyle w:val="Caption"/></w:pPr>` +
      `<w:r><w:t>Preface without a caption number</w:t></w:r></w:p>` +
      textboxCaption +
      `<w:p>${simple(undefined, "No instruction")}${field("SEQ Empty", "")}</w:p>`,
      {
        styles: '<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="Caption"/></w:style>',
        parts: { "word/header1.xml": strToU8(header) },
      },
    );

    const all = await f.read({ kind: "review", limit: 50 });
    const records: Record<string, unknown>[] = [];
    let page = all;
    while (true) {
      records.push(...((page.review ?? []) as Record<string, unknown>[]));
      if (!page.nextQuery) break;
      page = await f.read(page.nextQuery as DocxFormatReadQuery);
    }
    const fields = records.filter((record) => record.kind === "field");
    const ref = fields.find((record) => record.field_kind === "REF");
    if (!ref) throw new Error("Expected a REF field review record");
    const refPath = ref.path as number[];
    const refParagraph = ref.paragraph_ref as string;
    const refId = ref.object_id as string;
    const bodyFields = fields.filter((record) => record.story === "body");
    const unknownFields = bodyFields.filter((record) => record.field_kind === "UNKNOWN");
    expect(unknownFields).toHaveLength(1);
    expect(unknownFields[0]).toMatchObject({ support: "unsupported", read_status: "live_field_atom", target: { status: "cannot_determine" } });
    expect(unknownFields.every((record) => !("instruction_preview" in record))).toBe(true);
    expect(bodyFields.find((record) => record.field_kind === "SEQ" &&
      (record.result as Record<string, unknown> | undefined)?.status === "not_present")).toBeDefined();

    const captions = records.filter((record) => record.kind === "caption");
    const bodyCaption = captions.find((record) =>
      (record.caption as Record<string, unknown> | undefined)?.number_text === "3");
    expect(bodyCaption).toMatchObject({
      numbering: { status: "not_recalculated", evidence: "seq_field" },
      caption: { number_text: "3" },
    });
    expect(bodyCaption?.numbering).not.toHaveProperty("cached_value");
    const textbox = captions.find((record) => record.story === "textbox");
    expect(textbox).toMatchObject({
      story: "textbox", read_status: "export_paragraph_fact",
      live_addressing: "unavailable", numbering: { evidence: "manual_text" },
    });
    expect(textbox).not.toHaveProperty("paragraph_ref");
    expect(textbox).not.toHaveProperty("live_read");
    expect(captions.some((record) =>
      (record.caption as Record<string, unknown> | undefined)?.text_preview === "Preface without a caption number")).toBe(false);

    const headerOnly = await f.read({ kind: "review", part: "/word/header1.xml", limit: 50 });
    expect(headerOnly.review?.every((record) => record.part === "/word/header1.xml")).toBe(true);
    expect(headerOnly.review?.some((record) => record.field_kind === "PAGE")).toBe(true);
    const headerUnknown = headerOnly.review?.find((record) => record.field_kind === "UNKNOWN");
    expect(headerUnknown).toMatchObject({
      story: "header", support: "unsupported", read_status: "export_story_field",
      target: { status: "cannot_determine" },
    });
    expect(headerUnknown).not.toHaveProperty("instruction_preview");

    const byPath = await f.read({ kind: "review", path: refPath, limit: 50 });
    expect(byPath.review?.every((record) => {
      const path = record.path as number[] | undefined;
      return path !== undefined && refPath.every((value, index) => path[index] === value);
    })).toBe(true);

    const byRole = await f.read({ kind: "review", role: "unknown", limit: 50 });
    expect(byRole.review?.length).toBeGreaterThan(0);
    expect(byRole.review?.every((record) => record.role === "unknown")).toBe(true);
    expect(byRole.review?.some((record) => record.kind === "caption")).toBe(false);

    const byParagraph = await f.read({ kind: "review", paragraphRef: refParagraph, limit: 50 });
    expect(byParagraph.review?.every((record) => record.paragraph_ref === refParagraph)).toBe(true);
    expect(byParagraph.review).toHaveLength(3);

    const byText = await f.read({ kind: "review", text: "Heading 1", limit: 50 });
    expect(byText.review).toHaveLength(1);
    expect(byText.review?.[0]).toMatchObject({ field_kind: "STYLEREF" });
    expect((await f.read({ kind: "review", text: "no matching review evidence" })).review).toEqual([]);

    const byObject = await f.read({ kind: "review", objectId: refId, limit: 50 });
    expect(byObject.review).toHaveLength(1);
    expect(byObject.review?.[0]).toMatchObject({ object_id: refId });
    const byObjectKind = await f.read({ kind: "review", objectKind: "caption", limit: 50 });
    expect(byObjectKind.review?.every((record) => record.kind === "caption")).toBe(true);

    const first = await f.read({
      kind: "review", part: "/word/document.xml", path: refPath, role: "unknown",
      objectKind: "field", paragraphRef: refParagraph, text: "Figure_1", limit: 1,
    });
    expect(first.review).toHaveLength(1);
    expect(first.nextQuery).toMatchObject({
      kind: "review", part: "/word/document.xml", path: refPath, role: "unknown",
      object_kind: "field", paragraph_ref: refParagraph, text: "Figure_1",
      expected_source_sha256: all.sourceSha256, offset: 1, limit: 1,
      expected_revision: first.revision,
    });
    const second = await f.read(first.nextQuery as DocxFormatReadQuery);
    expect(second.review).toHaveLength(1);
    expect(second.nextQuery).toBeNull();
  });

  it("continues a bounded review record without losing its source identity", async () => {
    const field = (instruction: string, result: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>${instruction}</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/><w:t>${result}</w:t><w:fldChar w:fldCharType="end"/></w:r>`;
    const target = `bookmark-${"x".repeat(7000)}`;
    const f = fixture(`<w:p>${field(`REF ${target}`, "1")}</w:p>`);
    const page = await f.read({ kind: "review", limit: 50 });
    const first = page.review?.[0] as Record<string, unknown> | undefined;
    if (!first) throw new Error("Expected a bounded review record");
    expect(first).toMatchObject({
      object_id: expect.stringMatching(/^field:/),
      recordJson: expect.any(String), recordJsonOffset: 0,
      recordJsonLength: expect.any(Number), recordJsonContinuation: {
        kind: "review", object_id: first.object_id, expected_source_sha256: page.sourceSha256,
        expected_revision: page.revision,
      },
    });
    let json = String(first.recordJson);
    let next = first.recordJsonContinuation as Record<string, unknown> | null;
    await expect(f.read(docxFormatQuery({ ...next, expected_source_sha256: "0".repeat(64) })))
      .rejects.toThrow("expected source hash does not match");
    while (next) {
      const result = await f.read(docxFormatQuery(next));
      const part = result.review?.[0] as Record<string, unknown> | undefined;
      if (!part) throw new Error("Expected the bounded review continuation");
      json += String(part.recordJson);
      next = part.recordJsonContinuation as Record<string, unknown> | null;
    }
    const record = JSON.parse(json) as { field_kind: string; target: { name: string } };
    expect(json.length).toBeGreaterThan(6000);
    expect(record).toMatchObject({ field_kind: "REF", target: { name: target } });
  });

  it("keeps live field review addresses distinct when the live paragraph locator is unavailable", async () => {
    const field = (name: string) => `<w:fldSimple w:instr="REF ${name}"><w:r><w:t>1</w:t></w:r></w:fldSimple>`;
    const fixtureDoc = fixture(`<w:p>${field("FirstBookmark")}${field("SecondBookmark")}</w:p>`);
    fixtureDoc.session.paragraphLocator = () => null;

    const page = await fixtureDoc.read({ kind: "review" });
    expect(page.review).toHaveLength(2);
    const [first, second] = page.review ?? [];
    expect(first).toMatchObject({ object_id: expect.any(String), target: { name: "FirstBookmark" } });
    expect(second).toMatchObject({ object_id: expect.any(String), target: { name: "SecondBookmark" } });
    expect(first.object_id).not.toBe(second.object_id);
    expect(first).toHaveProperty("read.node_address.source_sha256", page.sourceSha256);
    const selected = await fixtureDoc.read(docxFormatQuery({ kind: "review", object_id: second.object_id }));
    expect(selected.review).toEqual([second]);
  });

  it("reports a cross-paragraph bibliography once and recomputes number references after deleting an item", async () => {
    const mark = (type: string) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
    const code = (instruction: string) => `<w:r><w:instrText>${instruction}</w:instrText></w:r>`;
    const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;
    const link = (name: string, cached: string) => mark("begin") + code(`REF ${name} \\r \\h`) + mark("separate") + run(cached) + mark("end");
    const entry = (id: string, bookmarkId: number, name: string) => `<w:p w14:paraId="${id}"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>` +
      `<w:bookmarkStart w:id="${bookmarkId}" w:name="${name}"/>${run(name)}<w:bookmarkEnd w:id="${bookmarkId}"/></w:p>`;
    const f = fixture(
      `<w:p>${link("FirstItem", "[1]")}${link("SecondItem", "[2]")}${link("Repeated", "[3]")}</w:p>` +
      entry("10000001", 1, "FirstItem") + entry("10000002", 2, "SecondItem") +
      entry("10000003", 3, "Repeated") + entry("10000004", 4, "Repeated") +
      `<w:p>${mark("begin")}${code("ADDIN EN.")}${code("REFLIST")}${mark("separate")}${run("First bibliography entry")}</w:p>` +
      `<w:p>${run("Middle entry")}</w:p><w:p>${run("Final entry")}${mark("end")}</w:p>`,
      {
        relationships: `<Relationship Id="numbering" Type="${R}/numbering" Target="numbering.xml"/>`,
        parts: { "word/numbering.xml": strToU8(`<w:numbering xmlns:w="${W}"><w:abstractNum w:abstractNumId="1">` +
          '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="[%1]"/></w:lvl>' +
          '</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num></w:numbering>') },
      },
    );
    const review = async (text: string) => (await f.read({ kind: "review", text, objectKind: "field" })).review;
    const bibliography = await review("EN.REFLIST");
    expect(bibliography).toHaveLength(1);
    expect(bibliography?.[0]).toMatchObject({
      category: "bibliography", read_status: "export_story_field", field_span: { paragraph_count: 3 },
      result: { status: "cached_not_recalculated", text_preview: "First bibliography entry Middle entry Final entry" },
    });
    expect(bibliography?.[0]).not.toHaveProperty("model_range");
    const bibliographyRecord = bibliography?.[0];
    assert(bibliographyRecord);
    const end = (bibliographyRecord.field_span as { end: { read: unknown } }).end;
    const endingNode = await f.read(docxFormatQuery(end.read));
    expect(endingNode.nodes?.[0]).toMatchObject({ node: { localName: "fldChar", attributes: [{ localName: "fldCharType", value: "end" }] } });
    expect(await review("SecondItem")).toMatchObject([{
      target: { status: "present" }, result: { status: "number_cache_matches", text_preview: "[2]", expected_text: "[2]" },
    }]);
    expect(await review("Repeated")).toMatchObject([{ target: { status: "ambiguous" } }]);

    const firstItem = f.tree.nodeIdOf("10000001");
    assert(firstItem);
    expect(f.tree.applyTreeOps([{ op: "deleteBlock", blockId: firstItem }]).committed).toBe(true);
    expect(await review("FirstItem")).toMatchObject([{ target: { status: "missing" }, result: { text_preview: "[1]" } }]);
    expect(await review("SecondItem")).toMatchObject([{
      target: { status: "present" }, result: { status: "stale_number_cache", text_preview: "[2]", expected_text: "[1]" },
    }]);
    await expect(f.read(docxFormatQuery(end.read))).rejects.toThrow("continuation is stale");
  });

  it("reports stale plain REF text after editing an existing bookmark and reopening the saved DOCX", async () => {
    const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
    const mark = (type: string) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;
    const start = (id: number, name: string) => `<w:bookmarkStart w:id="${id}" w:name="${name}"/>`;
    const end = (id: number) => `<w:bookmarkEnd w:id="${id}"/>`;
    const savedText = "Joint strength at failure";
    const expectedText = "Joint stiffness at failure";
    const f = fixture(
      `<w:p>${mark("begin")}<w:r><w:instrText> REF jointlabel </w:instrText></w:r>${mark("separate")}${run(savedText)}${mark("end")}</w:p>` +
      `<w:p w14:paraId="12345678">${run("Figure 2. ")}${start(1, "JointLabel")}${run("Joint ")}${run("strength at failure")}${end(1)}${run(" (specimen A)")}</w:p>` +
      `<w:p><w:fldSimple w:instr="REF JointLabel \\h">${run(savedText)}</w:fldSimple>` +
      `<w:fldSimple w:instr="REF BlockRange">${run("Saved caption")}</w:fldSimple>` +
      `<w:fldSimple w:instr="REF JointLabel"><w:del w:id="5">` +
      `<w:r><w:delText>Deleted result</w:delText></w:r></w:del>${run(savedText)}</w:fldSimple></w:p>` +
      `<w:p>${start(2, "BlockRange")}${run("Current caption")}</w:p>${end(2)}`,
    );
    const review = async (resultStatus: string, expected: string) => {
      let page = await f.read({ kind: "review", objectKind: "field" });
      expect(page.total).toBe(4);
      const records = [...(page.review ?? [])];
      while (page.nextQuery) {
        page = await f.read(docxFormatQuery(page.nextQuery));
        records.push(...(page.review ?? []));
      }
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ instruction_preview: "REF jointlabel", target: expect.objectContaining({ status: "present" }),
          result: { status: resultStatus, text_preview: savedText, expected_text: expected } }),
        expect.objectContaining({ instruction_preview: "REF JointLabel \\h",
          result: { status: "cached_not_recalculated", text_preview: savedText } }),
        expect.objectContaining({ instruction_preview: "REF BlockRange", target: expect.objectContaining({ status: "present" }),
          result: { status: "cached_not_recalculated", text_preview: "Saved caption" } }),
        expect.objectContaining({ instruction_preview: "REF JointLabel",
          result: { status: "cached_not_recalculated", text_preview: `Deleted result${savedText}` } }),
      ]));
    };
    await review("text_cache_matches", savedText);

    const paragraph = f.session.listParagraphs().find(({ paraId }) => paraId === "12345678");
    assert(paragraph);
    const offset = "Figure 2. Joint ".length;
    expect(f.session.replaceParagraphRange({ paragraphRef: paragraph.handle.ref, expectedRevision: 0,
      modelRange: { start: offset, end: offset + "strength".length }, expectedText: "strength", text: "stiffness",
    })).toMatchObject({ ok: true, changed: true, revision: 1 });
    await review("stale_text_cache", expectedText);

    const saved = await openDocxFormatFacts(writeOoxmlPackage(f.tree.currentPackage()));
    expect(saved.storyFields().find(({ instruction }) => instruction === "REF jointlabel")).toMatchObject({
      cached_result: savedText, bookmark: { status: "present", expected_text: expectedText },
    });
  });

  it("recomputes live export after mutation and rejects in-flight stale revisions", async () => {
    const f = fixture(p("Before"));
    await Promise.all([f.read({ kind: "overview" }), f.read({ kind: "styles" })]);
    const paragraph = f.session.listParagraphs()[0];
    const result = f.session.formatParagraph?.(paragraph.handle, f.session.revision(), { paragraph: { keepNext: true } });
    expect(result?.ok).toBe(true);
    const changed = await f.read({ kind: "paragraphs", part: "/word/document.xml" });
    expect(changed.paragraphs?.[0]).toMatchObject({ modelText: "Before", properties: { paragraph: { keepNext: true } } });
    expect(changed.document.dirty).toBe(true);
    expect(f.openFacts).toHaveBeenCalledTimes(2);
    let complete!: (bytes: ArrayBuffer) => void;
    const stale = createDocxFormatReader({ session: f.session, captureSnapshot: () => ({
      revision: f.session.revision(), bytes: new Promise((resolve) => { complete = resolve; }),
    }),
      document: () => changed.document });
    const pending = stale({ kind: "overview" });
    f.session.formatParagraph?.(paragraph.handle, f.session.revision(), { paragraph: { keepNext: false } });
    complete(new ArrayBuffer(0));
    await expect(pending).rejects.toThrow("session changed");
  });

  it("rejects a continuation that was created for an older revision", async () => {
    const f = fixture(p("Same") + p("Same"));
    const first = await f.read({ kind: "paragraphs", text: "Same", limit: 1 });
    expect(first.nextQuery).toMatchObject({ kind: "paragraphs", text: "Same", offset: 1, limit: 1,
      expected_revision: first.revision });
    const replayed = await f.read({
      kind: "paragraphs",
      text: String(first.nextQuery?.text),
      offset: Number(first.nextQuery?.offset),
      limit: Number(first.nextQuery?.limit),
      expectedRevision: Number(first.nextQuery?.expected_revision),
    });
    expect(replayed.paragraphs?.[0]).toMatchObject({ modelText: "Same" });
    const paragraph = f.session.listParagraphs()[0];
    expect(f.session.formatParagraph?.(paragraph.handle, first.revision, { paragraph: { keepNext: true } })?.ok).toBe(true);
    const exportsBeforeRejection = f.captureSnapshot.mock.calls.length;
    const continuation = {
      kind: "paragraphs",
      text: "Same",
      offset: first.nextOffset ?? 0,
      limit: 1,
      expectedRevision: Number(first.nextQuery?.expected_revision),
    } satisfies DocxFormatReadQuery;
    await expect(f.read(continuation)).rejects.toThrow("Start a fresh format query without the old nextQuery");
    expect(f.captureSnapshot).toHaveBeenCalledTimes(exportsBeforeRejection);
    const current = await f.read({ kind: "paragraphs", limit: 1, expectedRevision: 1 });
    expect(current.revision).toBe(1);
    expect(current.paragraphs?.[0]).toMatchObject({ modelText: "Same", properties: { paragraph: { keepNext: true } } });
    expect(f.captureSnapshot).toHaveBeenCalledTimes(exportsBeforeRejection + 1);
  });

  it("bounds text with exact UTF16 continuation and bounds raw node trees", async () => {
    const f = fixture(p("A😀BC😀D"));
    const first = await f.read({ kind: "paragraphs", text: "A😀", textLimit: 2 });
    expect(first.paragraphs?.[0]).toMatchObject({ modelText: "A", modelTextOffset: 0, modelTextLength: 8,
      textContinuation: { text_offset: 1 }, offsets: { origin: "complete_paragraph" } });
    expect(first.paragraphs?.[0].textContinuation).toMatchObject({ expected_revision: first.revision });
    const parts: string[] = [];
    let next: Record<string, unknown> | null = { kind: "paragraphs", objectId: first.paragraphs?.[0].object_id, textLimit: 2 };
    while (next) {
      const result = await f.read({ ...next, objectId: next.object_id as string | undefined, textOffset: next.text_offset as number | undefined, textLimit: (next.text_limit ?? next.textLimit) as number | undefined });
      parts.push(String(result.paragraphs?.[0].modelText));
      next = result.paragraphs?.[0].textContinuation as Record<string, unknown> | null;
    }
    expect(parts.join("")).toBe("A😀BC😀D");
    const address = { version: "xml-element-path-1" as const, source_sha256: first.sourceSha256, part: "/word/document.xml", path: [0] };
    const nodes = await f.read({ kind: "nodes", nodeAddress: address });
    expect(nodes.nodes?.[0]).toMatchObject({ childrenOmitted: true, childCount: 1 });
    expect(nodes.nodes?.[0].node).not.toHaveProperty("children");
    await expect(f.read({ kind: "nodes", part: address.part, path: address.path })).rejects.toThrow("legacy path");
    await expect(f.read({ kind: "nodes", nodeAddress: { ...address, source_sha256: "0".repeat(64) } })).rejects.toThrow("different DOCX bytes");
    await expect(f.read({ kind: "nodes", nodeAddress: { ...address, path: [0, 99] } })).rejects.toThrow("did not match");
    await expect(f.read({ limit: 51 })).rejects.toThrow("1 to 50");
  });

  it.each([
    [{ expectedRevision: -1 }, "expectedRevision must be a nonnegative integer"],
    [{ expectedRevision: 0.5 }, "expectedRevision must be a nonnegative integer"],
    [{ offset: -1 }, "read offset must be a nonnegative integer"],
    [{ offset: 0.5 }, "read offset must be a nonnegative integer"],
    [{ limit: 0 }, "read limit must be an integer from 1 to 50"],
    [{ limit: 51 }, "read limit must be an integer from 1 to 50"],
    [{ limit: 1.5 }, "read limit must be an integer from 1 to 50"],
    [{ textOffset: -1 }, "textOffset must be a nonnegative UTF-16 offset"],
    [{ textOffset: 0.5 }, "textOffset must be a nonnegative UTF-16 offset"],
    [{ textLimit: 0 }, "textLimit must be an integer from 1 to 16000"],
    [{ textLimit: 16_001 }, "textLimit must be an integer from 1 to 16000"],
    [{ textLimit: 1.5 }, "textLimit must be an integer from 1 to 16000"],
  ])("rejects an invalid live read window before exporting (%j)", async (query, message) => {
    const f = fixture(p("Text"));
    await expect(f.read(query as DocxFormatReadQuery)).rejects.toThrow(message);
    expect(f.captureSnapshot).not.toHaveBeenCalled();
    expect(f.openFacts).not.toHaveBeenCalled();
  });

  it("reports a failed snapshot and retries after a later successful snapshot", async () => {
    const f = fixture(p("Text"));
    f.captureSnapshot.mockImplementationOnce(() => { throw new Error("Document unavailable"); });
    await expect(f.read({ kind: "overview" })).rejects.toThrow("Document unavailable");
    expect((await f.read({ kind: "overview" })).overview).toMatchObject({ counts: expect.any(Object) });
    expect(f.captureSnapshot).toHaveBeenCalledTimes(2);
    expect(f.openFacts).toHaveBeenCalledOnce();
  });

  it("retries package analysis after a failed facts read instead of caching the rejection", async () => {
    const f = fixture(p("Text"));
    f.openFacts.mockRejectedValueOnce(new Error("temporary package failure"));
    await expect(f.read({ kind: "overview" })).rejects.toThrow("temporary package failure");
    expect((await f.read({ kind: "overview" })).overview).toMatchObject({ counts: expect.any(Object) });
    expect(f.captureSnapshot).toHaveBeenCalledTimes(2);
    expect(f.openFacts).toHaveBeenCalledTimes(2);
  });

  it("applies object selectors together and keeps every selector in a raw-node continuation", async () => {
    const f = fixture(
      p("Same", '<w:pStyle w:val="Base"/>') +
      p("Same", '<w:pStyle w:val="Base"/>') +
      p("Different"),
    );
    const filtered = await f.read({
      styleId: "Base",
      role: "unknown",
      objectKind: "paragraph",
      text: "Same",
      limit: 10,
    });
    expect(filtered.objects?.map((object) => object.text)).toEqual(["Same", "Same"]);
    const first = await f.read({
      kind: "nodes",
      part: "/word/document.xml",
      localName: "pStyle",
      namespaceUri: W,
      attribute: { localName: "val" },
      objectKind: "paragraph",
      styleId: "Base",
      objectId: "unused-for-node-query",
      role: "body",
      text: "Same",
      paragraphRef: "unused-for-node-query",
      textOffset: 2,
      textLimit: 30,
      limit: 1,
    } as DocxFormatReadQuery);
    expect(first.nextQuery).toMatchObject({
      kind: "nodes",
      part: "/word/document.xml",
      namespace_uri: W,
      local_name: "pStyle",
      attribute: { local_name: "val" },
      object_kind: "paragraph",
      style_id: "Base",
      object_id: "unused-for-node-query",
      role: "body",
      text: "Same",
      paragraph_ref: "unused-for-node-query",
      text_offset: 2,
      text_limit: 30,
      offset: 1,
      limit: 1,
    });
  });

  it("does not select styles when a continuation is scoped to a live paragraph", async () => {
    const f = fixture(p("Text", '<w:pStyle w:val="Base"/>'));
    const result = await f.read({
      kind: "styles",
      paragraphRef: f.session.listParagraphs()[0]!.handle.ref,
      styleId: "Base",
    });
    expect(result.styles).toEqual([]);
    expect(result.nextQuery).toBeNull();
  });

  it("keeps paragraph text windows on whole UTF-16 surrogate pairs", async () => {
    const f = fixture(p("A😀Z"));
    const fromLowSurrogate = await f.read({
      kind: "paragraphs",
      textOffset: 2,
      textLimit: 1,
    });
    expect(fromLowSurrogate.paragraphs?.[0]).toMatchObject({
      text: "😀",
      textOffset: 1,
      textTruncated: true,
    });

    const acrossHighSurrogate = await f.read({
      kind: "paragraphs",
      textOffset: 0,
      textLimit: 2,
    });
    expect(acrossHighSurrogate.paragraphs?.[0]).toMatchObject({
      text: "A",
      textOffset: 0,
      textTruncated: true,
    });
  });
});
