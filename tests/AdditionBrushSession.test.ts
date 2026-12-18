import "./helpers/registerTsLoader.mjs";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as THREE from "three";

import type { BrushCandidates, SubtractBrushSessionOptions } from "../src/viewer/SubtractBrushSession.ts";
const { SubtractBrushSession } = await import("../src/viewer/SubtractBrushSession.ts");

class ElementStub extends EventTarget {
  readonly children: ElementStub[] = [];
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly classList = { add() {}, remove() {} };
  className = "";
  textContent = "";
  disabled = false;
  value = "";

  append(...nodes: ElementStub[]) { this.children.push(...nodes); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 400 }; }
  remove() {}
  click() {
    if (!this.disabled) this.dispatchEvent(new Event("click"));
  }

  find(predicate: (node: ElementStub) => boolean): ElementStub | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
  }
}

function setup(t: TestContext, overrides: Partial<SubtractBrushSessionOptions> = {}) {
  const globals = globalThis as Record<string, unknown>;
  const previous = { window: globals.window, document: globals.document };
  const body = new ElementStub();
  const canvas = new ElementStub();
  canvas.style.cursor = "crosshair";
  const frames: Array<() => void> = [];
  const timers: Array<() => void> = [];
  const browser = Object.assign(new EventTarget(), {
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    setTimeout: (callback: () => void) => timers.push(callback),
  });
  Object.assign(globals, {
    window: browser,
    document: { body, head: new ElementStub(), createElement: () => new ElementStub(), elementFromPoint: () => canvas },
  });
  const identity = new THREE.Matrix4();
  const session = new SubtractBrushSession({
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(90, 1, 0.1, 100),
    domElement: canvas as unknown as HTMLElement,
    label: "Test annotation",
    mode: "add",
    committedIds: Uint32Array.of(1, 4),
    ids: new Uint32Array(0),
    localCenters: new Float32Array(0),
    labelDelta: identity,
    splatWorld: identity,
    getCurrentLabelDelta: () => identity,
    getCurrentSplatWorld: () => identity,
    isCurrent: () => true,
    onApply: () => assert.fail("Unexpected subtraction"),
    onCancel: () => session.dispose(),
    setControlsLocked: () => {},
    ...overrides,
  });
  t.after(() => {
    session.dispose();
    Object.assign(globals, previous);
  });
  const points = session.group.children[0] as THREE.Points;
  const find = (predicate: (node: ElementStub) => boolean) => {
    const node = body.find(predicate);
    assert.ok(node, "Expected brush UI element");
    return node;
  };
  return {
    session,
    points,
    canvas,
    cursor: find(node => node.className === "subtract-brush__cursor"),
    status: () => find(node => node.attributes.get("role") === "status").textContent,
    stats: () => find(node => node.className === "subtract-brush__stats").textContent,
    button: (label: string) => find(node => node.textContent === label),
    margin(value: number) {
      const input = find(node => node.attributes.get("aria-label") === "OBB expansion margin in world units");
      input.value = String(value);
      input.dispatchEvent(new Event("input"));
    },
    radius(value: number) {
      const input = find(node => node.attributes.get("aria-label") === "Brush radius in CSS pixels");
      input.value = String(value);
      input.dispatchEvent(new Event("input"));
    },
    hover(x: number, type = "pointerenter") {
      const event = Object.assign(new Event(type), { pointerType: "mouse", clientX: x, clientY: 200 });
      if (type === "pointerenter") canvas.dispatchEvent(event);
      else {
        Object.defineProperty(event, "target", { value: canvas });
        browser.dispatchEvent(event);
      }
    },
    stroke(x: number) {
      const pointer = { pointerId: 1, button: 0, clientX: x, clientY: 200 };
      canvas.dispatchEvent(Object.assign(new Event("pointerdown"), pointer));
      browser.dispatchEvent(Object.assign(new Event("pointerup"), pointer));
    },
    async afterFrame() {
      for (const callback of frames.splice(0)) callback();
      for (const callback of timers.splice(0)) callback();
      await new Promise<void>(resolve => setImmediate(resolve));
    },
  };
}

function candidates(...entries: [id: number, x: number][]): BrushCandidates {
  return {
    ids: Uint32Array.from(entries.map(([id]) => id)),
    worldCenters: Float32Array.from(entries.flatMap(([, x]) => [x, 0, -2])),
    scannedCount: 600,
    scanDurationMs: 12.3,
  };
}

test("opening Add schedules one scan and the initial results are immediately brushable", async t => {
  const margins: number[] = [];
  const applied: number[][] = [];
  const brush = setup(t, {
    onRefreshCandidates: async margin => {
      margins.push(margin);
      return candidates([750, 0]);
    },
    onApplyAdd: ({ addedIndices, expectedIndices }, validate) => {
      assert.equal(validate(), true);
      assert.deepEqual([...expectedIndices], [1, 4]);
      applied.push([...addedIndices]);
    },
  });
  assert.match(brush.status(), /Scanning candidates/);
  assert.doesNotMatch(brush.stats(), /0 candidates/);
  assert.deepEqual(margins, []);
  assert.equal(brush.button("Refresh Candidates").disabled, true);
  brush.hover(200);
  assert.equal(brush.cursor.style.display, "none");
  assert.equal(brush.canvas.style.cursor, "crosshair");
  brush.stroke(200);
  assert.equal(brush.button("Apply").disabled, true);

  await brush.afterFrame();
  assert.deepEqual(margins, [0]);
  assert.match(brush.status(), /Candidates ready · scanned 600 in 12.3 ms/);
  assert.match(brush.stats(), /^1 candidate ·/);
  assert.equal(brush.cursor.style.display, "block");
  assert.equal(brush.cursor.style.width, "64px");
  assert.equal(brush.canvas.style.cursor, "none");
  brush.hover(215, "pointermove");
  assert.equal(brush.cursor.style.left, "215px");
  assert.equal(brush.cursor.style.top, "200px");
  assert.equal(brush.points.geometry.drawRange.count, 0);
  brush.radius(40);
  assert.equal(brush.cursor.style.width, "80px");
  brush.stroke(200);
  assert.equal(brush.cursor.style.display, "block");
  brush.canvas.dispatchEvent(new Event("pointerleave"));
  assert.equal(brush.cursor.style.display, "none");
  assert.equal(brush.canvas.style.cursor, "crosshair");
  const { geometry } = brush.points;
  assert.equal(geometry.drawRange.count, 1);
  assert.equal(geometry.getAttribute("position").count, 1);
  assert.deepEqual([...geometry.getAttribute("position").array], [0, 0, -2]);
  brush.button("Apply").click();
  assert.deepEqual(applied, [[750]]);
});

test("refresh grows and shrinks preview capacity and preserves the previous draft on failure", async t => {
  let scan = 0;
  const brush = setup(t, {
    onRefreshCandidates: async margin => {
      switch (++scan) {
        case 1: return candidates([20, 0]);
        case 2:
          assert.equal(margin, 0.25);
          return candidates([20, 0], [510, 1]);
        case 3: throw new Error("Test refresh failure");
        case 4: return candidates([815, 1]);
        default: return candidates();
      }
    },
  });
  await brush.afterFrame();
  const first = brush.points.geometry;
  let disposed = false;
  first.addEventListener("dispose", () => { disposed = true; });
  brush.margin(0.25);
  brush.button("Refresh Candidates").click();
  await brush.afterFrame();
  const grown = brush.points.geometry;
  assert.equal(disposed, true);
  assert.equal(grown.getAttribute("position").count, 2);
  brush.stroke(200);
  brush.stroke(300);
  assert.equal(grown.drawRange.count, 2);
  assert.deepEqual([...grown.getAttribute("position").array], [0, 0, -2, 1, 0, -2]);

  brush.button("Refresh Candidates").click();
  assert.equal(brush.button("Apply").disabled, true);
  assert.equal(brush.button("Undo last stroke").disabled, true);
  await brush.afterFrame();
  assert.match(brush.status(), /Candidate scan failed.*Previous candidates and draft retained/);
  assert.equal(brush.points.geometry, grown);
  assert.equal(grown.drawRange.count, 2);
  assert.equal(brush.button("Apply").disabled, false);

  brush.button("Refresh Candidates").click();
  await brush.afterFrame();
  const shrunk = brush.points.geometry;
  assert.equal(shrunk.getAttribute("position").count, 1);
  assert.equal(shrunk.drawRange.count, 0);
  assert.equal(brush.button("Undo last stroke").disabled, true);
  brush.stroke(200);
  assert.equal(shrunk.drawRange.count, 0);
  brush.stroke(300);
  assert.equal(shrunk.drawRange.count, 1);
  assert.deepEqual([...shrunk.getAttribute("position").array], [1, 0, -2]);

  brush.button("Refresh Candidates").click();
  await brush.afterFrame();
  assert.match(brush.status(), /No eligible candidates/);
  assert.equal(brush.points.geometry.getAttribute("position").count, 0);
  assert.equal(brush.points.geometry.drawRange.count, 0);
  assert.equal(brush.button("Apply").disabled, true);
});

test("a failed initial scan can be retried and Cancel suppresses a queued refresh", async t => {
  let scans = 0;
  const brush = setup(t, {
    onRefreshCandidates: async () => {
      if (++scans === 1) throw new Error("Initial scan failure");
      return candidates([20, 0]);
    },
  });
  await brush.afterFrame();
  assert.match(brush.status(), /Candidate scan failed.*Initial scan failure/);
  assert.doesNotMatch(brush.stats(), /0 candidates/);
  brush.button("Refresh Candidates").click();
  await brush.afterFrame();
  assert.match(brush.status(), /Candidates ready/);
  brush.button("Refresh Candidates").click();
  brush.button("Cancel").click();
  await brush.afterFrame();
  assert.equal(brush.session.isDisposed, true);
  assert.equal(scans, 2);
});

test("Subtract starts with its existing preview capacity and never schedules a candidate scan", async t => {
  const applied: number[][] = [];
  const brush = setup(t, {
    mode: "subtract",
    ids: Uint32Array.of(1, 4),
    localCenters: Float32Array.of(0, 0, -2, 1, 0, -2),
    onRefreshCandidates: () => assert.fail("Unexpected candidate scan"),
    onApply: ({ selectedIndices }) => applied.push([...selectedIndices]),
  });
  await brush.afterFrame();
  const { geometry } = brush.points;
  assert.equal(geometry.getAttribute("position").count, 2);
  brush.hover(190);
  assert.equal(brush.cursor.style.display, "block");
  brush.stroke(200);
  assert.equal(geometry.drawRange.count, 1);
  assert.deepEqual([...geometry.getAttribute("position").array.slice(0, 3)], [0, 0, -2]);
  brush.button("Apply").click();
  assert.deepEqual(applied, [[4]]);
});
