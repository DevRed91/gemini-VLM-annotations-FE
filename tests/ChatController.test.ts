import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ChatController, type ChatViewState } from "../src/chat/ChatController.ts";
import { searchObjects } from "../src/spatial/ObjectMatcher.ts";
import type { SearchableObject } from "../src/spatial/types.ts";
import type { SpatialEdge } from "../src/utils/supportGraph.ts";

const inventory: SearchableObject[] = [
  { objectId: "annotation-1", semanticLabel: "Sofa", attributes: { obb: "cluster", color: "red" } },
  { objectId: "annotation-2", semanticLabel: "Round Marble Table", attributes: { obb: "cluster", material: "marble" } },
  { objectId: "annotation-3", semanticLabel: "Sofa", attributes: { obb: "point" } },
];

function setup() {
  let currentInventory: readonly SearchableObject[] | null = inventory;
  let state: ChatViewState | undefined;
  const controller = new ChatController(() => currentInventory, (next) => { state = next; });
  return {
    controller,
    get state() { return state!; },
    set inventory(value: readonly SearchableObject[] | null) { currentInventory = value; },
  };
}

describe("ChatController", () => {
  test("renders matched hits with labels and annotation IDs", async () => {
    const h = setup();
    h.controller.setSceneStatus("ready");
    await h.controller.submitQuery("find table");
    const reply = h.state.messages.at(-1)!;
    assert.equal(reply.text, "Found 1 matching annotation.");
    assert.deepEqual(reply.results, [{ annotationId: "annotation-2", label: "Round Marble Table", status: "matched" }]);
  });

  test("renders every ambiguous candidate and a no-match reply", async () => {
    const h = setup();
    h.controller.setSceneStatus("ready");
    await h.controller.submitQuery("the sofa");
    const ambiguous = h.state.messages.at(-1)!;
    assert.match(ambiguous.text, /multiple|2 matching/i);
    assert.deepEqual(ambiguous.results?.map(({ annotationId, status }) => [annotationId, status]), [
      ["annotation-1", "ambiguous"], ["annotation-3", "ambiguous"],
    ]);
    await h.controller.submitQuery("bed");
    assert.equal(h.state.messages.at(-1)?.text, "No matching annotated objects found.");
  });

  test("validates empty and unsupported queries without searching", async () => {
    const h = setup();
    h.controller.setSceneStatus("ready");
    await h.controller.submitQuery("   ");
    assert.match(h.state.messages.at(-1)!.text, /enter an object/i);
    await h.controller.submitQuery("annotated objects");
    assert.match(h.state.messages.at(-1)!.text, /couldn't identify/i);
  });

  test("updates old result rows when annotations are deleted", async () => {
    const h = setup();
    h.controller.setSceneStatus("ready");
    await h.controller.submitQuery("sofas");
    h.inventory = [inventory[0]!, inventory[1]!];
    h.controller.inventoryChanged();
    const reply = h.state.messages.at(-1)!;
    assert.match(reply.text, /updated after an annotation change/i);
    assert.deepEqual(reply.results?.map((item) => item.annotationId), ["annotation-1"]);
  });

  test("refreshes relational results and selection when spatial relations change", async () => {
    const table = { objectId: "table", semanticLabel: "Table", attributes: { obb: "cluster" } };
    const chair = { objectId: "chair", semanticLabel: "Chair", attributes: { obb: "cluster" } };
    let relations: SpatialEdge[] = [{
      sourceId: "chair", targetId: "table", relation: "tucked_under",
      source: "geometry", confidence: 1, lockedForTransform: false,
    }];
    let selected: readonly string[] = [];
    const controller = new ChatController(() => [table, chair], () => undefined,
      (objects, query) => searchObjects(objects, query, { relations }), undefined, {
        setChatSelection: (ids) => { selected = ids; },
        clearChatSelection: () => { selected = []; },
      });
    controller.setSceneStatus("ready");
    await controller.submitQuery("the chair under the table");
    const reply = controller.getState().messages.at(-1)!;
    assert.equal(reply.results?.[0]?.annotationId, "chair");
    controller.selectAnnotation("chair", reply.id);
    assert.deepEqual(selected, ["chair"]);

    const original = relations;
    relations = [];
    controller.inventoryChanged();
    assert.match(controller.getState().messages.at(-1)!.text, /^No matching annotated objects/);
    assert.equal(controller.getState().messages.at(-1)?.results, undefined);
    assert.deepEqual(selected, []);
    controller.selectAnnotation("chair", reply.id);
    assert.deepEqual(selected, [], "an old result row can no longer select the chair");

    relations = original;
    controller.inventoryChanged();
    assert.equal(controller.getState().messages.at(-1)?.results?.[0]?.annotationId, "chair");
  });

  test("scene reload invalidates in-flight results and clears prior conversation", async () => {
    let resume!: () => void;
    let state: ChatViewState | undefined;
    const controller = new ChatController(() => inventory, (next) => { state = next; }, undefined, () => new Promise<void>((resolve) => { resume = resolve; }));
    controller.setSceneStatus("ready");
    const pending = controller.submitQuery("sofa");
    controller.setSceneStatus("loading");
    resume();
    await pending;
    assert.equal(state!.sceneStatus, "loading");
    assert.equal(state!.messages.some((message) => message.results?.length), false);
  });

  test("reports an unavailable scene", async () => {
    const h = setup();
    h.controller.setSceneStatus("unavailable");
    await h.controller.submitQuery("chair");
    assert.match(h.state.messages.at(-1)!.text, /unavailable/i);
  });

  test("individual selection calls the viewer API with the correct valid ID", () => {
    const calls: { type: "set" | "clear"; ids?: string[] }[] = [];
    const controller = new ChatController(() => inventory, () => undefined, undefined, undefined, {
      setChatSelection: (ids) => calls.push({ type: "set", ids: [...ids] }),
      clearChatSelection: () => calls.push({ type: "clear" }),
    });
    controller.setSceneStatus("ready");
    controller.selectAnnotation("annotation-3");
    assert.deepEqual(calls, [{ type: "clear" }, { type: "set", ids: ["annotation-3"] }]);
  });

  test("bulk selection passes every valid result ID and ignores stale IDs", () => {
    let currentInventory: readonly SearchableObject[] = inventory;
    const calls: string[][] = [];
    const controller = new ChatController(() => currentInventory, () => undefined, undefined, undefined, {
      setChatSelection: (ids) => calls.push([...ids]),
      clearChatSelection: () => calls.push([]),
    });
    controller.setSceneStatus("ready");
    controller.selectAnnotations(["annotation-3", "annotation-2", "missing"]);
    assert.deepEqual(calls, [[], ["annotation-3", "annotation-2"]]);

    currentInventory = [inventory[0]!, inventory[1]!];
    controller.selectAnnotations(["annotation-1", "annotation-3"]);
    assert.deepEqual(calls.at(-1), ["annotation-1"]);
  });

  test("clear selection and new searches reset the viewer selection", async () => {
    const calls: { type: "set" | "clear"; ids?: string[] }[] = [];
    const controller = new ChatController(() => inventory, () => undefined, undefined, undefined, {
      setChatSelection: (ids) => calls.push({ type: "set", ids: [...ids] }),
      clearChatSelection: () => calls.push({ type: "clear" }),
    });
    controller.setSceneStatus("ready");
    controller.selectAnnotation("annotation-1");
    controller.clearSelection();
    await controller.submitQuery("sofas");
    assert.deepEqual(calls, [
      { type: "clear" },
      { type: "set", ids: ["annotation-1"] },
      { type: "clear" },
      { type: "clear" },
    ]);
  });
});
