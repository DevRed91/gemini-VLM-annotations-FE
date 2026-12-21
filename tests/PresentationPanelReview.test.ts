import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { PresentationPanel, type PresentationModel } from "../src/demo/PresentationPanel.ts";
import type { PresentationCapture } from "../src/demo/presentationCaptures.ts";
import type { MultiViewObjectDetection } from "../src/demo/multiViewDetection.ts";

class FakeEl {
  children: FakeEl[] = [];
  style: Record<string, string> = {};
  className = "";
  textContent = "";
  src = "";
  alt = "";
  disabled = false;
  checked = false;
  hidden = false;
  width = 0;
  height = 0;
  pixels: Uint8ClampedArray | null = null;
  type = "";
  isConnected = false;
  listeners = new Map<string, Array<() => void>>();
  readonly tag: string;
  constructor(tag: string) { this.tag = tag; }
  append(...nodes: FakeEl[]) { for (const n of nodes) n.isConnected = true; this.children.push(...nodes); }
  replaceChildren(...nodes: FakeEl[]) { this.children = [...nodes]; }
  setAttribute() {}
  removeAttribute() {}
  addEventListener(type: string, fn: () => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  dispatch(type: string) { for (const fn of this.listeners.get(type) ?? []) fn(); }
  click() { this.dispatch("click"); }
  getContext() {
    return {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: ({ data }: { data: Uint8ClampedArray }) => { this.pixels = data; },
    };
  }
  remove() {}
}

function objects(node: FakeEl): FakeEl[] {
  return [...(node.className.startsWith("pres__object") && node.tag === "button" ? [node] : []), ...node.children.flatMap(objects)];
}
function descendants(node: FakeEl): FakeEl[] { return [node, ...node.children.flatMap(descendants)]; }

const detections: MultiViewObjectDetection[] = [
  { id: "a", label: "A", description: "first", observations: [] },
  { id: "b", label: "B", description: "second", observations: [] },
];

function model(overrides: Partial<PresentationModel> = {}): PresentationModel {
  return {
    sceneLabel: "scene", captures: [null, null, null], detections,
    detectionResultAvailable: true, detectionLoading: false, detectionError: "",
    reviewOpen: true, selectedObjectId: null, selectionConfirmed: false, selectionPlacing: false, ...overrides,
  };
}

describe("PresentationPanel review list", () => {
  const g = globalThis as Record<string, unknown>;
  let previous: unknown;
  beforeEach(() => {
    previous = g.document;
    g.document = { createElement: (tag: string) => new FakeEl(tag), head: new FakeEl("head"), body: new FakeEl("body") };
  });
  afterEach(() => { g.document = previous; });

  test("periodic re-renders keep the same buttons so a click is not swallowed", () => {
    const selected: string[] = [];
    const panel = new PresentationPanel({
      capture() {}, sendToGemini() {}, closeReview() {}, openReview() {}, continueWithSelectedObject() {},
      selectObject: (id) => selected.push(id),
    });
    const root = panel.root as unknown as FakeEl;
    panel.render(model());
    const before = objects(root);
    assert.equal(before.length, 2);
    // The controller re-renders on a ~100 ms tick, i.e. between mousedown and mouseup.
    panel.render(model());
    panel.render(model());
    const after = objects(root);
    assert.deepEqual(after.map((node, i) => node === before[i]), [true, true], "buttons must survive an unchanged re-render");
    after[1].click();
    assert.deepEqual(selected, ["b"]);
  });

  test("selection, confirmation and reopening still rebuild the list", () => {
    const panel = new PresentationPanel({
      capture() {}, sendToGemini() {}, closeReview() {}, openReview() {}, continueWithSelectedObject() {}, selectObject() {},
    });
    const root = panel.root as unknown as FakeEl;
    panel.render(model());
    const first = objects(root)[0];
    panel.render(model({ selectedObjectId: "a" }));
    const selected = objects(root)[0];
    assert.notEqual(selected, first);
    assert.match(selected.className, /is-selected/);
    panel.render(model({ selectedObjectId: "a", reviewOpen: false }));
    panel.render(model({ selectedObjectId: "a" }));
    assert.notEqual(objects(root)[0], selected, "reopening rebuilds");
  });

  test("review draws aligned masks and toggles the overlays while keeping the boxes visible", () => {
    const panel = new PresentationPanel({
      capture() {}, sendToGemini() {}, closeReview() {}, openReview() {}, continueWithSelectedObject() {}, selectObject() {},
    });
    const slots = ["front", "side", "top"] as const;
    const captures = slots.map((slot): PresentationCapture => ({
      id: slot, slot, capturedAtMs: 0, capturedAtIso: new Date(0).toISOString(),
      snapshot: { image: { width: 4, height: 4, dataUrl: "data:image/jpeg;base64,AA==" } } as PresentationCapture["snapshot"],
    }));
    const objectsWithMasks = [{
      ...detections[0], label: "Dining table",
      observations: slots.map((view) => ({
        view, visible: true, box: { xMin: 0, yMin: 0, xMax: 1, yMax: 1 },
        mask: { width: 4, height: 4, counts: [5, 2, 2, 2, 5] },
      })),
    }];
    const root = panel.root as unknown as FakeEl;
    panel.render(model({ captures, detections: objectsWithMasks, selectedObjectId: "a" }));
    const overlays = descendants(root).filter((node) => node.className === "pres__mask");
    assert.equal(overlays.length, 3);
    for (const overlay of overlays) {
      assert.deepEqual([overlay.width, overlay.height, overlay.hidden], [4, 4, false]);
      assert.deepEqual([...overlay.pixels!.slice(20, 24)], [46, 232, 106, 120]);
      assert.equal(overlay.pixels![3], 0, "background stays transparent");
    }
    const toggle = descendants(root).find((node) => node.type === "checkbox");
    assert.ok(toggle?.checked);
    toggle.checked = false;
    toggle.dispatch("change");
    assert.ok(overlays.every((overlay) => overlay.hidden));
    assert.equal(descendants(root).filter((node) => node.className === "pres__box").length, 3);
    toggle.checked = true;
    toggle.dispatch("change");
    assert.ok(overlays.every((overlay) => !overlay.hidden));
  });

  test("a detection that matches a hand-edited box needs an explicit replace action", () => {
    const confirmed: (string | undefined)[] = [];
    const panel = new PresentationPanel({
      capture() {}, sendToGemini() {}, closeReview() {}, openReview() {}, selectObject() {},
      continueWithSelectedObject(id) { confirmed.push(id); },
    });
    const root = panel.root as unknown as FakeEl;
    const button = () => descendants(root).find((node) => node.className === "pres__continue")!;

    panel.render(model({ selectedObjectId: "a" }));
    assert.equal(button().textContent, "Continue with Selected Object");

    panel.render(model({ selectedObjectId: "a", manualAnnotationId: "annotation-7" }));
    assert.equal(button().textContent, "Replace manual box with detection", "the label names the destructive action");
    assert.ok(descendants(root).some((node) => /corrected by hand/.test(node.textContent)), "explains why nothing was replaced automatically");
    assert.equal(confirmed.length, 0, "rendering alone never confirms a replacement");
    button().click();
    assert.deepEqual(confirmed, ["annotation-7"]);
    panel.render(model({ selectedObjectId: "a", manualAnnotationId: "annotation-8" }));
    button().click();
    assert.deepEqual(confirmed, ["annotation-7", "annotation-8"]);

    panel.render(model({ selectedObjectId: "a", manualAnnotationId: "annotation-7", selectionConfirmed: true }));
    assert.equal(button().textContent, "Selection confirmed");
  });

  test("placement shows a disabled loading CTA and disables object switching", () => {
    const panel = new PresentationPanel({
      capture() {}, sendToGemini() {}, closeReview() {}, openReview() {}, continueWithSelectedObject() {}, selectObject() {},
    });
    const root = panel.root as unknown as FakeEl;
    panel.render(model({ selectedObjectId: "a", selectionConfirmed: true, selectionPlacing: true }));
    const continueButton = descendants(root).find((node) => node.className === "pres__continue");
    assert.ok(continueButton);
    assert.equal(continueButton.textContent, "Placing annotation…");
    assert.equal(continueButton.disabled, true);
    assert.ok(objects(root).every((button) => button.disabled));
  });
});
