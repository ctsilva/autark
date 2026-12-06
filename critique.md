# Review of the Autark–JupyterGIS renderer plan

**Make opening a real JupyterGIS document the first milestone.** Today a separately installed adapter has no way to register itself with the JupyterGIS checkout. Completing all of Phase 1 could improve Autark's embedding API and still leave users unable to select Autark. Start with a host integration that opens one EPSG:3857 document containing XYZ imagery and GeoJSON. Use that integration to decide which new Autark APIs belong in 5.1.0. The capability matrix remains useful for planning later releases.

This review compares [PLAN.md](PLAN.md) and Autark at `30fd1750` with the local JupyterGIS checkout at `11900652`. The JupyterGIS links identify that revision.

## What blocks the first adapter

**1. Give renderer registration and fallback an upstream owner.** The plan acknowledges the registry proposal in “Outside this repository,” but Milestone A depends on it. The document schema admits only `openlayers` and `maplibre` and generates both TypeScript and Python types. The factory throws on any other ID, the renderer dialog enumerates a static table, and the status bar looks up the saved ID in that table. The existing `mapFeaturesRegistry` records the active adapter's flags for a model. It cannot construct an adapter. On a renderer switch, MainView destroys the old adapter before awaiting the new one. A failed initialization has no automatic recovery there. [Schema][renderer-schema] · [Type generation][typegen] · [Factory][factory] · [Feature registry][registry] · [Renderer dialog][dialog] · [Status bar][status] · [Remount][remount]

Prototype against the existing factory on a JupyterGIS development branch while the external registration API is designed. For an independently installable release, JupyterGIS needs to discover the provider, persist its ID, display its capabilities, and recover when a collaborator opens the document without the extension or WebGPU. Fallback should be local to that viewer so one machine's GPU failure cannot change the renderer saved for everyone. In Autark, keep the current resolving behavior on unavailable WebGPU for 5.1.0. Derive readiness from successful renderer setup. The map currently sets its own initialization flag after awaiting a renderer that can resolve on failure, so exposing that flag directly would give the host a false success. [Host initialization][mount] · [Autark initialization](autk-map/src/map.ts#L764) · [Device acquisition](autk-map/src/renderer.ts#L262)

**2. Specify what the adapter must do even with most capabilities disabled.** The flags cover source and layer types, five tools, three symbology features, and a vector-tile source-layer requirement. Identify, highlight, cursor readout, and collaborator pointers have no individual switches. MainView calls adapter methods for coordinate conversion, zoom controls, presentation, draw state, and cleanup. MapLibre supplies a no-op draw tool when drawing is disabled. Add a short contract for each required method identifying its implementation or its behavior when unsupported. For embedded input, include the host context menu. Autark suppresses the canvas `contextmenu` event separately from pointer-down, and JupyterGIS expects the original event and a map coordinate. [Capability definition][flags] · [Adapter methods and callbacks][contract] · [MapLibre draw tool][noop] · [Host callbacks][mount] · [Autark input](autk-map/src/events-mouse.ts#L153)

**3. Make capability claims precise enough for the renderer chooser.** A PMTiles raster archive and an XYZ template are both `RasterSource`. The bundled PMTiles example contains one of each. Marking that source type supported in A makes both pass the host's type check, even though archive support is scheduled for C. A styled GeoJSON layer presents the same problem when its grammar exceeds the first release. Add parameter-level validation that supplies a reason for skipping a layer, ideally shared by the chooser and the adapter. A mixed document should still draw supported siblings, finish loading, and preserve skipped layers for a switch back. Even XYZ needs a translation step. JupyterGIS substitutes named URL parameters and can send headers through its proxy, while Autark requires a nonempty provider credit and a supported tile template. [Support checks][checks] · [PMTiles document][pmtiles-example] · [Template substitution][template] · [Host proxy][proxy] · [Autark tile validation](autk-map/src/tile-source.ts#L70) · [Renderer-switch test][switch-test]

## Changes to the Autark work items

### Camera and collaboration (1.4)

Specify coordinate spaces at the adapter boundary. JupyterGIS saves geographic center, compass bearing in degrees, and an extent in the view CRS. The built-in adapters even publish different awareness coordinates. MapLibre uses longitude and latitude while OpenLayers uses projected view coordinates. Autark's `setView` uses a 256-pixel zoom convention, while MapLibre's scale calculation uses 512. An Autark-only round trip can pass with the wrong geographic extent. Compare a landmark's CSS-pixel position and the visible extent across a save, reopen, and renderer switch. Define what to publish when the horizon makes the extent unavailable. Test following another view without echoing its movements back. [OpenLayers view events][ol-view] · [MapLibre view events and scale][ml-view] · [Autark view setup](autk-map/src/map.ts#L267)

### Identify (1.5)

MapLibre identifies within the selected document layer, searches a five-CSS-pixel tolerance, deduplicates style and tile hits, and publishes attributes and highlights. Give the adapter a side-effect-free query plus a mapping back to the source feature, including features without IDs. Exercise a thin line and overlapping features. A single ordinary ID-buffer sample holds only the winning fragment. Packing a layer ID into it cannot recover every covered feature. Defer an all-map hit API until its result semantics and cost are justified. [Identify implementation][identify] · [Autark readback and selection](autk-map/src/map-picking.ts#L180)

### Source edits and load state (1.6–1.7)

MainView sends separate source, layer, and flattened tree updates, some without awaiting earlier calls. Keep a mapping from each source to all dependent document layers and from each document layer to its Autark layers. Resolve relative paths through the host, pass the input CRS explicitly, and split mixed GeoJSON geometry families while preserving original feature identity. Autark's inference rejects empty and mixed collections. Test an empty source becoming populated and an old fetch completing after a replacement or deletion. Report layer insertion, completion of an add attempt, and source-data errors separately. A hidden or skipped layer may never draw a first frame, yet the host must finish its initial load. [Layer changes][layer-changes] · [Source changes][source-changes] · [Loading callbacks][mount] · [File resolution][files] · [Geometry inference](autk-map/src/map.ts#L2134)

### Existing behavior (1.8 and 3.1)

Tile opacity, visibility, and explicit ordering already have implementations. The WebGPU fixture checks pixels with a tile above a vector overlay and with default order restored. It exercises EPSG:3857 and EPSG:3395, and the gallery offers both. Keep the proposed two-tile sandwich as a host ordering test. Also resolve the UI question now. `showUi: false` hides optional controls, while initialization still builds the Autark and provider credit strip. Decide where it fits alongside host controls. Address initial layout as well as subsequent resizes. `setView` requires a positive canvas height, so opening the map in a hidden tab can fail before its first resize. [Tile pixels and order](autk-map/test/tiles.webgpu.ts#L141) · [Visibility tests](autk-map/test/tile-layer.test.ts#L420) · [Gallery CRS choice](gallery/src/autk-map/standalone-geographic-geojson-vis.ts#L33) · [Credit strip](autk-map/src/map-ui.ts#L187) · [Initial viewport check](autk-map/src/tile-view.ts#L18)

### Style translation (2.1 and 2.5)

Section 2.1 assumes the document stores the class breaks. Explicit stops are optional. JupyterGIS also stores classification recipes, then computes breaks or enumerates categories from the feature values. Let the adapter resolve recipes and pass the results to Autark. Recompute them on source edits. A single skipped-feature mask per geometry layer also cannot express two rules that style different channels under different predicates. Test rule-level and layer-level conditions, missing values, and a recipe with no manual stops. [Grammar conversion][recipes] · [Stop resolution][stops] · [Rule and layer predicates][rules]

### Stories and terrain (A, 2.7 and 3.10)

Treat these as separate acceptance tests. A story segment can preserve omitted pitch and bearing and temporarily override layer styles or opacity. The bundled story uses marker sources, scheduled for B. For terrain, Autark already accepts positive `verticalScale`, while JupyterGIS permits exaggeration zero. The work is mapping visibility, replacement, zero exaggeration, and camera behavior. Enable each capability after its document works through switching and playback or terrain updates. [Story schema][story-schema] · [Story fixture][story-example] · [Terrain schema][terrain-schema] · [Autark terrain setup](autk-map/src/map.ts#L1749)

## Dependencies beyond 5.1.0

- **Raster display and sampling have different data requirements.** Section 3.2's image-returning hook can display precolored tiles. JupyterGIS's OpenEO path also consumes numeric bands, and its GeoTIFF identify path reads band values directly from the COG. Specify an optional raw-sample path, with source CRS and no-data handling. This lets raster identify proceed before GPU color expressions and avoids trying to reconstruct original values from displayed colors. [OpenEO tile handling][openeo] · [COG identify][raster-identify]
- **Budget for document semantics in Phase 6.** The MapLibre capability table marks GeoPackage vector, GeoParquet, and feature stores unsupported. The reusable conversion code is in the host file loaders and the OpenLayers path. Feature stores also track a baseline version across folds and visibly mark pending deletes. Test an edit, a pending delete, and a fold that refreshes the baseline before claiming parity. [Built-in capabilities][flags] · [Format loaders][formats] · [Feature-store layer group][store-group] · [Versioned tile URL][store-url]
- **Fix two conflicts in the plan itself.** Phase D consumes explicit stops from 2.1 and the loading hook from 3.2. Those interfaces must be agreed before B, C, and D can proceed independently. The compatibility register also recognizes that widening public unions can break downstream exhaustive TypeScript switches, then prescribes only a release note. Apply the plan's own minor-release rule to those consumers. Compile a consumer with an exhaustive switch before choosing a separate opt-in type or a major release. [Order](PLAN.md#order) · [Compatibility register](PLAN.md#compatibility-register)

## Proposed 5.1.0 release test

1. **Open and switch.** Adapt JupyterGIS's France example, which combines an XYZ basemap and a document-relative GeoJSON file. Use a constant polygon fill for the first test and deterministic local tiles. Keep the original classified fill as a follow-up styling test. Open the fixture through JupyterLab, select Autark, verify geographic alignment, change opacity and layer order, then save and reopen. Switch back and check the same view and document layer IDs. [France example][france]
2. **Edit and interact.** Share the source across two layers, replace its geometry, and verify that both update. Identify a feature and inspect its original attributes. Hide and reveal the tab, resize its parent, and close one of two maps while a load is pending. Check that the surviving map still receives input and the destroyed one emits no late callbacks.
3. **Exercise failure and recovery.** Open a document with one unsupported source and one working layer. Verify the reason appears against the right layer and the loading indicator clears. Repeat with WebGPU unavailable on open and with device loss after initialization. Check the effective renderer, visible data, and saved renderer preference independently. [Host error assertions][switch-test]

Run these checks in JupyterGIS alongside Autark's unit and GPU tests. Its existing browser helpers wait on OpenLayers-specific events, so add renderer-neutral readiness assertions for the host tests. Autark's `make verify` runs Vitest and package validation, but its Vitest configuration collects `*.test.ts`. Run the relevant `.webgpu.ts` cases explicitly with the existing browser runner. For this review, the tile-layer, layer-order, map-lifecycle-races, and tile-view unit suites passed, **75 tests total**. The host scenarios above are proposed acceptance tests. [JupyterGIS browser helpers][ui-helpers] · [Autark verification](Makefile#L45) · [Vitest configuration](vitest.config.mjs) · [GPU runner](autk-compute/test/run-webgpu.mjs)

[typegen]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/package.json#L36-L37
[template]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/openlayers/openlayersAdapter.ts#L3400-L3423
[proxy]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/shared/proxy.ts#L105-L165
[renderer-schema]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/src/schema/project/jgis.json#L269-L274
[factory]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mapAdapter.ts#L198-L218
[registry]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mapFeaturesRegistry.ts#L6-L26
[dialog]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/features/map-renderer/mapRendererDialog.tsx#L12-L43
[status]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/workspace/statusbar/StatusBar.tsx#L97-L101
[remount]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mainView.tsx#L1113-L1167
[mount]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mainView.tsx#L459-L608
[flags]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mapAdapterFeatures.ts#L11-L123
[contract]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mapAdapter.ts#L66-L192
[noop]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/maplibre/maplibreAdapter.ts#L160-L166
[checks]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mapAdapterFeatures.ts#L125-L151
[pmtiles-example]: https://github.com/geojupyter/jupytergis/blob/11900652/examples/pmtiles-raster.jGIS
[switch-test]: https://github.com/geojupyter/jupytergis/blob/11900652/ui-tests/tests/layer-error.spec.ts#L60-L112
[ol-view]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/openlayers/openlayersAdapter.ts#L500-L582
[ml-view]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/maplibre/maplibreAdapter.ts#L289-L434
[identify]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/maplibre/maplibreAdapter.ts#L1217-L1300
[layer-changes]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mainView.tsx#L1206-L1257
[source-changes]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/mainView.tsx#L1337-L1361
[files]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/tools.ts#L838-L870
[recipes]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/src/grammar/grammarConversions.ts#L99-L207
[stops]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/openlayers/grammarToOLStyle.ts#L661-L726
[rules]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/src/schema/project/symbology.json#L484-L543
[story-schema]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/src/schema/project/layers/storySegmentLayer.json
[story-example]: https://github.com/geojupyter/jupytergis/blob/11900652/examples/story_map.jGIS
[terrain-schema]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/src/schema/project/layers/terrainLayer.json
[openeo]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/maplibre/openEOProtocol.ts#L41-L83
[raster-identify]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/maplibre/maplibreAdapter.ts#L1303-L1367
[formats]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/tools.ts#L775-L868
[store-group]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/base/src/mainview/adapters/openlayers/openlayersAdapter.ts#L1661-L1704
[store-url]: https://github.com/geojupyter/jupytergis/blob/11900652/packages/schema/src/featureStores.ts#L108-L124
[france]: https://github.com/geojupyter/jupytergis/blob/11900652/examples/maplibre/geojson.jGIS
[ui-helpers]: https://github.com/geojupyter/jupytergis/blob/11900652/ui-tests/tests/utils/map.ts#L100-L146
