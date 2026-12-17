# Local visual QA and semantic labeling

The integration is opt-in. All selection ownership, lifting, fitting and transforms remain in the existing deterministic code. QA reports and label suggestions never change scene data.

## Setup

Start Ollama locally and pull the vision model with `ollama pull gemma3:12b`. In the backend environment set:

```sh
ENABLE_LOCAL_VLM_QA=true
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_VISION_MODEL=gemma3:12b
```

The frontend needs `VITE_LOCAL_VLM_QA=true` and `VITE_ENABLE_GAUSSIAN_HIGHLIGHTING=true`. Restart Vite after changing environment variables. Select an annotation with a Gaussian selection, show its highlight, then use Visual QA in its object toolbar. The report is advisory. Save QA render exports the request and PNGs for benchmarking. The crop includes a 20 percent margin on each side when the box projects in front of the camera.

The backend accepts POST `/api/qa/visual-selection` with annotationId, targetLabel, highlightColor and selectedRenderBase64. Optional referenceRenderBase64 and croppedSelectedRenderBase64 accept PNG base64 or PNG data URLs. Disabled QA returns 503. Provider failures return 502.

## Group labels

POST `/api/label-groups` with `{"groups":[{"annotationId":"annotation-1","views":["data:image/png;base64,..."]}]}`. Supply one to three renders of each already-clustered group. The response contains groups with annotationId, label and description. The frontend helper is `requestGroupLabels` in `src/qa/semanticLabels.ts`. In development, `window.__sl.labelGroups(groups)` invokes it with the same group array.

Set `VLM_PROVIDER=ollama` and `ENABLE_LOCAL_VLM_QA=true` in the backend to use local labeling. The default provider is Gemini and uses GEMINI_API_KEY and the existing GEMINI_MODEL setting. This endpoint returns suggestions for explicit application by the caller. It has no access to splat indices or masks. Existing segmentation and RLE endpoints are unchanged.

## Benchmark

From the backend repository run `npm run benchmark:visual-qa -- /path/to/saved-qa.json` in its backend directory. Set GEMINI_API_KEY for the Gemini half. The input is a JSON array of QA requests, as exported by Save QA render. Combine arrays to evaluate multiple selections. Each provider receives the identical images and prompt. The command prints one JSON result per selection with reports, latency or provider errors. Confidence is model-reported and is not a calibrated accuracy measure. Gemini receives the saved renders when benchmarking.
