import { beforeEach, describe, expect, it } from "vitest";
import type { ImportCompatFinding } from "@oleafly/latex";
import {
  dismissEngineHint,
  engineHintDismissed,
  useEnginePickerStore,
} from "./engine-picker";

const finding = (id: string): ImportCompatFinding =>
  ({ id }) as ImportCompatFinding;

beforeEach(() => {
  localStorage.clear();
  useEnginePickerStore.setState({ request: null });
});

describe("useEnginePickerStore", () => {
  it("opens with the project, source and findings", () => {
    useEnginePickerStore
      .getState()
      .openPicker("p1", "compile-failure", [finding("minted")]);
    expect(useEnginePickerStore.getState().request).toEqual({
      projectId: "p1", source: "compile-failure", findings: [finding("minted")],
    });
  });

  it("does not close a replacement request when the previous one settles", () => {
    const { openPicker, close } = useEnginePickerStore.getState();
    openPicker("p1", "manual", [finding("minted")]);
    const previous = useEnginePickerStore.getState().request!;
    openPicker("p2", "compile-failure", [finding("eps-image")]);
    close(previous);
    expect(useEnginePickerStore.getState().request?.projectId).toBe("p2");
    close();
    expect(useEnginePickerStore.getState().request).toBeNull();
  });
});

describe("engine hint dismissal memory", () => {
  it("is not dismissed before anything was recorded", () => {
    expect(engineHintDismissed("p1", [finding("minted")])).toBe(false);
  });

  it("remembers dismissed findings per project", () => {
    dismissEngineHint("p1", [finding("minted")]);
    expect(engineHintDismissed("p1", [finding("minted")])).toBe(true);
    expect(engineHintDismissed("p2", [finding("minted")])).toBe(false);
  });

  it("resurfaces the hint when a new gap appears", () => {
    dismissEngineHint("p1", [finding("minted")]);
    expect(
      engineHintDismissed("p1", [finding("minted"), finding("pythontex")]),
    ).toBe(false);
    dismissEngineHint("p1", [finding("pythontex")]);
    expect(
      engineHintDismissed("p1", [finding("minted"), finding("pythontex")]),
    ).toBe(true);
  });

  it("merges repeat dismissals instead of overwriting", () => {
    dismissEngineHint("p1", [finding("minted")]);
    dismissEngineHint("p1", [finding("biblatex-biber")]);
    expect(engineHintDismissed("p1", [finding("minted")])).toBe(true);
    expect(engineHintDismissed("p1", [finding("biblatex-biber")])).toBe(true);
  });
});
