import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import { compareDocxVersions } from "./docx-versions";

it("reports changed package parts without mistaking compression or ordering for part changes", () => {
  const document = strToU8("Original main document");
  const header = strToU8("Original header");
  const image = Uint8Array.of(0, 1, 2);
  const current = zipSync({ "word/document.xml": document, "word/header1.xml": header, "word/media/image.png": image });
  const repacked = zipSync({ "word/media/image.png": image, "word/header1.xml": header, "word/document.xml": document }, { level: 0 });
  const changed = zipSync({ "word/document.xml": strToU8("Edited main document"), "word/header1.xml": header,
    "word/styles.xml": strToU8("New style"), "docProps/core.xml": strToU8("New metadata") });

  expect(compareDocxVersions(current, repacked)).toEqual([]);
  expect(compareDocxVersions(current, changed)).toEqual(["document", "assets", "styles", "other"]);
  expect(compareDocxVersions(current, Uint8Array.of(1, 2, 3))).toBeNull();
});
