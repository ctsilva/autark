# Plan: Autark as a JupyterGIS renderer

Autark development uses the `jupytergis` branch, created from `upstream/main` at `30fd1750` (5.0.0-rc.3) on 2026-12-05. The JupyterGIS integration is committed on the fork's `autark-renderer` branch, based on JupyterGIS `main` at `11900652`. The milestone A release target is **5.1.0**. [JupyterGIS fork branch](https://github.com/ctsilva/jupytergis/tree/autark-renderer)

Restructured on 2026-12-05 after the review in [critique.md](critique.md). The main change: the first milestone is a real JupyterGIS document opening in Autark, and that integration decides which Autark APIs 5.1.0 needs. The earlier version led with Autark API work that could have been finished with nobody able to select Autark.

## How to use this plan

Checkboxes track implementation and verification in the Autark and JupyterGIS development branches. The upstream merge and release tasks have their own checklist. Record decisions next to the items they resolve.

Each item says where the work lands:

- **[Autark]** this repository.
- **[Adapter]** the JupyterGIS adapter for Autark. It starts on a JupyterGIS development branch and moves to its own package once JupyterGIS can load renderers from outside.
- **[JupyterGIS]** JupyterGIS itself: prototype changes on our branch, and proposals that need an owner upstream.

Anything that changes what existing Autark users see is tracked in the [Compatibility register](#compatibility-register). Update it in the same pull request as the change.

Sizes are rough: **S** is days, **M** is one to three weeks, **L** is a month or more. They are estimates from reading the source, not from prototypes.

## Goal

Let `autk-map` run as a map renderer inside JupyterGIS, next to its OpenLayers and MapLibre renderers, and grow until it can draw what a JupyterGIS document contains.

- **Milestone A** (5.1.0): one real EPSG:3857 JupyterGIS document with an XYZ basemap and a GeoJSON layer opens in Autark, can be edited, switched to another renderer and back, and fails safely.
- **Milestones B to F**: the rest of the JupyterGIS capability table, each capability enabled only after a document that uses it works through switching.

### Current status

Milestone A meets its local exit criteria. Chrome verified every Autark row in the renderer chooser on the linked SDK in a flat map. The JupyterGIS fork's dependency and lockfile still pin `@urban-toolkit/autk-map@5.0.0-rc.3`. The expanded capabilities are committed on the two development branches.

- **Before release.** Confirm which B–F changes go into 5.1.0, then follow the clean-install, downstream, and upstream steps in the [release checklist](#upstream-and-release-checklist-for-510).
- **Feature stores.** The fold regression test covers failure and retry. Verify successful folds and recovery against PostGIS and TiPG. See [milestone F](#milestone-f-formats-and-the-remainder).
- **Remaining renderer work.** Terrain comparison and authored cluster styling are open. The decision on styled vector basemaps is open. See [milestone E](#milestone-e-tools-and-aggregation) and [milestone F](#milestone-f-formats-and-the-remainder).
- **Examples and learning material.** The reference and both tutorial copies cover the new APIs. The remaining gallery examples and standalone SDK upgrade are tracked under [documentation and gallery coverage](#documentation-and-gallery-coverage).

## Not planned

- A WebGL fallback. Autark stays WebGPU-only; the host falls back to another renderer.
- Globe view. In JupyterGIS only the MapLibre renderer has it.

Styled vector basemaps are listed last (F.3) and are doubtful, since raster basemaps cover the need.

## Starting point before the integration

Read from both repositories at the revisions above. Autark file references are to `autk-map/src` unless noted.

### JupyterGIS

| Area | At the starting revision |
| --- | --- |
| Renderer choice | `options.mapAdapter` is a schema enum of `openlayers` and `maplibre`, from which TypeScript and Python types are generated. |
| Construction | `createMapAdapter` is a switch that throws on any other id (`mapAdapter.ts`). `mapFeaturesRegistry` records the active adapter's flags for a model; it cannot construct an adapter. |
| Listing | The renderer dialog and the status bar read a static features table. |
| Switching | `MainView._remountMap` destroys the old adapter before awaiting the new one. A failed initialization has no automatic recovery. |
| Capability flags | Source types, layer types, five tools, three symbology features, and a vector-tile source-layer requirement. Checks are by type only (`getUnsupportedReason`). Identify, highlight, cursor readout and collaborator pointers have no flag. |
| Updates | MainView sends separate source, layer and flattened-tree updates, some without awaiting earlier calls. |
| View state | Saves geographic center, compass bearing in degrees, and an extent in the view CRS. The two built-in adapters publish different awareness coordinates: MapLibre longitude and latitude, OpenLayers projected view coordinates. |
| Zoom | MapLibre's scale calculation uses 512-pixel tiles. |
| Identify | MapLibre identifies within the selected document layer, with a five-CSS-pixel tolerance, removes duplicate hits, and publishes attributes and a highlight. GeoTIFF identify reads band values from the file. |
| Styling | Class breaks may be stored as stops or as a recipe (mode, number of classes) from which breaks are computed from the feature values. Predicates exist at rule level and layer level. |
| Tile URLs | Named URL parameters are substituted into templates; headers can be sent through the host proxy. |
| Tests | Browser helpers wait on OpenLayers-specific events. |

### Autark

| Area | At the starting revision |
| --- | --- |
| Initialization | `Renderer.init` never throws; on failure it logs and stays uninitialized. `AutkMap.init` then sets its own `_isInitialized` to true regardless (`map.ts`). No public status. |
| Device loss | `device.lost` clears the shared device promise; no event, no recovery. |
| First layout | `setView` throws on a canvas with zero height (`tile-view.ts`), so a map opened in a hidden tab fails before its first resize. |
| Resize | `window` `resize` only (`events-resize.ts`). |
| Pointer events | Drag listeners on `document` in the capture phase; `pointerDown` ignores other targets, then calls `stopPropagation`. The canvas `contextmenu` event is suppressed separately (`events-mouse.ts`). |
| Navigation switch | None. |
| Camera | `setView({ center, zoom, projection })` is instant, uses a 256-pixel zoom convention, and resets to north-up and straight down. No getter. `CameraMotion` animates relative steps only. |
| Coordinates | `screenToLonLat`, `lonLatToScreen`. |
| Picking | One id-buffer sample, on double-click, on the one layer with `isClick`; it changes selection as a side effect (`map-picking.ts`). |
| Geometry updates | Remove and reload. Type inference rejects empty collections and collections that mix geometry families (`map.ts`). |
| Tile layers | Several can be loaded; opacity, visibility and explicit ordering among vector layers work and are tested in EPSG:3857 and EPSG:3395 (`test/tiles.webgpu.ts`, `test/tile-layer.test.ts`). A tile source needs a `{z}/{x}/{y}` template and a nonempty attribution; no request headers. |
| Built-in UI | `showUi: false` hides the optional controls. The Autark and provider credit strip is built regardless (`map-ui.ts`). |
| Terrain | `loadTerrain` accepts a positive `verticalScale`. |
| Styling | Color by attribute, continuous or categorical; sizes in meters; discs for points; no text. |
| Tests | `make verify` runs Vitest, which collects `*.test.ts` only. The `.webgpu.ts` cases run through a separate browser runner. |

## Milestone A: open, edit and recover one real document (5.1.0)

The fixture is JupyterGIS's France example (`examples/maplibre/geojson.jGIS`): an XYZ basemap and a GeoJSON file referenced relative to the document. Use a constant polygon fill and deterministic local tiles for milestone A; the example's classified fill becomes the first styling test in milestone B.

Work the items in the order A.1 to A.9. A.1 to A.3 produce a map on screen; the Autark changes in A.4 to A.9 are then driven by what the integration needs.

### Local verification checklist

These acceptance checks summarize the evidence for the work items below. Autark passed `make verify` with 1,882 tests and three skips, plus both WebGPU suites. All 13 JupyterLab browser cases passed across verification runs. JupyterGIS also passed the adapter contract tests and loaded a separately built test extension.

- [x] **A.1** Select Autark in JupyterLab and set it from the Python notebook API.
- [x] **A.2** Verify the adapter's disabled controls and feature operations return without waiting or mutating data.
- [x] **A.3** Draw XYZ tiles, report the skipped PMTiles archive, and switch between Autark and OpenLayers.
- [x] **A.3 / A.7** Draw the France example's document-relative Polygon and MultiPolygon GeoJSON with a constant fill. Hide and show the layer.
- [x] **A.4** Capture a drag beyond the canvas and deliver pointer-down and context-menu events to the host.
- [x] **A.5** Save and reopen a panned document. Keep a landmark within two CSS pixels across Autark, OpenLayers, and MapLibre.
- [x] **A.5** Compare all four viewport edges in EPSG:3857 across Autark, OpenLayers, and MapLibre. Each edge stays within two CSS pixels of the original view after switches and reopening.
- [x] **A.5** Follow a collaborator's viewport without republishing it.
- [x] **A.6** Identify Île-de-France in JupyterLab and show its original attributes. Clear the result on a miss or when the layer is removed.
- [x] **A.6** Query a thin line and overlapping polygons in the GPU picking window while leaving the prior selection intact.
- [x] **A.7** Apply a shared source edit to two layers, retain order and opacity, and handle an empty collection becoming populated and empty again.
- [x] **A.7** Share a pending file read across dependent layers. Apply a visibility change during the read and ignore its result after the source is deleted.
- [x] **A.6 / A.7** Identify a mixed GeoJSON feature once across its point, line, and polygon layers. Highlight its components and preserve its original attributes and geometry.
- [x] **A.7** Replace vector geometry and thematic values on the GPU. Preserve style, color map, and order. Clear selection and skipped features. Keep the previous layer if replacement fails.
- [x] **A.8** Initialize in a hidden panel, reveal it, and resize its parent while preserving the geographic scale. Observe tile progress, close a map during a tile request, and pan the surviving map without late events from the closed map.
- [x] **A.9** Enable and use the host zoom buttons in JupyterLab. Verify the attribution link remains clickable when the narrow Layers panel is open.
- [x] **A.8 / A.10** Recover from a WebGPU device loss with the same view and visible layers. Preserve the saved Autark preference.
- [x] **A.8 / A.10** Fall back to OpenLayers when WebGPU is unavailable and preserve the saved Autark preference.
- [x] **A.10** Report a saved renderer ID as unavailable and open the document in OpenLayers while preserving the ID.
- [x] **A.10** Load a renderer from a separately built test extension. Read its name and capabilities in the JupyterGIS chooser and its name in the status bar.
- [x] **5.1.0 exit test** Open the France fixture through JupyterLab, select Autark, change opacity and order, save and reopen, then switch renderers with the same view and document layer IDs.

### A.1 Prototype wiring in JupyterGIS (S)

The JupyterGIS fork branch implements the renderer chooser, document and Python options, a canvas-backed adapter, and browser-test readiness. The prototype draws XYZ tiles and GeoJSON points, lines, and polygons. It reports unsupported layers and falls back to OpenLayers when the renderer is missing, WebGPU setup fails, or the device is lost.

#### Start the local JupyterGIS server

The prototype runs from the JupyterGIS worktree at `~/src/autark/.cache/jupytergis-prototype`, which checks out `autark-renderer` and tracks `ctsilva/autark-renderer`. These commands use the existing `uv`-created Python environment and the installed JupyterGIS extensions.

```sh
cd ~/src/autark/.cache/jupytergis-prototype && (
  umask 077
  export PATH="$PWD/.venv/bin:$PATH"
  export JUPYTER_CONFIG_DIR="$PWD/.cache/live-jupytergis/config"
  export JUPYTER_DATA_DIR="$PWD/.cache/live-jupytergis/data"
  export JUPYTER_RUNTIME_DIR="$PWD/.cache/live-jupytergis/runtime"
  .venv/bin/jupyter lab --no-browser \
    --ServerApp.ip=127.0.0.1 --ServerApp.port=8891 --ServerApp.port_retries=0 \
    --ServerApp.root_dir="$PWD/.cache/live-jupytergis/documents"
)
```

Open the full `http://127.0.0.1:8891/lab?token=…` URL printed in the terminal. If JupyterLab shows a password prompt, reopen the full URL so it can sign you in with the token. In JupyterLab's file browser, double-click `Autark-France.jGIS`. The demo uses OpenStreetMap tiles and shows **Autark** as the renderer in a browser with WebGPU.

To stop a server you started in the terminal, press **Ctrl+C** and confirm if prompted. If the prototype is already running on port 8891, run this from the worktree to find its sign-in URL.

```sh
JUPYTER_RUNTIME_DIR="$PWD/.cache/live-jupytergis/runtime" .venv/bin/jupyter server list
```

For the polygon preview, substitute `.cache/autark-polygon-preview` for `.cache/live-jupytergis`, use port 8892, and add `--LabServerApp.extra_labextensions_path="$PWD/.cache/autark-labextensions"` to load the development build. Open `maps/Autark-France-Polygons.jGIS` after signing in.
To try feature identification, select `france_regions` in the layer tree, choose **Identify**, and click a region.

The development worktree resolves `@urban-toolkit/autk-map` from the Autark checkout through an ignored local link. This enables the camera and picking APIs before the next npm release. After changes in Autark, rebuild `@urban-toolkit/autk-map` in the Autark checkout. In the JupyterGIS worktree, rebuild `@jupytergis/base` first, then `@jupytergis/jupytergis-core` and `@jupytergis/jupytergis-lab`. The Lab extension bundles the base stylesheet. The `autark-labextensions` directory links to both built extensions for the preview.

To test Feature Store on the development server, start JupyterLab with `PYTHONPATH="$PWD/python/jupytergis_core"` from the JupyterGIS worktree so it loads the updated Python code. Live baseline tiles and folding require the server's PostGIS and TiPG configuration.

- [x] **[JupyterGIS]** Commit the integration to the fork's `autark-renderer` branch. The registry, renderer, and browser test commits are `f7d5af63`, `dde47bd9`, and `8555db33`, respectively. [JupyterGIS fork branch](https://github.com/ctsilva/jupytergis/tree/autark-renderer)
- [x] **[JupyterGIS]** Allow registered renderer IDs in project files and list them in the chooser. The Python constructor and setter validate the three built-in IDs. The reader preserves IDs registered by extensions.
- [x] **[Adapter]** Implement `IMapAdapter` in `AutarkAdapter` and create a canvas inside the target element.
- [x] **[JupyterGIS]** Add renderer-neutral readiness helpers for browser tests that previously waited on OpenLayers events.

### A.2 Adapter contract (S to M)

Every `IMapAdapter` member, and what the Autark adapter does in milestone A. MainView calls these whatever the capability flags say, so each needs a defined behavior. The MapLibre adapter is the model for the no-ops.

| Member | Milestone A |
| --- | --- |
| `initialize`, `destroy` | Implement. `destroy` must stop late callbacks from pending loads (A.8). |
| `addSource`, `removeSource`, `updateSource` | Implement for XYZ `RasterSource` and `GeoJSONSource` (A.7). Other types: report unsupported with a reason (A.3). |
| `addLayer`, `removeLayer`, `updateLayer`, `updateLayers` | Implement for `RasterLayer` and `VectorLayer`: opacity, visibility, order, constant fill and stroke. |
| `applyOptions`, `getZoom`, `flyToPosition`, `moveToPosition`, `onZoomToPosition`, `flyToGeometry` | Implement on A.5. |
| `getProjection`, `setProjection` | Milestone A started with EPSG:3857. E.4 adds EPSG:3395 and rebuilds the Autark view when switching between the two. |
| `toLonLat`, `getPixelFromCoordinate`, `computeFeatureFloaterPosition` | Implement with `screenToLonLat` and `lonLatToScreen`. |
| `updateClientPointerPositions`, `onClientPointerPositionChanged` | Implement; positions in longitude and latitude, as MapLibre does. |
| `setNavigationEnabled` | Implement on A.4. |
| `setZoomButtonsEnabled`, `enterPresentationMode`, `exitPresentationMode` | Implement with host-drawn controls; Autark's own UI stays off (A.9). |
| `highlightFeatureOnMap`, `clearHighlightIfNotIdentifying` | Implement for features of loaded layers (A.6). Arbitrary geometries wait for E.3. |
| `registerMap`, `unregisterMap`, `getViewportId` | Mirror the MapLibre adapter. |
| `convertFeatureToMs` | No-op while temporal filtering is unavailable. |
| `drawTool`, `handleDrawModeChanged` | A no-op draw tool, as MapLibre supplies. |
| `setLayerComparison` | No-op; flag off. |
| `handleGeolocationChanged`, `handleLocationIndicatorToggled`, `startLocationIndicator`, `stopLocationIndicator` | Center the map and manage the location pin when the installed runtime supports point markers. The published rc.3 runtime disables these controls. |
| `onFeatureStoresChanged` | No-op. |
| `supportedFeatures` | See A.3. |
| Callbacks: `onScaleChange`, `onCursorChange` | Implement on A.5. |
| Callback: `onContextMenu` | Implement on A.4; JupyterGIS expects the original event and a map coordinate. |
| Callbacks: `onLayerInserted`, `onLayerAddStarted`, `onLayerAddSettled`, `onLayerLoaded`, `onLayerError`, `onAllLayersSettled`, `onSourceDataLoaded`, `onSourceDataError`, `onTileProgress` | Implement on A.8. |
| Callback: `onPostRender` | Implement on A.8. |

- [x] **[Adapter]** Implement the contract above. Unit tests cover each disabled operation and verify that it returns synchronously.

### A.3 Precise capability claims (M)

Type-level flags are too coarse: a PMTiles raster archive and an XYZ template are both `RasterSource`, and a styled GeoJSON layer can exceed what the first release draws.

- [x] **[Adapter]** Validate the layer and its source parameters. Support XYZ `RasterSource` and GeoJSON `VectorLayer` with the constant styles listed in A.7. Report why other inputs are skipped.
- [x] **[JupyterGIS]** Share the per-adapter capability check between the renderer chooser and layer loading. Inline and file-backed GeoJSON are parsed and validated when the loader needs them, with any geometry error shown on the layer row.
- [x] **[Adapter]** Draw the supported layers in a mixed document, finish loading, and retain skipped layers in the document for other renderers.
- [x] **[Adapter]** Substitute named XYZ URL parameters, supply attribution when absent, and route requests that require headers through the host proxy.
- [x] Test `pmtiles-raster.jGIS` with its archive and XYZ template. Verify that Autark draws the template, reports the archive on the correct row, and clears the loading indicator.
- [x] Verify the PMTiles round trip in the same document. In the local JupyterLab preview, Autark reported the unsupported archive and OpenLayers drew **Custom Raster Layer** after switching back.

### A.4 Embedded input (S) **[Autark]**

- [x] Start drags from a canvas listener with `setPointerCapture`.
- [x] Let pointer-down and `contextmenu` propagate to the host. Keep the browser's native context menu suppressed over the map.
- [x] Deliver wheel, pointer-move, and pointer-up events to the host. Release a synthetic drag when its pointer ends outside the canvas, and verify dragging inside a CSS-scaled node.
- [x] Implement `map.setNavigationEnabled(enabled: boolean)`.
- [x] Verify event propagation, pointer capture, and disabled navigation. Close one of two maps and confirm that the other still receives input.
- [x] Replay the historical Playwright suite from `tests/gallery/autk-map/` at `ace1b4c5`. All 20 runnable cases failed at the same step with both the current map build and the pre-integration map from `30fd1750`. The failures included obsolete controls and readiness checks, incompatible screenshots, and missing data. One additional test references an example absent from the archived gallery.
- [x] Verify pointer capture in the current standalone gallery with Chrome WebGPU. A drag outside the canvas pans the map, and pointer-down and context-menu events reach the host. The camera tour also renders pixel-identically to the pre-integration build when both are sampled at the same elapsed time.

### A.5 Camera and view state (M) **[Autark]** and **[Adapter]**

OpenLayers and Autark save zoom against a 256-pixel reference tile. MapLibre saves zoom against 512 pixels. The renderer chooser applies a one-level offset when crossing those conventions. Autark saves the center, bearing, pitch, and projected extent after user navigation. When its corner rays miss the reference plane, it keeps the last saved extent and skips the awareness extent update. Programmatic follower moves leave the local saved view and awareness viewport alone.

Coordinate spaces at the adapter boundary, fixed before any code:

- Center: longitude and latitude in degrees.
- Bearing: compass degrees. Pitch: degrees from straight down.
- Zoom: JupyterGIS document zoom. The adapter converts between it and Autark's 256-pixel convention so the same document shows the same extent in every renderer.
- Extent: in the view CRS (EPSG:3857 in milestone A).
- Awareness pointer and viewport: longitude and latitude, as the MapLibre adapter publishes.

Items:

- [x] **[Autark]** `map.getView(): { center, zoom, bearing, pitch }`, the inverse of `setView`.
- [x] **[Autark]** `setView` accepts optional `bearing` and `pitch`. Both default to zero.
- [x] **[Autark]** `map.flyTo(view, { duration, easing })` resolves on completion or interruption.
- [x] **[Autark]** `MapRuntimeEvent.VIEW_CHANGE` and `MapRuntimeEvent.VIEW_SETTLED` identify user and programmatic movement.
- [x] **[Autark]** `map.getBounds()` and `map.getResolution()` expose the visible bounds and projected units per CSS pixel at the center.
- [x] **[Adapter]** When `getBounds()` returns `null`, keep the last saved extent and skip the awareness extent update.
- [x] **Decided:** flat-map camera behavior is the 5.1.0 contract. Terrain camera verification is scheduled in milestone E.
- [x] In JupyterGIS, verify that a landmark stays within two CSS pixels across renderer switches, saving, and reopening. Verify that panning saves a four-coordinate extent.
- [x] In JupyterGIS, follow another collaborator's view without republishing it.
- [x] Compare the visible west, south, east, and north bounds across Autark, OpenLayers, and MapLibre. The flat EPSG:3857 browser test confirms that each edge stays within two CSS pixels of the original view after switching and reopening. The extent saved after panning matches Autark's reported bounds.

### A.6 Identify (M) **[Autark]** and **[Adapter]**

Match what the MapLibre adapter does: within the selected document layer, five-CSS-pixel tolerance, duplicates removed, attributes and a highlight published.

- [x] **[Autark]** `map.queryFeatures(px, py, { layer, tolerance })` reads a window of the ID buffer and returns distinct source feature indices while preserving hover and selection.
- [x] **[Autark]** Add `MapRuntimeEvent.POINTER_CLICK` with the canvas position and preserve double-click `MapEvent.CLICK` behavior.
- [x] **[Adapter]** Map the Autark layer and feature index back to the original GeoJSON feature, including features without an `id` and features split across geometry families.
- [x] Verify thin-line tolerance, overlapping hits, and misses. Verify that a mixed feature appears once in Identify with its original attributes.

An all-layers hit API is deferred until its result semantics and cost are justified.

### A.7 Sources and edits (M) **[Adapter]** and **[Autark]**

The prototype loads inline or document-relative EPSG:4326 GeoJSON into the EPSG:3857 view. It groups points, lines, and polygons by geometry family while retaining each original feature's properties and identity. An empty collection keeps its document layers. Shared file reads are coalesced, and superseded reads cannot install a layer. Constant styles support point size and fill, line width and stroke, and polygon fill with an optional one-pixel outline that shares its alpha.

- [x] **[Adapter]** Update every document layer using a source. Track the Autark layers for each document layer.
- [x] **[Adapter]** Resolve document-relative paths through the host's file loader and pass the input CRS to Autark explicitly.
- [x] **[Adapter]** Split mixed GeoJSON into one Autark layer per geometry family while preserving the original feature identity.
- [x] **[Autark]** Accept empty collections with an explicit vector layer type so a source can start empty and be filled.
- [x] **[Autark]** `map.updateCollection(id, collection)` replaces geometry and values, keeps order, render info, and the color map, and clears selection and skipped features.
- [x] **[Adapter]** Share pending reads by source and apply only the latest result for each layer. Discard results for replaced or deleted sources.
- [x] Verify shared-source edits, empty-to-populated transitions, and stale file responses after deletion.

### A.8 Load state, first layout and teardown (S to M) **[Autark]** and **[Adapter]**

- [x] **[Autark]** Add static `AutkMap.isSupported()` and make `map.isInitialized` reflect actual renderer readiness.
- [x] **[Autark]** Keep `map.init()` resolving when WebGPU is unavailable in 5.1.0. The host checks `isInitialized` and selects a fallback.
- [x] **[Autark]** Emit `MapRuntimeEvent.DEVICE_LOST` with the reason and message.
- [x] **[Autark]** Defer the first layout and `setView` on a zero-sized canvas until the canvas has a size.
- [x] **[Autark]** Observe canvas layout with `ResizeObserver` and keep the `window` listener for device-pixel-ratio changes.
- [x] **[Autark]** Emit `MapRuntimeEvent.TILE_PROGRESS`, `MapRuntimeEvent.LAYER_ERROR`, and `MapRuntimeEvent.RENDER`. Keep console warnings and coalesce repeated tile errors per layer.
- [x] **[Adapter]** Report layer progress, settled add attempts, successful loads, and source errors independently of drawing a first frame. Hidden or skipped layers still settle.
- [x] **[Autark]** Destroying a map stops subsequent events from its pending tile loads.
- [x] Verify hidden-panel initialization, reveal and resize, and teardown while a tile request is pending with a second map still receiving input.

### A.9 Built-in UI (S) **[Autark]**

- [x] Keep Autark's attribution strip at the lower left on wide views. Narrow views place it next to the zoom controls at the top, clear of the layer panel. Host zoom buttons follow JupyterGIS settings and presentation mode.
- [x] Verify both the zoom controls and the attribution link are usable with the narrow Layers panel open.

### A.10 Fallback and registration (M) **[JupyterGIS]**

The local prototype exposes the JupyterLab `IMapAdapterRegistry` service through `@jupytergis/base`. An extension shares `@jupytergis/base` as a singleton, includes `IMapAdapterRegistry` in its plugin's `requires` list, and calls `registry.register(id, registration)` during activation. The registration supplies a factory and renderer capabilities. The Autark registration ships inside the development JupyterGIS extension for the local preview. An installable release still requires upstream ownership of the registry and a separately packaged Autark extension.

- [x] Discovery: register a renderer from a separately built and installed test extension on the development branch (JupyterGIS issue #2044).
- [x] Persistence: save the renderer ID as a string in the document and accept it through the Python API.
- [x] Display: the chooser reads registered capabilities, and the status bar shows the effective renderer.
- [x] Local recovery: fall back to OpenLayers when the extension is unavailable, WebGPU cannot start, or the device is lost. Preserve the document's saved renderer ID.
- [x] Remount order: initialize the candidate before destroying the previous adapter. Keep the previous adapter mounted if replacement and fallback both fail.

### Local exit criteria for 5.1.0

Verified in JupyterGIS browser tests alongside Autark's unit and GPU tests.

- [x] **Open and switch.** Open the France fixture through JupyterLab, select Autark, verify geographic alignment, change opacity and layer order, save and reopen. Switch back and check the same view and document layer IDs.
- [x] **Edit and interact.** Replace geometry shared by two layers and verify that both update. Identify a feature and inspect its original attributes. Hide and reveal a tab, resize its parent, then close one of two maps during a pending request. The surviving map still receives input and the destroyed map emits no late callbacks.
- [x] **Fail and recover.** Report the unsupported layer on its row, draw the working layer, and clear the loading indicator. Verify the effective renderer, visible data, and saved renderer preference when WebGPU is unavailable on startup or the device is lost during use. Also exercise device loss while switching renderers with a source read pending.

### Upstream and release checklist for 5.1.0

- [ ] Agree on an upstream owner for renderer registration and fallback, and merge the Autark and JupyterGIS changes.
- [x] Keep the public `MapEvent` members stable and cover exhaustive switches in the installed package consumer check.
- [x] Restore rc.3 picking at zero layer opacity and verify point, line, and polygon picking in Chrome WebGPU.
- [ ] Verify a clean JupyterGIS installation against the release candidate packages and run the full renderer browser suite. Verify downstream builds using the same candidate, including pyautark with an autk-grammar version compatible with Autark 5.
- [ ] Package Autark as a separately installable JupyterGIS extension and verify it in an installed environment.
- [ ] Prepare the 5.1.0 release notes and publish the release after the candidate checks pass. Update the JupyterGIS dependency and lockfile together, then repeat the clean-install browser suite against the published package.

The JupyterGIS follow-up commits are `c98af83b` for shared loaders and commands, `d36f882e` for the expanded adapter, and `bc6af39c` for browser tests. Upstream still needs to agree on interoperability for saved renderer IDs.

## Interfaces to agree before B, C and D start

B, C and D can run in parallel only once these two interfaces are fixed, because D consumes both.

- [x] **Color stops** (B.1). `ExplicitColorMap` carries strictly ordered `{ value, color }` stops, step or linear interpolation, and an optional missing-value fallback. The optional `explicitStops` setting takes precedence over the existing palette and domain strategy.
- [x] **Tile loading hook** (C.1). `loadTile(z, x, y, signal)` resolves to an `ImageBitmap`, an image with optional raw samples, or `null` for no tile. Raw samples carry dimensions, numerical bands, source CRS, and optional no-data values and bounds. URL-template sources retain their existing interface.

## Milestone B: symbology

The JupyterGIS grammar maps fields through scales to encodings. The adapter translates; Autark draws.

### B.1 Class breaks and categories (S to M)

- [x] **[Autark]** A color map defined by ordered stops, each a value and a color, drawn as steps or interpolated, with a fallback color for missing values. The legend shows the classes.
- [x] **[Adapter]** Resolve the document's classification. Stops are optional in the document: when it stores a recipe (mode and number of classes), compute the breaks from the feature values, or enumerate categories, and pass the result to Autark.
- [x] **[Adapter]** Recompute on source edits.
- [x] Compare Autark and OpenLayers on the same features. Cover equal interval, quantile, Jenks, pretty, logarithmic, categorical, missing values, and single-stop fallback. Verify the original France colors and recompute inferred breaks after a numeric source edit.

### B.2 Sizes in pixels, and border width (S to M) **[Autark]**

- [x] `sizeUnits: 'meters' | 'pixels'` for `pointSize` and `polylinesWidth`. Default stays meters.
- [x] A configurable border width, and separate fill and stroke opacity.
- [x] Tests: a `.webgpu` test measuring a point's on-screen radius at two zoom levels.

The WebGPU test measures point radius and line width at two zoom levels and two device pixel ratios. It also measures the default meter-based point and line output against a known geographic scale. The terrain overlay converts CSS sizes at the current map zoom. Draped symbols can still appear foreshortened on slopes.

### B.3 Per-feature size, width and opacity (M) **[Autark]**

- [x] Point radius, line width and opacity through a scalar scale (domain, range, stops, fallback).
- [x] Stroke color by attribute, independent of fill.

### B.4 Predicates and filters (M)

One skipped-feature mask per layer cannot express two rules that style different channels under different predicates.

- [x] **Decide:** resolve each channel per feature in the adapter and send colors, sizes, and opacity to Autark. First matching rule wins per channel, as in OpenLayers. Zoom-dependent rules refresh when a zoom threshold changes which rules apply.
- [x] **[Autark]** `minZoom` and `maxZoom` on a layer, for zoom-range predicates.
- [x] **[Adapter]** Layer-level filters through `setSkipped`; measure it on 100,000 features and add an incremental path in Autark if slow.
- [x] Tests: rule-level and layer-level conditions together, independent channels, and rendered zoom-range boundaries. Cache classifications per collection so crossing a zoom threshold does not recompute the breaks.

Two successive masks hid 50,000 of 100,000 points. Headless Chrome took 7.6 ms and 7.5 ms, including redraw and GPU readback on the development machine.

### B.5 Extrusion from a chosen property (M) **[Autark]**

- [x] Height from a property named by the caller, or through a scalar scale, with an optional base height. `buildings` layers keep reading OSM tags by default.
- [x] A wireframe option.
- [x] **Deck.gl GeoJSON [Adapter]**. Translate authored polygon elevation to Autark extrusions. See the browser coverage under F.1.
- [ ] **Polygon records [Adapter]**. Decide whether to extend extrusion support to JupyterGIS's separate `PolygonLayer` format. The adapter currently renders those records flat.

### B.6 Point markers (M) **[Autark]**

- [x] Points drawn from a premultiplied image with anchor and size. Autark supplies a default pin. JupyterGIS exercises the marker source in the story example and the location indicator with browser geolocation.

### B.7 Labels (L) **[Autark]**

- [x] **Decide:** use a 2D canvas overlay that follows the map camera. Load its ESM module when a layer first requests labels.
- [x] Text from a property, with font, size, fill, halo, alignment and baseline. Place text at points and polygon centers or along a projected curve. Avoid collisions, refresh labels on collection replacement, and exercise lazy overlay creation in WebGPU.

### B.8 Story maps: acceptance (S to M) **[Adapter]**

Enable the story-map flag only after the bundled `story_map.jGIS` plays through and survives a renderer switch.

- [x] A segment that omits pitch or bearing preserves the current value. This differs from `setView`, where omitted means 0, so the adapter fills them in from `getView()`.
- [x] Segment overrides of layer style and opacity, applied and restored.
- [x] The bundled story uses marker sources, so it needs B.6.

## Milestone C: rasters

### C.1 Custom tile loading (M) **[Autark]**

- [x] Request headers and extra URL parameters on a tile source.
- [x] A tile source defined by a function, `loadTile(z, x, y, signal)`, returning an image for display.
- [x] An optional raw-sample path: the loader may also return numeric bands with their source CRS and no-data value. Display and sampling have different data requirements: JupyterGIS's OpenEO path consumes numeric bands, and identify must read original values, which cannot be reconstructed from displayed colors.
- [x] A tile source bounded to an extent.
- [x] Limit the retained bytes of custom raster tiles, including raw samples. The default soft limit is 64 MiB and protects tiles needed for the current view.

### C.2 Raster identify (S to M) **[Autark]** and **[Adapter]**

Does not wait for GPU color expressions.

- [x] Query raw tile bands or read the original COG block at the pointer. The browser fixture draws a pixel from an overview and verifies that Identify returns the different native-resolution value using a single byte-range request.

### C.3 WMS (S) **[Autark]**

- [x] `GetMap` by bounding box per tile; tests for 1.1.1 and 1.3.0 axis order.

### C.4 PMTiles raster (S) **[Autark]**

- [x] Raster tiles from one archive with range requests; shares the archive reader with D.1.

### C.5 Image overlay (S to M) **[Autark]**

- [x] `map.loadImage(id, { url, coordinates })`: one image placed by four corner coordinates.

### C.6 Band expressions and color on the GPU (M to L) **[Autark]**

- [x] Band values kept in a texture and colored in the shader; band math compiled to shader code; stops from B.1; gamma and interpolation.

The adapter exposes single-band GeoTIFF and GeoZarr color ramps with explicit stops. Define host coverage for multi-band expressions if full symbology parity is in scope.

### C.7 Cloud-optimized GeoTIFF streaming (M to L) **[Autark]**

- [x] Overviews and internal tiles by range request, driven by the existing tile selection; several files as one source; no-data and per-band ranges.
- [x] **Decide:** implement the overview and range reader as a tile source in `autk-map`. The `autk-db` whole-file loader remains available.

The streaming path handles north-up GeoTIFFs, including `PixelIsPoint` registration. Unit tests cover overview selection, geographic reprojection, source pixel windows, PackBits, and several files forming one source. Browser COG and PMTiles sources use endpoints with CORS and byte-range support. JupyterGIS renders an explicit numeric raster color ramp from the bands used for display.

COG and GeoZarr normalize the coverage of EPSG:4326 rasters using 0–360° longitude while retaining the source grid for block and chunk reads. A WebGPU regression draws and identifies samples on both sides of the antimeridian.

### C.8 Hillshade (S to M) **[Autark]**

- [x] Shade DEM tiles from slope and aspect, with sun azimuth, sun elevation and shadow color. Use adjacent samples across tile boundaries and test slope magnitude and shared edges.

### C.9 Terrain: acceptance (S to M) **[Adapter]**, small **[Autark]**

Autark already has `verticalScale`. Enable the terrain flag only after a terrain document works through switching and updates.

- [x] Map JupyterGIS exaggeration to `verticalScale`. Zero deactivates that terrain layer. A visible terrain layer with positive exaggeration can take its place.
- [x] Visibility and replacement of the terrain layer.
- [x] Camera behavior (A.5) and `fitBounds` in terrain mode.

### C.10 GeoZarr (L) **[Autark]**

- [x] **Decide:** use Zarrita, loaded on demand by the GeoZarr tile source. Start with named, two-dimensional numeric bands on regular grids with Zarr v2/v3 and multiscale metadata.
- [x] A tiled raster source reading intersecting Zarr chunks at the selected resolution.

The Chrome gallery opens the public Hvolsvöllur Sentinel-2 scene and samples the original red, green, and blue values. JupyterGIS Identify is covered independently with a local store fixture.

### C.11 Host ordering test (S) **[Adapter]**

Tile opacity, visibility and ordering already work in Autark. What remains is the mapping from the document's layer tree.

- [x] Two XYZ tile layers with a vector layer between them, reordered by dragging a tile layer in the JupyterGIS Layers panel. The browser test verifies the resulting Autark draw order.

## Milestone D: data layers at scale

Purpose: draw datasets too large to load whole. Needs the interfaces of B.1 and C.1.

### D.1 Sources (S) **[Autark]**

- [x] A vector tile source (`{z}/{x}/{y}` template returning Mapbox Vector Tiles) and a PMTiles source.
- [x] **Decide:** use `@mapbox/vector-tile` with `pbf` for vector tiles and `pmtiles` for shared archive access.

### D.2 Decoding and triangulation off the main thread (M) **[Autark]**

- [x] Decode, select one source layer, convert to the working CRS, triangulate with the existing triangulators.
- [x] Share one lazily created worker across ESM vector tile layers, with cancellation, a timeout, and a main-thread fallback for worker startup errors and application-defined CRS settings. CJS loads the same ESM entry. The lean UMD build excludes the optional readers and worker.

### D.3 A tiled vector layer (M) **[Autark]**

- [x] A layer class owning one mesh per tile, reusing tile selection and caching. Keep a loaded ancestor while children arrive and use loaded children when zooming out.
- [x] `map.loadVectorTiles(id, { source, sourceLayer, type, ... })`, and a way to list a tile set's source layers.

### D.4 Feature identity across tiles (M) **[Autark]**

- [x] Query (A.6), highlight and selection keyed on a feature id or a named property. No polygon borders along tile edges.

### D.5 Styling on tiled data (S)

- [x] Require a user domain or explicit stops (B.1) for tiled layers; a clear error otherwise.

The Chrome WebGPU tests cover extent-4096 geometry, PMTiles points and lines, ancestor and child fallback, and shared selection across tile edges. The JupyterGIS browser test renders a documented MVT source, applies an authored string category, and identifies the original feature across the adapter boundary. Streamed styles use a single authored rule with fixed stops, categories, or a numeric domain. Multi-rule and zoom-dependent streamed styles remain unsupported.

The review build produces a 508.26 kB ESM entry (126.83 kB gzip), a 0.04 kB CJS launcher, and a 485.43 kB UMD script (135.54 kB gzip). The earlier B–D UMD script was 2,697.66 kB (902.11 kB gzip). ESM and CJS load the archive readers and worker only when a layer needs them. The lean UMD build supports XYZ, WMS, custom tiles, and standalone non-streamed data. COG, GeoZarr, PMTiles, and MVT require ESM or CJS.

## Milestone E: tools and aggregation

- [x] **E.1 Native draw and edit [Autark]**: `GeometryEditor` draws points, lines, and polygons and supports vertex dragging and screen-space snapping to supplied locations. Draw and edit events carry geographic GeoJSON. The editor lives alongside `RegionDrawer`.
- [x] **E.1 Host drawing [Adapter]**: create and edit inline GeoJSON layers using the JupyterGIS controls. The browser test creates points, moves one onto a snap target, and deletes the selected point from shared source data. Feature-store overlays remain tracked under F.1.
- [x] **E.1 Drawing regression [Autark]**. Switching from editing to drawing starts a fresh draft. A WebGPU test edits a polygon with a hole and verifies that the next polygon contains only its newly drawn ring.
- [x] **E.2 Flat-map layer swipe [Autark] and [Adapter]**: normalized canvas clips affect pixels, labels, picking, and raster Identify. JupyterGIS uses its existing divider and keeps the stored comparison when the mode is temporarily unavailable.
- [ ] **E.2 Terrain comparison**: terrain layers are composited before projection. Screen-space clipping of individual terrain overlays needs a separate rendering path. The comparison control is disabled while terrain is active.
- [x] **E.3 Highlight an arbitrary geometry (S) [Autark]**: `setGeometryHighlight` shows transient GeoJSON points, lines, polygons, and geometry collections. The overlay follows the flat or terrain camera and stays outside the layer registry and picking. The JupyterGIS adapter uses it for geometry that has no registered feature match.
- [x] **E.4 Changing the CRS [Adapter]**: rebuild the renderer when switching between EPSG:3857 and EPSG:3395. Preserve geographic center, zoom, bearing, and pitch and reload the document layers. A browser round trip checks the projected bounds and vector picking.
- [x] **E.5 GPU density heatmap [Autark]**. `loadHeatmap` accumulates weighted point kernels on the GPU and colors their density in layer order. Configure CSS-pixel radius and blur, a source weight field, a gradient, and opacity. A Chrome WebGPU test checks pixels for each setting and verifies that overlapping weights add before the gradient is applied.
- [x] **E.5 Host heatmap [Adapter]**. Apply one KDE pipeline to point data, with one optional companion vector style. Support field filters, layer zoom ranges, density ramps, and constant heatmap alpha. A Chrome test switches the earthquake example from OpenLayers, checks the rendered density and companion style, and updates the ramp in the shared document.
- [x] **E.6 Point clustering [Autark]**: `PointClusterLayer` groups geographic points in screen space at the current view. Cluster counts use the label overlay and picks resolve to the original member features.
- [x] **E.6 Clustering performance [Autark]**. Regroup when the camera settles, with a short quiet-time fallback. A 10,000-point Chrome WebGPU test recorded one layer rebuild over 18 camera updates during a zoom flight. Selection follows original member indices as groups split and merge.
- [x] **E.6 Host clustering [Adapter]**. Apply the document's cluster radius and constant circle styles to point and multipoint vector data. Identify shows original source attributes and highlights the picked members. A JupyterGIS Chrome test verifies the green chooser row, member Identify, and regrouping after a saved radius change.
- [ ] **E.6 Authored cluster styles [Adapter]**. The current path uses built-in count labels. Data-driven or conditional styling of aggregated features needs semantics for cluster fields such as member count.

## Milestone F: formats and the remainder

Budget for document semantics, not only file parsing. The MapLibre capability table marks GeoPackage vector, GeoParquet and feature stores unsupported; the reusable conversion code is in the host file loaders and the OpenLayers path.

- [x] **F.1 File-backed vector conversions [Adapter]**: shapefile, vector GeoPackage, and GeoParquet through the host loaders. GeoPackage uses the selected table and a geographic output projection. GeoParquet uses the document source's declared projection. Marker sources already work through B.6.
- [x] **F.1 Flat polygon records [Adapter]**: load inline or file-backed records, resolve the geometry accessor, retain attributes and holes, and honor fill and outline flags.
- [x] **F.1 STAC raster assets [Adapter]**: render one supported display image or GeoTIFF per item using the existing image and COG loaders. Relative asset URLs resolve through the item's self link.
- [x] **F.1 OpenEO [Adapter]**. Render image and numeric TIFF tiles through the JupyterGIS OpenEO service loader and apply raster symbology. Supported single-band ramps use GPU coloring. Identify reads the original bands from the loaded tile. Chrome verifies rendering, style changes, and Identify with a saved service URL fixture.
- [x] **F.1 Raster GeoPackage [Adapter]**. Load document-relative files and remote archives through the host reader. Use the selected tile table or composite the archive's tables when no table is selected. Honor the source's interpolation setting when overzooming. Chrome verifies renderer switching and changing the selected table.
- [x] **F.1 GeoJSON (Deck.gl) [Adapter]**. Use JupyterGIS's existing style compiler to translate point, line, and polygon colors and sizes. Apply authored elevations to native extrusions, with solid surfaces, wireframes, and Identify in flat map mode. Chrome verifies the chooser, saved styling, and switching from MapLibre to Autark.
- [x] **F.1 Feature stores [Adapter]**. Render the versioned vector-tile baseline with the shared editable overlay. Initialize empty overlays when opening an existing store. A Chrome test adds and moves a feature, marks and restores a pending delete, switches between Autark and OpenLayers, and identifies the edited feature after the baseline version changes.
- [x] **F.1 Fold failure recovery [JupyterGIS]**. Keep edits in the shared overlay until the fold succeeds. Remove only the feature versions written to the baseline. The regression test covers a failed write, retry, and a newer edit received while the retry runs.
- [ ] **F.1 Live fold verification**. The browser test reproduces the shared-document updates from the fold service and serves fixture tiles for both versions. Set `JGIS_POSTGIS_URL` and `JGIS_TIPG_URL` on the JupyterGIS server, then run an edit and fold against a test store. Verify the database write, catalog refresh, and rendered tiles from the new baseline.
- [x] **F.1 Overlay lifetime [JupyterGIS]**. Both model readers retain existing overlays in the shared session and initialize missing stores from the loaded sources. The serialized project continues to exclude pending edits.
- [x] **F.2 Parquet and GeoParquet in `autk-db` [Autark]**: `loadParquet` imports SQL columns or a GeoParquet vector layer through DuckDB. It reads geometry and CRS metadata, supports explicit overrides, and projects to the active workspace.
- [x] **F.2 GeoParquet correctness [Autark]**. Import the selected geometry and omit other declared geometry and covering columns. Require a source CRS when an explicitly selected column has no metadata entry. Regression tests cover the default CRS, alternate geometry selection, and a projected column with a CRS override. [GeoParquet metadata](https://geoparquet.org/releases/v1.1.0/)
- [ ] **F.3 Styled vector basemaps (L, doubtful)**: **Decide** whether to do this at all.

### Renderer chooser coverage

The linked SDK build shows green for all chooser rows in a flat map, including OpenEO and raster GeoPackage. The published rc.3 SDK still shows capability flags for that release. The chooser also lists any document layers it would skip because of their specific parameters.

## Later: separate data source code from the core

Deferred: not part of 5.1.0, and no work is scheduled. Recorded 2026-12-06 after the documentation pass. The goal is to keep format-specific code (reading bytes from a particular source) apart from the code every source shares (tile selection, caching and loading; GPU upload and pipelines; color styles and band math; the vector tile layer with selection and overrides; feature styles; labels; and tools).

- [ ] **L.1 Raster sources in their own package (S to M) [Autark]**. COG, GeoZarr, WMS, hillshade and PMTiles raster (about 1,200 lines) depend only on the `CustomTileSource` contract (`loadTile`, optional `identify`). No core module imports them; `index.ts` only re-exports them. Move them to a separate package or a subpath export with no core changes. This removes geotiff, zarrita and pmtiles from autk-map's dependencies, replaces the `ADVANCED_TILE_SOURCES` flag and the UMD special case with a package boundary, and gives third parties a model for their own sources.
- [ ] **L.2 A shared grid sampler (M) [Autark]**. COG and GeoZarr each map tile pixels to source pixels and reproject, and the image overlay and whole-file raster paths reproject separately (critique Q1). One helper would take a source grid (CRS and pixel-to-world transform) and a target tile and return the read windows and the per-pixel source positions. Each source then only opens the file and reads band windows. Closes Q1 and D12. Do this together with L.1.
- [ ] **L.3 A decoded-feature contract for vector tiles (M to L) [Autark]**. Today `layer-vector-tiles.ts` imports the MVT and PMTiles source module, and `vector-tile-mesh.ts` decodes MVT bytes in the same pass as triangulation, feature IDs and clipping. A contract where a source returns decoded features per tile (geometry in tile coordinates, properties, ID) would let other formats plug in, such as GeoJSON tiled on the fly, FlatGeobuf, or a feature service. The main design problem is the shared decoder worker: a plugin must provide worker-loadable decoding, or decoded features must cross the worker boundary. **Decide** only when a second vector format is actually needed; with MVT alone the abstraction would be designed around one case.

The autk-db loaders already keep one format per use case and need no change.

## Compatibility register

Rule: 5.1.0 is a minor release, so nothing shipped in it may break an existing Autark application. The same holds for later minor releases. Every change is one of:

- **Additive**: new methods, events or options; existing code behaves as before.
- **Behavior change**: existing code still compiles and runs, but something observable differs. Needs a release note, and an option to keep the old behavior where that is cheap.
- **Breaking**: existing code can fail or stop compiling. Not allowed in a minor release; make it opt-in, or hold it for 6.0.0.

A change that widens a public TypeScript union (`LayerType`, color map types, `MapEvent`) can stop a downstream exhaustive `switch` from compiling. That is breaking by this rule, not a matter for a release note. Before merging one, compile a consumer that has an exhaustive switch; if it fails, use a separate opt-in type or hold the change for a major release.

Update this table in the same pull request as the change. Add a row when a change turns out to affect existing users in a way not listed here.

| Item | Change | Class | Who is affected | How to keep existing users working | Status |
| --- | --- | --- | --- | --- | --- |
| A.8 | `map.init()` rejecting when WebGPU is unavailable | Breaking | Callers that await `init()` without a `catch` | Not done in 5.1.0: `init()` keeps resolving, and status comes from `isInitialized` and `isSupported()`. Revisit for 6.0.0 | Decided |
| A.8 | `isInitialized` reflects the renderer's setup | Additive | Hosts can inspect the map after awaiting `init()` | Existing callers can continue awaiting `init()` | Implemented on the development branch |
| A.8 | Failed WebGPU setup skips installing map input handlers and controls | Behavior change | A host can reclaim the canvas and its input immediately after setup fails | Successful setup retains the existing controls and input behavior | Implemented on the development branch |
| A.8 | A map created on a zero-sized canvas defers instead of throwing | Behavior change | Code that catches the "nonempty viewport" error to detect a hidden canvas | Release note | Implemented on the development branch |
| A.8 | The map observes canvas size changes and now uses `clientWidth` and `clientHeight`, which exclude CSS borders | Behavior change | Apps that rely on a fixed drawing buffer or add a canvas border | The JupyterGIS browser test verifies that a parent resize preserves geographic zoom. | Verified locally |
| A.4 | Pointer-down, pointer-move, pointer-up, wheel, and `contextmenu` propagate to ancestors | Behavior change | Apps with input handlers on ancestors of the canvas | The browser context menu remains suppressed over the canvas. | Verified locally |
| A.4 | Drags begin on canvas pointer-down with pointer capture. Moving onto the canvas with the button already held no longer starts a drag. | Behavior change | Apps that synthesize input, including Curio | Off-canvas release ends a synthetic drag. Curio can use `AutkMap.supportsCssScaledCanvas` to skip its coordinate helper with this SDK. | Verified in Chrome |
| A.5 | `setView` accepts `bearing` and `pitch` | Additive | Hosts can restore orientation in addition to center and zoom | Omitted values keep meaning 0 | Implemented on the development branch |
| A.6 | `queryFeatures` | Additive | Applications can query features without changing selection or double-click behavior. | GPU tests verify query results and preserve selection. | Implemented on the development branch |
| A.6, B.2 | Picking layers at zero opacity | Existing behavior | Applications that use an invisible layer as a pick target | Layer opacity leaves picking enabled. Explicit fill, stroke, and feature opacity still control whether those parts receive picks. | Verified in Chrome WebGPU |
| A.7 | Empty collections accepted with an explicit type | Behavior change | Code relying on the error for an empty collection | Inference still requires a nonempty collection. | Implemented on the development branch |
| A.9 | Credit strip placement | Host CSS | The strip carries tile provider attribution. | Narrow JupyterGIS views move the strip away from the layer panel. | Decided |
| New events | `DEVICE_LOST`, `VIEW_CHANGE`, `VIEW_SETTLED`, `POINTER_CLICK`, `TILE_PROGRESS`, `LAYER_ERROR`, `RENDER` | Additive | Hosts subscribing to runtime events | Subscribe through `MapRuntimeEvent`. The original enum retains its three members. The installed package check compiles an exhaustive `MapEvent` switch. | Verified locally |
| B.1, B.3 | Explicit color stops and per-feature scale resolution | Additive | Existing palette and domain callers use the same configuration | Preserve palette behavior when explicit stops are omitted, including legacy categorization of numeric strings. | Verified locally |
| B.2 | `sizeUnits`, border width, separate stroke opacity | Additive | Apps that use pixel sizes or configure outlines | WebGPU measures legacy point and line sizes and the opt-in CSS sizes at two zoom levels and device pixel ratios. | Verified locally |
| B.5 | Height from a chosen property | Additive | Existing building heights from OSM tags | Test the default and custom elevations | Verified locally |
| B.7 | Labels | Additive | ESM label rendering loads on demand | Lazy 2D overlay with collision checks | Verified locally |
| C.1 | Custom `TileLayer` sources and optional error callbacks | Additive | Consumers reading `TileLayer.source` or observing tile load completion | Existing URL sources keep `source.urlTemplate` and `source.subdomains`. The new `rasterSource` getter exposes the full union. Terminal tile errors have a separate callback and retain the legacy `TileStore.onChange` count. | Verified locally |
| C.6, C.7 | GPU raster band expressions, explicit stops, and COG streaming | Additive | Apps that opt into the new raster options | Use `loadTiles({ colorStyle })` for GPU band coloring. The whole-file raster path retains its palette behavior and honors explicit stops when supplied. | Verified locally |
| C.1, C.6 | Numeric-only tile loads | Additive | Custom sources that shade bands on the GPU | Implement optional `loadRawTile` to skip bitmap preparation with `colorStyle`. Sources can keep returning an image and samples through `loadTile`. | Used by COG, GeoZarr, and OpenEO |
| F.1 | Raster tile texture filtering | Additive | Apps displaying tile images with sharp cell boundaries | Set the tile source's `sampling` option to `nearest`. The default is `linear`. | Used by the JupyterGIS raster GeoPackage adapter |
| C.5, C.8, D.3 | Image overlays, hillshade, and streamed vector tiles | Additive | Existing layer order calls | Image overlays and hillshade use the imagery slot. Vector tiles use their geometry family slot. | Implemented locally |
| E.5 | GPU density heatmap | Additive | Hosts that opt into a density layer | Call `loadHeatmap`. The layer uses the existing point slot in the render order and keeps the public `LayerType` union intact. | Verified in Chrome WebGPU and JupyterGIS |
| C.4, C.7, C.10, D.1, D.2 | Build profiles for archive and streaming sources | Additive | Apps that opt into advanced sources | ESM and CJS load readers lazily. One worker serves all vector tile layers. It bundles the SDK build's copy of `autk-core`, `proj4`, `earcut`, and `gl-matrix`, which can differ from the application's installed dependencies. Application-defined CRS registrations use the main thread. Lean UMD excludes the optional readers and worker. See the D.5 build sizes. | Verified locally |
| A.1, A.10 | Autark loads when selected in JupyterGIS | Additive | JupyterGIS users choosing Autark or opening a document saved with it | The registration can load before the SDK. Selecting Autark resolves installed capabilities. The pinned rc.3 runtime opens XYZ and constant GeoJSON, and reports unsupported sources and styles. | Verified in linked and pinned builds |
| E.1 | Geometry editor | Additive | Hosts that opt into drawing and vertex editing | Use `GeometryEditor` with geographic GeoJSON | Native and JupyterGIS workflows verified locally |
| F.1 | Feature store baseline tiles | Additive | Hosts with a streamed baseline and editable overlay | Use `setVectorTileFeatureOverrides` for live edits and pending deletes. XYZ tile sources can opt into same-origin credentials. | Verified in Chrome WebGPU and JupyterGIS with versioned tile fixtures |
| F.1 | Extruded GeoJSON styles | Additive | Hosts styling extruded polygons and JupyterGIS documents saved with Deck.gl GeoJSON | Building layers accept per-feature color and opacity. Existing building defaults apply when no feature style is set. | Verified in Chrome WebGPU and JupyterGIS |
| F.1 | SDK capability flags | Additive | Hosts that support multiple Autark SDK versions | JupyterGIS checks `AutkMap.supportsBuildingFeatureStyle` and `AutkMap.supportsRasterTileSampling` before enabling the corresponding support. | Verified with linked and rc.3 browser tests |
| F.2 | Parquet and GeoParquet import | Additive | Hosts importing Parquet into DuckDB | Use `loadParquet` and export spatial tables with `getLayer` | Verified locally |
| E.3 | Standalone geometry highlight | Additive | Hosts highlighting a feature outside the layer tree | The overlay is temporary and independent of named selections, picking, and document layers. | Verified locally |
| E.4 | Mercator CRS changes | Additive | JupyterGIS users switching between the supported projections | The host reloads the map in the selected projection and keeps its geographic view. | Verified locally |
| E.6 | Point clusters | Additive | Map users grouping point datasets | Use `PointClusterLayer` and resolve picks with `getMembers` or `getMemberIndices`. Use `setSelection` to retain source member highlighting across regrouping. | Verified in Chrome WebGPU and JupyterGIS |
| E.2 | Flat-map clipping | Additive | Hosts that enable layer comparison | API bounds are normalized to the canvas and persist across resize. Terrain views use the full layer footprints. | Verified locally |
| B.3 | Per-feature styles on replacement collections | Behavior change | Callers of `updateCollection` using feature-indexed style arrays | Supply `UpdateCollectionOptions.featureStyle` for the new feature order. Layer-level style and thematic configuration carry forward. | Verified locally |
| C.5 | Image overlay registration and size checks | Behavior change | Images whose rows represent latitude or whose four corners form a skewed quadrilateral | Sample a geographic grid before reprojecting so the four corners stay exact and rows follow the source coordinates. Reject textures exceeding the GPU size limit with a layer error. | Verified locally |

Downstream code to check before each release that includes a behavior change: the gallery and use cases in this repository, autk-grammar, pyautark, Curio, UrbanTrace 2.0 and the tile2net viewer.

- [ ] Each pull request states its class in its description.
- [ ] Each behavior change has a release note and a test that pins the old default.
- [ ] No breaking change, including union widening that fails the consumer compile, is merged for a minor release.

## Verification

For every Autark item, before checking it off:

- `make verify` (lint, typecheck, build, Vitest, package validation).
- The relevant `.webgpu.ts` cases, run explicitly with the browser runner (`autk-compute/test/run-webgpu.mjs`). Vitest collects only `*.test.ts`, so `make verify` does not run them.
- New public methods and events exported from `autk-map/src/index.ts`, and the umbrella `autk` package checked.

For adapter and JupyterGIS items: the host browser tests, using the renderer-neutral readiness helpers of A.1.

The milestone boxes record implementation and verification. Complete the gallery examples for user-visible features under [documentation and gallery coverage](#documentation-and-gallery-coverage).

Baseline recorded in the review: the tile-layer, layer-order, map-lifecycle-races and tile-view unit suites passed, 75 tests.

The gallery examples are [vector symbology](gallery/src/autk-map/vector-symbology.html), [raster bands](gallery/src/autk-map/raster-bands.html), [GeoZarr](gallery/src/autk-map/geozarr.html), and [vector tiles](gallery/src/autk-map/vector-tiles.html).

### Review follow-up

The fixes in [critique-jupytergis.md](critique-jupytergis.md) cover terrain surfaces and zoom, bundle loading and public API compatibility, OpenLayers styling parity, label and picking updates, original-resolution COG Identify, and streamed vector tiles in JupyterGIS. The three older WebGPU test failures were fixed by updating selectors and readiness checks against the current controls.

Autark passed `make verify` with 1,935 unit tests and three skips. All 16 map WebGPU suites passed, including terrain surface visibility and label replacement. The six installed npm packages passed the consumer type checks under Bundler, Node16, and NodeNext resolution, along with CommonJS, ESM, and UMD browser and runtime checks. The optional GeoZarr codecs load after startup and have a dedicated size limit because they embed WebAssembly.

JupyterGIS passed 282 Jest tests with open-handle detection and 23 linked browser cases. The linked tests cover all three story segments, geolocation, COG Identify at full resolution, vector tile Identify, renderer switching and recovery, and zoom-dependent styling in the France document. Changing the renderer with a direct shared option update preserves the view scale when switching to and from MapLibre.

The four isolated rc.3 browser checks use the exact npm package. They verify an XYZ document switching to Autark and back, the France document's constant GeoJSON fill, fallback without WebGPU with the saved preference preserved, and an unsupported vector-tile row that makes no tile requests. The linked build exercises the new capabilities. Project files that use the new renderer ID need a JupyterGIS version with the registration schema.

The Curio input check ran the existing CSS zoom helper with Curio's pinned SDK and the `supportsCssScaledCanvas` capability path with the new SDK. Both panned the same distance at 50% scale and recovered after off-canvas release. Downstream Curio code needs the capability check when it upgrades.

The pyautark widget rendered its standalone GeoJSON example with both full and lean single-file Autark 5 bundles. The isolated check mapped the old autk-grammar `DEFAULT_WORKSPACE_COORDINATE_FORMAT` import to `DEFAULT_WORKSPACE_CRS` and supplied `sourceCrs` for the existing example's `coordinateFormat`. The widget was about 678 kB gzip with the full build and 599 kB gzip with optional tile readers excluded. The unmodified downstream checkout still needs the Autark 5 CRS migration.

The browser COG source uses HTTP range reads. Its per-layer cancellation aborts outstanding requests and drops its cached samples when removed. GeoTIFF.js only needs a `close()` call for local file-backed readers.

### Follow-up to the second review

- [x] Preserve numeric-string category labels and the rc.3 category ordering for explicit categorical palettes. Pin formatting and mixed values in the thematic tests.
- [x] Match OpenLayers when point rules omit the radius and when a graduated scale receives a present null or an absent property. Compare OpenLayers defaults, polygon outline widths, and the stops passed to the GPU path.
- [x] Verify rendered zoom limits, lazy label-module loading, glyph placement along a curve, and CSS symbol sizing across two terrain overlay resolutions in Chrome WebGPU.
- [x] Keep raster tile error events flowing through the same throttle as vector tiles. Test north–south hillshade seams, COG overview tolerance, and continued events after the console warning cap.
- [x] Verify MVT decoding with a generated Tippecanoe tile and JupyterGIS Identify with a byte-range PMTiles archive through the layer's zoom range.
- [x] Convert zoom once when several views receive the same shared renderer change. Keep an explicitly supplied destination zoom.
- [x] Check marker-enabled geolocation and story map flags in Jest. Reproduce the exact published SDK smoke suite using the [JupyterGIS runner](.cache/jupytergis-prototype/ui-tests/AUTARK-PUBLISHED.md).
- [ ] Agree upstream on renderer IDs for files opened in older JupyterGIS versions before updating the release pin.

Initial E and F verification covers transient highlight creation and clearing in WebGPU, the JupyterGIS highlight callback, and document-relative shapefile, GeoPackage, and GeoParquet loading. The GeoPackage and GeoParquet fixtures also exercise picking after reprojection into the map view.

Autark `make verify` passed 1,941 tests with three skips, and all 17 map WebGPU suites passed. JupyterGIS passed 289 Jest tests with open-handle detection, 27 linked Playwright cases, and all four cases in the reproducible rc.3 smoke suite.

### Code-quality follow-up and layer swipe

- [x] End the network timeout when vector tile bytes arrive. Decode uses the worker's watchdog, and normal panning drops stale jobs without restarting the shared worker.
- [x] Accept numeric strings in native numeric feature scales. Keep literal category labels and OpenLayers' rules for inferring breaks.
- [x] Apply authored stroke alpha consistently and let per-feature polygon widths override a zero layer width. Outline-only polygons are picked on visible edges.
- [x] Keep terrain view zoom and resolution in CSS pixels at DPR 1 and 2. Reproject image rows along their geographic grid and reject over-limit textures before allocation.
- [x] Clear the old per-feature arrays when replacing a feature collection. Existing layer styling stays in place, and callers can pass replacement arrays together with the data.
- [x] Verify flat swipe through the JupyterGIS divider and native WebGPU picking. Terrain views hide the comparison control and retain the document setting.

Autark passed 1,950 tests with three skips for the E and F work. The previous 17 map WebGPU suites and the new geometry editor and clustering suites passed. JupyterGIS passed 289 Jest tests and the focused browser cases for inline GeoJSON editing, the Mercator projection round trip, polygon records, STAC imagery, and the existing vector formats and COG Identify. The published rc.3 type check passed.

After the antimeridian fix, `make verify` passed 1,953 Autark tests with three skips. The raster WebGPU suite passed both COG and GeoZarr drawing and Identify on each side of the antimeridian.

The remaining performance, interoperability, and implementation questions are tracked in [critique-jupytergis.md](critique-jupytergis.md).

### Latest local renderer checks

Autark `make verify` passed 1,955 tests with three skips and validated the installed packages. JupyterGIS passed 289 Jest tests and three focused linked Chrome cases for OpenEO, raster GeoPackage, and Deck.gl GeoJSON. The GeoPackage case verified that every Autark chooser row was green. All four published rc.3 smoke cases passed. OpenEO used a fixture for a saved service URL, and raster GeoPackage used a document-relative file.

After the critique fixes, Autark `make verify` passed 1,959 tests with three skips and validated all packages. All 20 Autark WebGPU suites passed. JupyterGIS passed 289 base Jest tests, 23 schema Jest tests, 13 linked Chrome regression cases, and four published rc.3 smoke cases. A local Python test checked fold failure and retry. Live PostGIS and TiPG verification remains open.

After the shared raster and transaction fixes, Autark `make verify` passed 1,977 tests with three skips and validated all packages. The raster WebGPU suite and all three focused JupyterGIS raster browser cases passed. The standalone vector tile lesson picked a feature with the local SDK and showed the compatibility message with its pinned rc.3 SDK.

### Documentation and gallery coverage

The gallery covers vector symbology (S05), raster bands (B04), GeoZarr (B05), and vector tiles (D07). Both tutorial copies cover the camera API, COG and other streaming formats, vector tiles, and GeoParquet.

- [ ] **Gallery: raster sources [Autark]**. One page with a source picker for WMS, COG streaming, PMTiles raster, hillshade, and image overlays.
- [ ] **Gallery: map tools [Autark]**. The geometry editor, `setGeometryHighlight`, and layer swipe (`setLayerClips`).
- [ ] **Gallery: point aggregation [Autark]**. `PointClusterLayer` and the GPU `loadHeatmap` side by side. Retitle or describe the existing `heatmap-vis` entry, which builds a raster through `autk-db`, so the two heatmaps are not confused.
- [ ] **Gallery: camera and events [Autark]**. A small embedding demo with `flyTo`, `getBounds`, `queryFeatures`, `setNavigationEnabled`, and the `MapRuntimeEvent` events.
- [ ] **Gallery: point markers [Autark]**. Markers from an `ImageBitmap`, unless they fit into the vector symbology page.
- [ ] **Gallery: Parquet [Autark]**. Load a small GeoParquet file through `loadParquet` and draw it.
- [x] **Reference layout [Autark]**. Group the [map reference](autk-map/REFERENCE.md) by topic, with the API summary at the end. Link from the [database reference](autk-db/REFERENCE.md#parquet-and-geoparquet) to the GeoParquet example.
- [x] **Workspace tutorial [Autark]**. Add a camera flight, COG Identify, vector tile selection, and a GeoParquet import. Chrome verified the three chapters and checked the output of all four new cells. [Map tutorials](tutorial/map.html#streaming) · [GeoParquet tutorial](tutorial/db.html#geoparquet)
- [x] **Standalone tutorial lessons [Autark]**. Add the same lessons to `ctsilva/autark-tutorial` and show a compatibility message when the bundled SDK lacks an API. The formats, database, and map checks passed against the bundled rc.3 SDK.
- [ ] **Standalone tutorial SDK upgrade [Autark]**. Update the published SDK pin and regenerate the vendor bundle when the release contains the new APIs. Run `npm run check` and exercise the COG example on a server with byte-range support.

## Open decisions

- [x] **Release.** Decided 2026-12-05: milestone A goes into 5.1.0. Nothing here is held for 5.0.0.
- [x] **`init()` on failure.** Decided in review: keeps resolving in 5.1.0.
- [x] **JupyterGIS branch.** The adapter lives on `ctsilva/jupytergis:autark-renderer`. A.1 records the local worktree.
- [ ] **Upstream owner** for registration and fallback (A.10).
- [x] **Pointer and context-menu default** (A.4). Let both DOM events propagate. Keep the browser menu suppressed over the canvas.
- [x] **Extent when the horizon is visible** (A.5). Keep the saved extent and omit the awareness update when a corner ray misses the reference plane.
- [x] **Terrain in the 5.1.0 camera API** (A.5). Verify and support flat-map camera behavior for this release. Terrain camera verification follows in milestone E.
- [x] **Credit strip placement** (A.9). Keep the Autark strip at the lower left on wide views. Move it to the top on narrow views to avoid the layer panel.
- [ ] **Releases for milestones B to F.**
- [x] **Rules with different predicates** (B.4). Resolve each feature's channels from the matching rules.
- [x] **Text technique** (B.7). Camera-aligned 2D canvas with screen-space collision checks.
- [x] **Zero exaggeration** (C.9). Deactivate the terrain layer.
- [x] **Where COG streaming lives** (C.7). Use the existing tile scheduler in `autk-map`.
- [x] **Dependencies** for vector tiles (D.1) and GeoZarr (C.10).
- [x] **Dependency** for clustering (E.6). Use the existing point and label layers with a screen-space grid.
- [x] **CRS changes** (E.4). Rebuild the adapter for the two supported Mercator projections.
- [ ] **Styled vector basemaps** (F.3).
- [ ] **One tutorial.** Decide with Marcos whether to merge `tutorial/` in this repository with the standalone `ctsilva/autark-tutorial`. Track updates to both copies until then.
- [x] **Autark development branch.** Autark implementation work uses `jupytergis`.

## Beyond the renderer

- [ ] **An Autark layer type for JupyterGIS** whose parameters are an UrbanSpec fragment, with a pyautark call to add it to a JupyterGIS document. Depends on JupyterGIS letting plugins register layer types.
- [ ] **autk-grammar and pyautark**. Expose the new styling (milestone B) and sources (C, D) in UrbanSpec. Autark now supports per-feature size, extrusion height, and border width. The current pyautark exporter drops the `size` and `height` encodings and `style.strokeWidth`. It already translates constant `style.size` to `pointSize`.

The shared write-up for the GeoJupyter team is `autark-jupytergis.md` in the OSCUR planning notes.
