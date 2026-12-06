# Review of the Autark integration in JupyterGIS

This review covers Autark's `jupytergis` branch and the JupyterGIS fork's `autark-renderer` branch, checked out locally at `.cache/jupytergis-prototype`. It records the remaining findings and the fixes verified in the local development builds. Paths under `autk-map/src` refer to Autark. [JupyterGIS fork branch](https://github.com/ctsilva/jupytergis/tree/autark-renderer) · [Implementation and verification plan](PLAN.md)

## What to address next

Verify feature-store folding against live PostGIS and TiPG. The local failure and retry test now checks that pending edits survive a failed write and that a successful fold preserves a newer edit.

Compare shared vector tile decoding and GPU pipelines using the revised network baseline. The COG block cache and shared vector requests already reduced fetch attempts in the local pan profile.

Layer swipe works in the flat renderer. Terrain composites overlays into one texture before projecting the height field, so individual overlays still need a separate clipping path.

## Release and interoperability

- **Renderer IDs in older JupyterGIS.** The current schema accepts a registered renderer name and can fall back if that renderer is unavailable. Older clients validate the name against an enum and may reject a file saved with `autark`. Upstream needs to decide the file compatibility contract before release.
- **Published SDK.** JupyterGIS still pins `@urban-toolkit/autk-map@5.0.0-rc.3`. A reproducible [rc.3 browser smoke runner](.cache/jupytergis-prototype/ui-tests/AUTARK-PUBLISHED.md) covers the installed release. The new capabilities need a published SDK containing them and a clean-install check against the new pin.
- **The shared vector tile worker has its own compiled dependencies.** The bundle includes `autk-core`, `proj4`, `earcut`, and `gl-matrix`. This is documented in the compatibility register. Application-defined CRS registrations still use the main-thread decode path. Recheck worker provenance if the package build changes its dependency resolution.

## Raster performance

| Finding | Evidence and next work |
| --- | --- |
| Q1. Raster readers retain separate level and window selection | COG, GeoZarr, and GPU band upload now share pixel-center projection. Each source still chooses levels and builds read windows independently. Compare their storage and sampling rules before sharing more code. |
| Q10. TIFF decoding runs on the main thread | A bounded decoded-block cache shares work between adjacent tile requests. Measure a worker pool separately against the new baseline. |
| Q11. Nonseparable raster transforms run per pixel | Geographic and Mercator sources project each axis once. General CRS transforms still run per pixel to preserve the source-pixel choice. Any approximation needs a measured error bound at seams, high latitudes, and nonlinear projections. |
| Q17. Retaining raw bands uses the tile cache budget | GPU-styled COG, GeoZarr, and OpenEO tiles skip bitmap preparation. Raw samples remain available for Identify. Measure retained bytes before changing which bands remain cached. |
| Q26 follow-up. Image overlays have no mipmaps | Oversized textures fail before allocation. Test minified imagery and alpha edges before adopting mip generation. |

COG reports expensive reads when a selected overview requires many TIFF blocks. COG, GeoZarr, and hillshade use bounded caches that share in-flight reads. Repeated WMS projection setup and its scanline warp remain lower-priority costs.

## Local pan profile

The WebGPU runner moved a 900 × 700 canvas through 110 camera updates in Chrome on arm64 macOS. The COG used the repository's Niterói elevation raster in EPSG:3395, converted to DEFLATE with 256-pixel blocks and four overviews. The Manhattan vector workload used one XYZ endpoint for 8,167 roads, 38 districts, and 38 centers. Both ran twice against a local HTTP server. Median frame intervals were 16.7 ms in each run.

| Workload | p95 frame interval | p95 CPU render time | Peak estimated retained tile data | Fetch attempts / distinct requests |
| --- | ---: | ---: | ---: | ---: |
| Niterói COG, zoom 14 | 33.4–66.7 ms | 10.4–18.5 ms | 34.0 MiB | 394 / 159 |
| Manhattan MVT, zoom 13 | 16.7–16.8 ms | 0.7–1.1 ms | 9.2 MiB | 54 / 18 |

Frame interval includes browser scheduling. CPU render time covers frame submission. COG memory estimates include cached textures and raw bands, and MVT estimates cover cached mesh buffers. Request counts include startup and record fetch attempts by URL and byte range. Browser caching may serve some attempts without a transfer. The [local profiling harness](.cache/jgis-raster-profile/profile.ts) records the exact camera paths.

The same two runs after the cache changes measured 159 COG fetch attempts and 18 MVT fetch attempts, matching the distinct request counts. COG p95 frame time was 16.7 ms in both runs, with 1.6–1.7 ms p95 CPU render time. MVT p95 frame time was 16.7 ms in both runs, with 0.5–0.7 ms p95 CPU render time. These are local measurements for the same camera paths and datasets.

## Vector tile performance

| Finding | Evidence and next work |
| --- | --- |
| Q13. Each tile creates a full child render layer | `layer-vector-tiles.ts` builds GPU pipelines when a tile arrives. Share pipelines per compatible render layout, keeping geometry buffers and bind groups per tile. Measure main-thread stalls and GPU memory with several mixed-geometry layers. |
| Q14. The single worker and tile scheduler limit throughput | Decode still occupies a TileStore concurrency slot after the download completes. Separate decode backpressure from download concurrency, then measure whether a small worker pool improves latency enough to justify its memory and startup cost. |
| Q15. Geometry families parse the same source tile independently | Matching in-flight reads share a request, keyed by URL, headers, credentials, and archive tile address where applicable. Measure shared parsing separately from the triangulation each family needs. |
| Q16. Picking uses a readback per candidate tile | `layer-vector-tiles.ts` already culls polygons using the ground footprint of the query window. The candidate footprint includes symbol and stroke extents for polygons, points, and lines. An ID-offset pass could consolidate GPU readbacks if the remaining candidate count warrants it. |

Other measured-memory candidates include tile geometry retained in multiple forms, estimates that omit some retained buffers, copies into the worker, and PMTiles readers keyed by source objects. Measure these with the pipeline work so removing one copy does not move its cost into a different layer or cache.

## Rendering and data correctness

| Finding | Next work |
| --- | --- |
| Q27. Long-range pans reduce local vertex precision | Streamed vertices are stored as float32 relative to one fixed origin. Establish a visible error threshold at high zoom after a long pan before choosing per-tile origins or periodic rebasing. |
| Flight across the antimeridian | The current longitude interpolation takes the long way from 179° to −179°. A shorter geographic interpolation also needs a review of Mercator world wrapping to avoid a visible camera jump at the seam. |
| Camera lifecycle at the horizon and after resize | Check what zoom ranges should do when the view center ray misses the ground. Resize currently emits a view change without a settle event. Verify the host's save and awareness behavior before changing event cadence. |
| Tile source-layer diagnostics | A misspelled source-layer name may draw nothing. Distinguish a missing source layer from a legitimately empty tile. |

Curved labels lay out glyphs along the visible path, and neighboring vector tiles use a half-open edge rule for lines on a shared boundary.

## Consolidation and maintenance

- **Q2, stops.** Vector and raster paths duplicate color-stop sampling in TypeScript and WGSL. Standardize the GPU stop layout and shader lookup after comparing transparent stops, step boundaries, and explicit fallback colors across both paths.
- **Q6–Q7, small helpers.** Raster readers and vector tile fetches share cache and cancellation code. URL validation, bitmap cleanup, CSS color parsing, and clip conversion still have small copies.
- **Q19, labels.** Static text metrics and repeat layout are candidates for caching. Include font readiness, zoom, viewport, layer order, masks, and clips in invalidation tests. Decide whether larger labels should get priority over input order within one layer.
- **Q20, feature-style buffers.** Drawing and picking can duplicate per-vertex attributes. Share buffers where their layouts agree, then assess feature-indexed storage separately.
- **Building wireframes.** Geometry updates invalidate cached wireframes and creases consider all adjoining faces. Measure endpoint-key allocation before changing the key representation.
- **Map controller size.** The map owns view flights, render orchestration, labels, tile status, and feature queries. Extract cohesive state and lifecycle boundaries after correctness is pinned. The view controller is the strongest candidate; avoid extracting pass-through methods solely to reduce line count.

The existing GeoTIFF and PMTiles readers, tile scheduler, and Autark triangulators should remain the basis of this work. The MVT wide-ID reader, request cancellation around shared PMTiles metadata, and zero-alpha color parsing each preserve behavior that a direct helper replacement can lose.

## Second code review: E, F.2, and the A–D fixes

Reviewed 2026-12-06 by three read-only reviewers:

- Autark E code: `geometry-editor.ts`, `geometry-highlight.ts`, `point-cluster-layer.ts` and the layer swipe clips.
- autk-db `load-parquet.ts`.
- The fixes made to Q4, Q8, Q9 and Q21–Q26.

Layer swipe reuses the flat renderer's scissor control for display, SSAO, picking, labels, and raster Identify. Highlighting reuses the core triangulators and layer classes. `loadParquet` reuses the database's SQL quoting and `loadVectorTable` and uses DuckDB to decode WKB.

### Regressions and gaps from the A–D fixes

| Finding | Resolution |
| --- | --- |
| R1. Zero-opacity layers stopped receiving picks | Restored rc.3 behavior for overall layer opacity. Explicit fill, stroke, and per-feature opacity still apply. Chrome checks pickability for points, lines, and polygons at zero layer opacity. |
| R2. Canceled vector decoding held the worker for up to 30 seconds | A canceled decode has 250 ms to finish. The worker is restarted after that grace period so pending requests can proceed. |
| R3. Antimeridian image overlays wrapped across the world | Image triangles are clipped into the two world edges while retaining continuous texture coordinates. |
| R4–R6. Stroke opacity and thematic values | Polylines use stroke opacity, omitted stroke alpha defaults to one, and numeric thematics reject blanks, booleans, and missing values. Authored property lookups prefer literal keys while fully qualified feature paths retain their existing meaning. |

### Milestone E

Drawing and editing now share wheel handling, key guards, and terrain path projection with the region tool. The editor suppresses the second click of a double-click, orients committed polygon rings, uses its configured hit distance, reuses handles, and coalesces redraws. Holding Space lets the user pan during a draft. Clustering and snapping cache workspace coordinates and read the viewport once per projection batch.

Heatmaps reuse their density texture when the camera, viewport, and origin stay the same. Their style APIs report an unsupported operation directly, and a rebuilt pipeline releases its old resources. Numeric weight strings are accepted. Missing weights keep the default of one. Clusters validate sizes and keep unprojectable points as singletons until they can be regrouped. Editing a cluster whose map layer was replaced reports the replacement.

Retained drawing work includes highlight pipeline reuse and the overlapping selection-overlay code.

### F.2 `loadParquet`

Malformed GeoParquet metadata permits a plain tabular import and spatial imports with explicit overrides. Spatial columns without metadata require a supplied CRS. Authority IDs include alternate IDs and the source CRS in a BoundCRS. Layer-family mapping uses the core helper, and an empty untyped spatial table requires `layerType`. URL import and Buffer ownership are covered by regression tests. URL inputs are still downloaded before registration with DuckDB.

## Third review: F.1 and the remaining chooser entries (2026-12-06)

Single-band OpenEO ramps shade original bands on the GPU. Styles that require the full grammar continue through the CPU compiler. Image tiles are still read back to provide Identify values.

The TypeScript and Python model readers both retain existing feature-store overlays during a shared-session reload. Invalid vector tile override IDs now fail with a layer error. The compatibility register lists the two public feature detection flags.

## Documentation pass findings (2026-12-06)

PMTiles archive requests abort when their last reader leaves. Nonoverlapping archive zoom limits are permanent errors, and error messages identify both ESM and CJS support. Hillshade handles zero sun elevation, GeoZarr refreshes chunk recency, and building wireframes re-evaluate changed geometry. Text font shorthand combines with explicit size and family. Curved labels use the visible depth and viewport interval. D9 was a false finding: a layer loaded from an empty collection sets no origin, so `updateCollection` keeps its origin reset for a failed replacement.

Heatmaps may load before a map origin exists and draw after it is established. Vector-tile selection compares IDs as strings to match numeric MVT IDs with authored string keys. Both behaviors remain documented.

## Milestones E and F

- **E.5, density heatmap scaling.** Chrome readback verifies weights, radius, blur, and ramps. Profile large point collections and high-resolution canvases to measure how point count, kernel size, and density texture size affect frame time.
- **E.6, cluster styling.** JupyterGIS applies the document radius and constant circle styles and exposes cluster members in Identify. Conditional styles, data-driven mappings, and authored cluster labels still need support for aggregate fields.
- **F.1, live feature store folds.** The adapter was verified with versioned tile fixtures and simulated fold notifications. The fold service keeps the shared overlay until writing succeeds. The local test covers failure, retry, and a newer edit. Run the same workflow with live PostGIS and TiPG before release.
- **F.1, other formats.** Polygon record support covers flat geometry, and STAC renders one supported raster asset per item. Broader parity would include extruded polygon records and STAC items with several display assets.
- **F.3, styled vector basemaps.** Decide whether these are in scope once pipeline reuse and shared tile decoding have been measured.
