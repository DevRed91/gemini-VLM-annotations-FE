# Apartment Gaussian investigation

## Start the development viewer

With dependencies installed, run `npm run start:backend` from the sibling `gemini-VLM-annotations-BE` checkout after configuring its Gemini credentials. Start Vite from this frontend.

```sh
VITE_API_BASE_URL=/api npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open [the Apartment viewer](http://127.0.0.1:5173/?demo=1&present=1&inference=off) in a fresh tab with WebGL2. `inference=off` disables inference from scene clicks. The presentation panel's **Send to Gemini** still submits the three captures when pressed. With an already configured backend, use that backend's existing frontend API configuration.

In DevTools, verify that the default scene finished loading. If the URL differs, explicitly load the source scene and wait for readiness.

```js
const sl = window.__sl;
if (sl.viewer.currentWorldUrl !== "/Apartment.sog") await sl.load("/Apartment.sog");
if (!sl.ready || !window.__demo) throw new Error("Wait for the Apartment viewer to finish loading.");
sl.clearSplatDiagnostics();
```

Keep objects in their original poses until the first two runs and all spatial queries are complete. Use a clean annotation or a fresh browser profile if a persisted manual box with the same label would replace the detected box. Keep the same tab and source loaded for both runs.

## Houndstooth pillow

1. Frame the houndstooth pillow and its adjacent cushions. Capture three viewpoints with **Capture Front**, **Capture Side** and **Capture Top**. Choose a distinct angle for each slot with the pillow visible where possible. Click **Send to Gemini** once. In the review, select the houndstooth pillow, verify its observations against all three images, and click **Continue with Selected Object**. Wait for the placement notice. If the response omits the pillow or its boxes identify a different object, capture clearer views for a new baseline.
2. Record the baseline committed membership, ownership, original OBB and retained capture IDs. The ID comes from the selected detection, so it may differ from the displayed label.

   ```js
   const first = window.__demo.state().presentation.selectedObject;
   if (!first) throw new Error("Complete the pillow placement first.");
   const objectId = first.objectId;
   const baseline = sl.inspectGaussianMembership(objectId, { includeIds: true });
   const targetObb = sl.getInvestigationObb(objectId);
   if (baseline.status !== "available") throw new Error(baseline.reason);
   if (!targetObb) throw new Error("The original fitted pillow OBB is unavailable.");
   console.log(objectId, baseline.counts, baseline.samples, targetObb);
   ```

3. Sample suspected missing Gaussians and selected controls in the same target region. The example starts with a 0.05-world-unit margin per face. Record any changes to the margin or extent multiplier with the samples.

   ```js
   const samplingRegion = targetObb;
   const margin = 0.05;
   const suspects = sl.sampleGaussianCandidates(objectId, samplingRegion, {
     mode: "unselected", margin, limit: 32,
   });
   const controls = sl.sampleGaussianCandidates(objectId, targetObb, {
     mode: "selected", margin, limit: 12,
   });
   if (suspects.status !== "available" || controls.status !== "available") {
     throw new Error(suspects.reason ?? controls.reason);
   }
   console.table([suspects, controls].map(({ mode, candidatePoolCount, sampledCount }) => ({
     mode, candidatePoolCount, sampledCount,
   })));
   console.table(suspects.candidates);
   console.table(controls.candidates);
   ```

4. Use the shared rerun procedure below with `first`, `objectId`, `baseline`, `targetObb`, `suspects` and `controls` from this run.
5. After saving the rerun evidence, frame the pillow from an angle that shows its contact with the sofa. Click the pillow annotation to open its move tools. Take a screenshot, drag one translation axis to move the pillow clear of its original footprint, then take another screenshot from the same camera. Record the axis and direction, any pillow pattern left at the source, any adjacent material that moved, and any newly exposed holes. Use **Reset transform** to restore the pose.

## Rerun with the same captures and observations

1. Arm the existing diagnostic session before placing the annotation again. The existing setter deduplicates storage IDs and caps the set at 256. The CPU label query records the armed IDs before the rerun changes any claims.

   ```js
   const ids = [...new Set([...suspects.candidates, ...controls.candidates].map(c => c.splatId))];
   if (!ids.length) throw new Error("Choose a region with candidates before rerunning.");
   const armed = sl.setDiagnosticSplatIds(ids);
   const labelsBefore = sl.inspectDiagnosticLabels();
   console.log(armed);
   ```

2. Click **Review detections**. Click the same object card again to enable **Continue with Selected Object**, then click it and wait for the placement notice. This uses the retained observations, peer detections and capture snapshots. Keep the scene, captures and other annotations fixed for the pair. Lifting recomputes ray and depth samples against the current source, and replacing the target commits its claim again. Record the results as a rerun using retained inputs.
3. Compare the full committed ID sets and retrieve the diagnostics. Exact equality here describes the committed membership sets for these two runs.

   ```js
   const repeated = window.__demo.state().presentation.selectedObject;
   if (repeated?.objectId !== objectId ||
       repeated.observations !== first.observations ||
       repeated.captures.length !== first.captures.length ||
       repeated.captures.some((capture, i) => capture.id !== first.captures[i].id) ||
       repeated.peerDetections.length !== first.peerDetections.length ||
       repeated.peerDetections.some((peer, i) => peer !== first.peerDetections[i])) {
     throw new Error("The rerun used different observations, peers or captures.");
   }
   const rerun = sl.inspectGaussianMembership(objectId, { includeIds: true });
   if (rerun.status !== "available") throw new Error(rerun.reason);
   const beforeSet = new Set(baseline.ids.committed);
   const afterSet = new Set(rerun.ids.committed);
   const removed = baseline.ids.committed.filter(id => !afterSet.has(id));
   const added = rerun.ids.committed.filter(id => !beforeSet.has(id));
   console.table({ baseline: baseline.counts, rerun: rerun.counts });
   console.log({ removed: removed.length, added: added.length });

   const reports = sl.getSplatDiagnostics();
   const report = reports.findLast(entry => entry.targetObjectId === objectId);
   const labelsAfter = sl.inspectDiagnosticLabels();
   if (!report) throw new Error("No trace for this target. Check that IDs were armed before placement.");
   console.log(report.diagnosticRunId, report.source, report.commitStatus);
   console.table(report.ownership);
   console.table(report.splatTraces);
   ```

4. In Chromium DevTools, use `copy` to save the full evidence as JSON. Paste the clipboard into a file before closing or reloading the tab. Check Stage A gates, Stage B target/background/peer evidence, recovery and final lifter membership alongside the ownership snapshot.

   ```js
   const vector = ({ x, y, z }) => [x, y, z];
   const boxRecord = ({ position, quaternion: { x, y, z, w }, size }) => ({
     position: vector(position), quaternion: [x, y, z, w], size: vector(size),
   });
   copy(JSON.stringify({
     objectId, source: report.source,
     captures: first.captures.map(({ slot, id }) => ({ slot, id })),
     targetObb: boxRecord(targetObb), samplingRegion: boxRecord(samplingRegion),
     baseline, rerun, added, removed, suspects, controls, labelsBefore, labelsAfter, reports,
   }, (_key, value) => value instanceof Uint32Array ? Array.from(value) : value));
   sl.clearSplatDiagnostics();
   ```

## Table and chair

1. Start a fresh tab in the original scene. Frame the table and neighboring chair in the three presentation captures and submit them once. In the review, check that both detections refer to the intended objects. You can list the choices with `console.table(window.__demo.state().presentation.detections.map(({ id, label }) => ({ id, label })))`.
2. Place the chair first. Record `const chairId = window.__demo.state().presentation.selectedObject.objectId` and `const samplingRegion = sl.getInvestigationObb(chairId)`. This existing placement can supply a fitted chair OBB even if it has no exact-index commit. If it supplies no OBB, skip the chair-overlap experiment until a usable original world-space chair OBB is available. The peer's retained image observations still contribute to scoring.
3. Open **Review detections**, select the table and click **Continue with Selected Object**. Run the pillow baseline block for the table to obtain `first`, `objectId`, `baseline` and `targetObb`. Sample the current table membership in the chair region and take table-region controls.

   ```js
   if (!samplingRegion) throw new Error("The original fitted chair OBB is unavailable.");
   const suspects = sl.sampleGaussianCandidates(objectId, samplingRegion, {
     mode: "selected", margin: 0.05, limit: 32,
   });
   const controls = sl.sampleGaussianCandidates(objectId, targetObb, {
     mode: "selected", margin: 0, limit: 12,
   });
   if (suspects.status !== "available" || controls.status !== "available") {
     throw new Error(suspects.reason ?? controls.reason);
   }
   console.table([suspects, controls].map(({ candidatePoolCount, sampledCount }, index) => ({
     region: index === 0 ? "chair" : "table", candidatePoolCount, sampledCount,
   })));
   console.table(suspects.candidates);
   console.table(controls.candidates);
   ```

4. Apply the shared rerun procedure to the table, leaving the chair's annotation in place. Inspect peer competition and any recovery source in the table traces. After saving the evidence, take same-camera screenshots before and after moving the table. Record any chair material that moves with it, then reset the table.

## Interpreting the output

- `inspectGaussianMembership` compares the current committed exact-index set **S** with the set **L** of all source storage IDs whose effective CPU mask label equals the target label. The reported missing set is **S − L**, additional ownership is **L − S**, and correctly owned members are **S ∩ L**. All missing members are split between label 0 and another label. Up to eight representative IDs per discrepancy class show effective and claiming labels, including overlapping claims. Use `{ includeIds: true }` for full ascending typed arrays. A missing commit or unverifiable label yields `status: "unavailable"`.
- The current committed membership can reflect manual edits. The per-run trace field `finalMember` records the lifter result for each armed ID. The original fitted OBB survives translation and rotation in the live annotation, so the accessor gives a detached copy of that fit. Capture it before testing movement. A manual box edit replaces the saved original pose and the accessor returns `null` afterward. A restored annotation that lacks its live detection identity also has no original OBB through this hook.
- The sampler traverses original non-LOD source storage once on demand and applies the splat's world matrix to each center. Spark decodes the packed log scales into linear source-local one-sigma axes. The world sphere radius uses the largest decoded axis, a conservative bound on world stretch and `extentMultiplier` (default 3). The sphere is tested against the box after expanding each face by `margin`. Round-robin box-local octants with stable storage-ID ranking give spatial coverage. Each call returns at most 50 candidates (default 32), with the full overlap pool count and the count returned. A small pool may return fewer.
- Sampling uses geometry and current membership, including zero-opacity source splats. Broad Gaussian extents and the search margin can bring in unrelated material. A three-sigma sphere is a finite investigation bound for the Gaussian. Spatial overlap is candidate evidence for visual and trace review. The ownership values describe the CPU mask, and rendered behavior requires a browser observation.
