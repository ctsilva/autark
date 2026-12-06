# Review of the Autark integration in JupyterGIS

This review covers Autark's `jupytergis` branch and the JupyterGIS fork's `autark-renderer` branch, checked out locally at `.cache/jupytergis-prototype`. It keeps the open findings from the A–D code-quality audit and adds findings from the first E and F work. Paths under `autk-map/src` refer to Autark. [JupyterGIS fork branch](https://github.com/ctsilva/jupytergis/tree/autark-renderer) · [Implementation and verification plan](PLAN.md)

## What to address next

First, from the second code review (below):

- Decide R1. An existing app that sets `opacity: 0` can no longer pick the layer.
- Fix E3, where clusters rebuild the whole layer on almost every zoom frame.

The local profiles put COG requests and decoding first, followed by sharing vector tile fetches across geometry layers. Measure those changes before restructuring shared GPU pipelines.

Layer swipe is implemented in the flat renderer. Terrain composites rendered overlays into one texture before projecting the height field. A screen rectangle cannot be applied to an individual terrain-composited layer at that stage. The adapter limits the comparison tool to flat views and retains the saved comparison setting.

## Release and interoperability

- **Renderer IDs in older JupyterGIS.** The current schema accepts a registered renderer name and can fall back if that renderer is unavailable. Older clients validate the name against an enum and may reject a file saved with `autark`. Upstream needs to decide the file compatibility contract before release.
- **Published SDK.** JupyterGIS still pins `@urban-toolkit/autk-map@5.0.0-rc.3`. A reproducible [rc.3 browser smoke runner](.cache/jupytergis-prototype/ui-tests/AUTARK-PUBLISHED.md) covers the installed release. The new capabilities need a published SDK containing them and a clean-install check against the new pin.
- **The shared vector tile worker has its own compiled dependencies.** The bundle includes `autk-core`, `proj4`, `earcut`, and `gl-matrix`. This is documented in the compatibility register. Application-defined CRS registrations still use the main-thread decode path. Recheck worker provenance if the package build changes its dependency resolution.

## Raster performance

| Finding | Evidence and next work |
| --- | --- |
| Q1. Raster warping has three implementations | COG, GeoZarr, and raw GPU band packing separately convert each Mercator pixel into source coordinates. Share level selection, window construction, and warp logic while retaining each format's block reader. Compare results at chunk boundaries, no-data edges, and projected limits before optimizing. |
| Q10. COG decoding repeats work and runs on the main thread | `cog-tile-source.ts` calls `readRasters` without a decode pool. Neighboring XYZ windows can decode the same TIFF block. Test a compatible worker pool and bounded cache of decoded blocks keyed by image level, block, and sample layout. GeoZarr decoding should be measured separately. |
| Q11. Reprojection calls proj4 for each output pixel | `cog-tile-source.ts`, `geozarr-tile-source.ts`, and `raster-color-style.ts` allocate through the transform per output cell. A coarse transform grid is promising. Bound the source-pixel interpolation error against exact sampling near seams, poles, and non-affine projections before enabling it. |
| Q12. Files with sparse overviews can decode expensive low-zoom windows | A large base image with few overviews can force many base-resolution block reads for one XYZ tile. Estimate the cost before scheduling a tile and report what resolution the source can afford to serve. A default minimum zoom alone could make regional imagery disappear in a broad view. |
| Q17. Raw-band retention is expensive | Raw `Float32Array` bands consume the 64 MiB custom tile budget. RGB bitmaps are also prepared when GPU coloring uses only original samples. Measure the retained bytes and avoid preparing unused display buffers or bands where Identify semantics permit. |
| Q18. Chunk and DEM caches repeat work | GeoZarr and hillshade have separate small caches. Check concurrent read deduplication, band scheduling, and neighborhood demand before adjusting capacities. Hillshade can retain neighbor edges if a full neighbor tile is only needed for its border samples. |
| Q26 follow-up. Image overlays have no mipmaps | Oversized textures now fail before allocation. Test mip generation and minified image quality separately, including texture memory and image-alpha edges. |

Lower-priority raster costs include reconstructing a converter for repeated bounds reprojection and drawing one scanline at a time in the EPSG:4326 WMS warp.

## Local pan profile

The WebGPU runner moved a 900 × 700 canvas through 110 camera updates in Chrome on arm64 macOS. The COG used the repository's Niterói elevation raster in EPSG:3395, converted to DEFLATE with 256-pixel blocks and four overviews. The Manhattan vector workload used one XYZ endpoint for 8,167 roads, 38 districts, and 38 centers. Both ran twice against a local HTTP server. Median frame intervals were 16.7 ms in each run.

| Workload | p95 frame interval | p95 CPU render time | Peak estimated retained tile data | Fetch attempts / distinct requests |
| --- | ---: | ---: | ---: | ---: |
| Niterói COG, zoom 14 | 33.4–66.7 ms | 10.4–18.5 ms | 34.0 MiB | 394 / 159 |
| Manhattan MVT, zoom 13 | 16.7–16.8 ms | 0.7–1.1 ms | 9.2 MiB | 54 / 18 |

Frame interval includes browser scheduling. CPU render time covers frame submission. COG memory estimates include cached textures and raw bands, and MVT estimates cover cached mesh buffers. Request counts include startup and record fetch attempts by URL and byte range. Browser caching may serve some attempts without a transfer. The [local profiling harness](.cache/jgis-raster-profile/profile.ts) records the exact camera paths.

## Vector tile performance

| Finding | Evidence and next work |
| --- | --- |
| Q13. Each tile creates a full child render layer | `layer-vector-tiles.ts` builds GPU pipelines when a tile arrives. Share pipelines per compatible render layout, keeping geometry buffers and bind groups per tile. Measure main-thread stalls and GPU memory with several mixed-geometry layers. |
| Q14. The single worker and tile scheduler limit throughput | Decode still occupies a TileStore concurrency slot after the download completes. Separate decode backpressure from download concurrency, then measure whether a small worker pool improves latency enough to justify its memory and startup cost. |
| Q15. Geometry families refetch and reparse the same source tile | Each layer has a tile loading path. A byte cache keyed by source, request parameters, and tile could deduplicate concurrent network reads. Compare this with decoding several families from one parse before choosing a shared cache contract. |
| Q16. Picking uses a readback per candidate tile | `layer-vector-tiles.ts` already culls polygons using the ground footprint of the query window. Verify that this footprint covers wide polygon outlines, then extend conservative culling to points and lines using their rendered widths. An ID-offset pass could consolidate GPU readback if the remaining tile count warrants it. |

Other measured-memory candidates include tile geometry retained in multiple forms, estimates that omit some retained buffers, copies into the worker, and PMTiles readers keyed by source objects. Measure these with the pipeline work so removing one copy does not move its cost into a different layer or cache.

## Rendering and data correctness

| Finding | Next work |
| --- | --- |
| Q27. Long-range pans reduce local vertex precision | Streamed vertices are stored as float32 relative to one fixed origin. Establish a visible error threshold at high zoom after a long pan before choosing per-tile origins or periodic rebasing. |
| Flight across the antimeridian | The current longitude interpolation takes the long way from 179° to −179°. A shorter geographic interpolation also needs a review of Mercator world wrapping to avoid a visible camera jump at the seam. |
| Camera lifecycle at the horizon and after resize | Check what zoom ranges should do when the view center ray misses the ground. Resize currently emits a view change without a settle event. Verify the host's save and awareness behavior before changing event cadence. |
| Curved labels at the screen edge | A path with a vertex behind the camera is dropped, and a long line's midpoint can sit outside the visible segment. Clip/project visible line segments before laying out glyphs. |
| Tile edge and source-layer diagnostics | A line exactly on a tile edge can be duplicated. A misspelled source-layer name may draw nothing without a diagnostic. Use an edge-ownership rule shared across tiles and distinguish a missing source layer from a legitimately empty tile. |

## Consolidation and maintenance

- **Q2, stops.** Vector and raster paths duplicate color-stop sampling in TypeScript and WGSL. Standardize the GPU stop layout and shader lookup after comparing transparent stops, step boundaries, and explicit fallback colors across both paths.
- **Q3, property paths.** Thematic, feature style, label, and MVT property lookup disagree on nested paths and literal dotted keys. Define the public precedence and test common authored data before consolidating the lookups.
- **Q5, projection.** Labels and map APIs project independently and differ in depth checks. Share camera projection math once each caller's clipping contract is explicit.
- **Q6–Q7, small helpers.** Share byte-budget caching where ownership is the same. URLs, post-abort bitmap cleanup, CSS color parsing, and resolution calculations also have small copies. Consolidate only when errors and ownership semantics agree.
- **Q19, labels.** Static text metrics and repeat layout are candidates for caching. Include font readiness, zoom, viewport, layer order, masks, and clips in invalidation tests. Decide whether larger labels should get priority over input order within one layer.
- **Q20, feature-style buffers.** Drawing and picking can duplicate per-vertex attributes. Share buffers where their layouts agree, then assess feature-indexed storage separately.
- **Building wireframes.** Edge deduplication builds string keys for both endpoints. Measure its allocation cost before changing the key representation.
- **Map controller size.** The map owns view flights, render orchestration, labels, tile status, and feature queries. Extract cohesive state and lifecycle boundaries after correctness is pinned. The view controller is the strongest candidate; avoid extracting pass-through methods solely to reduce line count.

The existing GeoTIFF and PMTiles readers, tile scheduler, and Autark triangulators should remain the basis of this work. The MVT wide-ID reader, request cancellation around shared PMTiles metadata, and zero-alpha color parsing each preserve behavior that a direct helper replacement can lose.

## Second code review: E, F.2, and the A–D fixes

Reviewed 2026-12-06 by three read-only reviewers:

- Autark E code: `geometry-editor.ts`, `geometry-highlight.ts`, `point-cluster-layer.ts` and the layer swipe clips.
- autk-db `load-parquet.ts`.
- The fixes made to Q4, Q8, Q9 and Q21–Q26.

E.5 (heatmap) was not reviewed because it was still being written. Items marked [Verified] were confirmed at the cited lines. The rest come from the reviewers.

**Overall:**

- **Layer swipe and highlighting reuse existing code.** Swipe uses `setScissorRect` rather than shader code in each pipeline, and it applies consistently to pixels, SSAO, picking, labels and raster Identify. Highlighting reuses the autk-core triangulators and the existing layer classes.
- **`loadParquet` reuses the repository's SQL quoting and `loadVectorTable`,** and leaves WKB decoding to DuckDB.
- **None of the A–D fixes is broken,** but they introduced one behavior change for existing users (R1).
- **The geometry editor duplicates parts of `RegionDrawer`**, including double-click handling (E2).

### Regressions and gaps from the A–D fixes

| # | Finding | Where | Sev |
| --- | --- | --- | --- |
| R1 | **A layer with `opacity: 0` is no longer pickable** [Verified]. rc.3 had no opacity check in polygon picking. Polygon, sprite and polyline picking now all skip a layer whose `opacity` is 0, which breaks the "invisible but clickable" pattern in existing apps. This came from the Q22 fix. Either base picking only on the new `fillOpacity`, `strokeOpacity` and per-feature values, or add a behavior-change row to the register. | `pipeline-triangle-picking.ts:478`, `sprite-picking.frag.wgsl:10`, polyline picking | Med |
| R2 | **A cancelled slow decode now holds the single worker** until it finishes or hits the 30 s timeout. Newly visible tiles wait behind it while the loader's 8 slots stay occupied. The Q9 fix traded worker restarts for this stall. Terminate the worker when a cancelled job is active and other jobs are waiting, or give cancelled jobs a short deadline. Q14's worker pool would also soften this. | `vector-tile-decoder.ts:33-41` | Med |
| R3 | **An image overlay that crosses the antimeridian is drawn mirrored across the globe.** For example, corners at 170° and −170° pass the convexity check, which looks only at the sign, and are interpolated across 340°. Longitudes above 180 are rejected, so such an image can't be expressed at all. Check winding, or unwrap longitudes. | `layer-image-overlay.ts:25-44, 58-85` | Med |
| R4 | **Polylines fall back to `fillOpacity` when `strokeOpacity` is unset,** described as legacy behavior. `fillOpacity` didn't exist in rc.3, so there is no legacy to keep. Remove the fallback so lines follow the stroke rule. | `pipeline-polyline.ts:179-183` | Low |
| R5 | **Plain JavaScript callers can hide a border by accident.** A `strokeColor` without `alpha` writes NaN. | border pipeline | Low |
| R6 | **The numeric branch still uses `Number()`.** As a result, `""`, whitespace and `true` count as valid numbers, and `null` becomes 0 for a color map with no `type`. Feature styles treat the same values as missing. This predates the work, but it is the same rule Q4 meant to unify. | `map.ts:1541-1579` | Low |

### Milestone E

| # | Finding | Where | Category | Sev |
| --- | --- | --- | --- | --- |
| E2 | **A double-click adds a duplicate vertex** [Verified]. The vertex is skipped only if it is bit-identical to the last one, then `dblclick` finishes the shape. Lines and polygons end with a zero-length edge, and Point mode emits two `draw` events. `RegionDrawer` already uses a 4 px tolerance. | `geometry-editor.ts:215-216` | correctness | Med |
| E3 | **Every change in cluster membership rebuilds the whole layer** [Verified]. Each change calls `updateCollection`, which brings new buffers and pipelines, a label update, and DOM refreshes of the legend and layer list. Wheel zoom, `flyTo` and pitched pans change membership almost every frame. Re-cluster at quantized zoom steps or on `VIEW_SETTLED`, and update styles in place. | `point-cluster-layer.ts:106-118`; `map.ts:1201-1248` | efficiency | High |
| E4 | **Clustering and snapping project each point on every update.** Each `lonLatToScreen` call does a layout read (`getBoundingClientRect`) and a proj4 call. With 100,000 points that means 100,000 of each per frame. The editor's snapping does the same on each pointer move. Project once when the data is set, then use the view-projection matrix per frame. | `point-cluster-layer.ts:125-128`; `geometry-editor.ts:146-152` | efficiency | Med |
| E5 | **Re-clustering drops the cluster selection without an event.** A cluster's feature `id` is its first member's index, so after regrouping the same id names a different cluster. Map the selection by member, or emit a cleared event and document that IDs last only until the next re-cluster. | `point-cluster-layer.ts:115, 171` | correctness | Med |
| E6 | **The drawing half of `GeometryEditor` duplicates `RegionDrawer`'s polygon tool.** Both have an SVG overlay, wheel forwarding, closing on the first vertex, Enter and Escape handling, and screen-to-geographic conversion. They have already drifted apart: the editor lacks the double-click tolerance (E2), terrain edge subdivision (its preview cuts through hills), and the editable-target guard. With both active, `RegionDrawer`'s document-level Escape also cancels the editor's draft. Extract a shared base, or build `RegionDrawer`'s polygon tool on the editor. | `geometry-editor.ts:43-70, 254-261` vs `region-drawer.ts:98-125, 333-353` | duplication | Med |
| E7 | **The editor rebuilds every handle element** on each view change and pointer move. It also removes the handle under the pointer. Reuse the elements, and coalesce redraws per frame as `RegionDrawer` does. | `geometry-editor.ts:281-299` | efficiency | Low-Med |
| E8 | **The map can't be panned while a drawing tool is active,** so a shape can't be drawn past the edge of the view. | `geometry-editor.ts:135, 208` | UX | Low-Med |

Lower-severity items:

- `setGeometryHighlight` compiles new pipelines on every call, so it should not be driven from hover.
- Highlighting repeats the overlay building in `getSelectionOverlayLayers` (`map.ts:880-947`).
- The `screenToLonLat` docstring says terrain is not followed, but the code raycasts the terrain.
- Drawn rings are not rewound to the RFC 7946 orientation.
- The conversion from normalized clip to pixels is written three times.

PLAN.md decided on a screen grid for clustering, so a library such as supercluster was not considered. The grid search is O(n·k), and centroids are computed safely across the antimeridian.

### F.2 `loadParquet`

| # | Finding | Where | Sev |
| --- | --- | --- | --- |
| P3 | **Invalid `geo` metadata blocks every import,** including tabular imports and imports that pass explicit overrides, because validation runs first. | `load-parquet.ts:107` | Low |
| P4 | **`vectorFamily` duplicates autk-core's `mapGeometryTypeToLayerType` and disagrees with it.** Core maps `GeometryCollection` to polygons, while Parquet throws. Normalize the type names and call the core helper. | `load-parquet.ts:124-134` vs `autk-core/src/utils-layer.ts:48` | Low |
| P5 | **Only `crs.id` is read.** A PROJJSON `ids` array, or a BoundCRS, fails even when the CRS is registered. | `load-parquet.ts:115-117` | Low |

Two more small items:

- URL inputs are downloaded whole into JavaScript; DuckDB's HTTP range reads would avoid that.
- `Uint8Array.from` copies through the iterator path; `slice()` is faster.

A URL input still lacks an integration test.

## Milestones E and F

- **E.5, density heatmaps.** Implement GPU kernel accumulation and gradient mapping. Verify radius, blur, and weights on a known fixture before profiling a larger dataset.
- **E.6, cluster integration.** The native layer can resolve picked symbols to source features. Wire document settings and member Identify into JupyterGIS, then measure camera updates with a larger point collection.
- **F.1, editable feature stores.** Verify the baseline, pending deletes, and folds before enabling this source. Polygon record support covers flat geometry, and STAC renders one supported raster asset per item. Broader parity would include extruded polygon records and STAC items with several display assets.
- **F.3, styled vector basemaps.** Decide whether these are in scope once pipeline reuse and shared tile decoding have been measured.
