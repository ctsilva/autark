# Preserve building footprints when extrusion height is unknown or zero

**Proposed behavior.** Loading a ground-level building polygon with an absent, null, or zero height draws its filled footprint. A click can identify the building, its courtyard stays open, and a height lookup still returns the value supplied by the source. This is a change to the default geometry produced by Autark Core, shared by Autark Map and Autark Compute.

## Why a building disappeared

The source polygon answers “where is the building?” Height answers a different question about its vertical extent. The previous triangulator required the top to be strictly above the base before it emitted any triangles. A zero-height building and a building with no height both retained a component entry, but neither had a surface to draw or pick. An entire layer of such buildings could fail to load with an empty mesh.

The historical Niterói collection contains 160,585 buildings. Exactly 839 have an explicit JSON null height and 219 have a numeric zero. All 1,058 are typed as polygons and lack an alternative height or floor count. Three null-height records (one-based source rows 160356, 160357 and 160367) contain `coordinates: []`. The remaining 836 null-height and 219 zero-height records have drawable geometry, for a total of 1,055 recovered buildings. The existing synthetic-height option checks for the *presence* of height keys, so it recovers none of them. The earlier 1,000–100,000-building comparison fixtures deliberately selected finite positive heights. They remain useful for performance history, but cannot show this loss of coverage. [Pinned Niterói source](https://github.com/urban-toolkit/autark/blob/c6eff6abc890ddb6aa2da8a31b0811e4815f58b6/gallery/public/data/nit_buildings.geojson)

We also exercised deck.gl 9.4.1 in Chrome with the comparison adapter’s filled, extruded, pickable GeoJsonLayer and `getElevation: f => f.properties.height`. Missing, null, and zero each produced GPU elevation zero and returned the correct building when picked. A positive control extruded upward. A negative control passed through as a negative elevation. Autark retains its own OSM part and height-range rules. The deck.gl documentation gives 1,000 as its default when the caller omits the elevation accessor. [GeoJsonLayer elevation accessor](https://deck.gl/docs/api-reference/layers/geojson-layer#getelevation)

![Three real WebGPU views. Only the raised building appeared before the change. All three now appear, and selecting the unknown-height footprint highlights the ring around its courtyard.](building-footprints-webgpu.png)

The images show the same three geometries from above. The 2 m square is the positive control. The center polygon has a null height and an interior ring. The right square has a reported height of zero. The panels use the visible color buffer from the native test scene. Its picking buffer is checked independently.

## Height and geometry rules

| Input | Result |
| --- | --- |
| Positive height, or a supported level count | Use the existing extrusion, roof shape and raised-floor geometry. A null height allows the next populated height or level tag to supply a value. One level is 3.4 m. |
| Ground-level Polygon or MultiPolygon with missing, null or zero height | Emit one upward-facing triangulated surface per nondegenerate polygon at local Z = 0. An explicit zero takes precedence over a level count. Ignore roof-shape tags for a footprint. |
| Polygon with an interior ring or multiple disjoint polygon parts | Pass the original rings to the flat-roof triangulator. Holes stay open. All pieces of a feature share the same component and ID. |
| LineString or MultiLineString building part | Preserve supported line-ring extrusion for a valid height. A line without a vertical extent contributes no filled area. |
| Raised base at or above the top, negative top below ground-level base, nonfinite top or base | Skip the unusable part. A valid below-ground base and higher top can still define an extrusion. |
| `loadConfig.buildingsZeroHeight: true` | Preserve the legacy optional synthetic extrusion for untagged parts. Explicit null and zero on a ground-level polygon produce a footprint. Applications can omit this option for deterministic geometry. |

Attributes resolve per part after inheritance and overrides. The renderer uses the geometry height internally and leaves the original feature properties available to the application. Consequently an “unknown” tooltip can coexist with a visible ground-level polygon. Component indexes and GeoJSON IDs retain their original order, including when an earlier part was skipped. Applications that previously relied on height to select a subset can apply that rule when constructing their layer.

## Why one filled surface

The footprint uses the existing flat-roof triangulation, position/index representation, shaders, terrain sampling, selection colors and picking IDs. A rectangular footprint requires four vertices and two triangles. A rectangular extrusion in the explicit mesh path requires twenty vertices and ten triangles. Building walls of zero area would increase buffer size and vertex work without adding visible area. Fabricating a height would introduce a vertical measurement the dataset cannot support, change occlusion, and make repeated views vary if it is random.

The full map and compute paths receive the same mesh. A ground-level footprint participates in the existing depth rules. An overlying building or other occluder can cover it, and the layer’s ordinary visibility and thematic styling still apply. The change adds no extra layer, draw pass, visual offset or duplicated feature identifier.

## Earlier full-city measurements

We ran six alternating pairs per row, 36 fresh Chrome processes in total, on an Apple M5 with macOS 27.2.1, Chrome 158.0.8127.108, Node 26.13.1 and WebGPU. The renderer used a 960 × 640 device-pixel canvas at DPR 1. Both checkouts received the same source order and projected coordinates. “Positive only” includes every positive-height building in this city. That control holds the rendered workload constant. [All individual observations](building-footprints-benchmark.json)

| Change and scene | Median startup before → after | Median paired difference (range) | Median orbit p95 before → after |
| --- | ---: | ---: | ---: |
| Footprint fix alone, all 160,585 input records | 937.9 → 915.6 ms | −17.9 ms (−167.6 to +9.6) | 16.7 → 16.7 ms |
| Footprint fix alone, 159,527 positive heights | 913.8 → 922.1 ms | +22.2 ms (−85.5 to +68.7) | 16.7 → 16.7 ms |
| Separate prototype, instanced walls off → on, all records | 708.4 → 401.7 ms | −314.4 ms (−330.2 to −284.9) | 16.7 → 16.7 ms |

With the footprint fix alone, every full-city run produced surfaces for 160,582 buildings. The explicit mesh grew from 5,915,235 to 5,920,112 vertices and from 3,231,548 to 3,234,314 triangles. The additional 1,055 buildings cost **4,877 vertices and 2,766 triangles**. The positive-only control produced identical geometry counts before and after. Both standalone startup comparisons had paired differences in both directions. These samples support the coverage improvement and show the size of the extra geometry. They do not establish a small change in startup speed.

The timer starts after data fetch, JSON decoding, projection and bounds calculation. It includes map initialization, building triangulation, thematic loading, camera fitting, drawing and settling through WebGPU queue completion. The orbit metric is the p95 of 120 animation-frame intervals after 30 warmup frames on a fixed camera path. The runner uses locally served Vite modules, fresh Chrome processes and an existing OS file cache. It does not control CPU temperature, measure isolated GPU draw durations, calibrate a release threshold or time picking. Earlier published benchmark values used different datasets and harnesses.

## Building optimizations proposed for default use

The default proposal includes the footprint behavior and three changes to building and vector-layer buffers.

1. **Fill thematic arrays directly.** The layer already has the vertex range for each component. Filling that range in the final value and validity arrays removes two temporary typed arrays per component, including allocations for features with many vertices.
2. **Upload geometry once during initialization.** Loading the initial thematic values before constructing the visible and picking pipelines avoids an extra upload. Later recolors update just the value and validity buffers. Replacing geometry still updates the two pipelines.
3. **Upload changed selection ranges.** The CPU records changed blocks of 256 vertices. Sparse edits merge adjacent blocks into writes to the visible highlight buffer. Dense changes, excessive fragmentation and hover transitions use the full-buffer path.

In the earlier 100,000-building benchmark, these three changes reduced median startup from 619.6 to 497.8 ms over ten fresh-browser comparison trials per build. The paired median saving was 126.7 ms and exceeded the 73.0 ms identical-build noise threshold. Large startup uploads (writes of at least 1 MiB) fell from 530.45 to 265.22 MiB. Median bytes uploaded per overview pick fell from 14,433,260 to 1,244 in the benchmark’s clear-and-pick sequence. Seven reference views matched pixel for pixel. End-to-end picking latency remained within the measured noise band. [Buffer and selection regression tests](../autk-map/test/building-layer.test.ts)

### Comparison of the review versions

All three variants received the full mixed city. Six blocks used every ordering of the three variants once, with a fresh Chrome process per observation. The footprint-only control uses the earlier explicit mesh implementation. The default and opt-in versions correspond to the two review worktrees. The timer and orbit protocol are described above. [18 individual observations](building-review-benchmark.json)

| Configuration | Median first frame | Median orbit p95 |
| --- | ---: | ---: |
| Footprint fix alone | 904.6 ms | 16.7 ms |
| Default buffer changes plus footprints | 704.4 ms | 16.7 ms |
| Default changes plus opt-in walls | 388.2 ms | 16.7 ms |

The default buffer changes saved a paired median of 193.9 ms (observed range 167.4–291.4 ms). Enabling wall instancing saved a paired median of 321.1 ms (observed range 302.5–359.6 ms). Every run drew 160,582 buildings, including all 1,055 recovered footprints. The three empty geometries retained their source positions. These are single-machine results. A matched orbit interval near the display refresh period can mask differences in GPU work.

## Opt-in wall instancing

Review wall instancing separately. We tested a companion to the earlier opt-in prototype, with the buffer preparation and sparse-selection improvements present in both variants. It keeps eligible positive buildings instanced alongside flat or empty records. Roof indexes cover every drawable footprint. Both visible and picking passes submit walls only for consecutive runs of raised vertices. The full city uses 1,187,924 stored roof vertices and 1,183,047 wall instances. The GPU still draws two triangles per wall. Switching on instancing lowered median first-frame time by 43% in that experiment.

Source order matters to that implementation. Niterói contains 1,004 runs of raised buildings, resulting in 1,004 wall draw commands per active wall pass. Alternating flat and raised records could produce many more. That workload and picking latency deserve profiling before making the prototype a default. Sharing roof buffers between visible and picking passes is a further independent experiment with different GPU resource-lifetime implications.

## Review and reproduction

The core tests cover part overrides, null properties, height aliases, explicit and optional synthetic heights, invalid ranges, line rings, disjoint polygons, source immutability and courtyard area. The map/compute parity test compares the actual mesh arrays. The native WebGPU test loads a raised building, a null-height polygon with a courtyard and a zero-height building through the public map API. It checks color coverage and exact picking IDs at predetermined pixels, tests the courtyard miss and verifies the selected footprint’s color. [Core tests](../autk-core/test/triangulator-buildings.test.ts) · [Map and compute parity](../autk-compute/test/render-layer-parity.test.ts) · [WebGPU pixel test](../autk-map/test/render-order.webgpu.ts)

From the Autark root, use the Node version in `.nvmrc` and a WebGPU-enabled Chrome installation.

```sh
make verify
node autk-compute/test/run-webgpu.mjs /autk-map/test/render-order.webgpu.ts
mkdir -p .cache
git show c6eff6abc890ddb6aa2da8a31b0811e4815f58b6:gallery/public/data/nit_buildings.geojson > .cache/nit-buildings.geojson
shasum -a 256 .cache/nit-buildings.geojson
node autk-compute/test/run-webgpu.mjs '/autk-map/test/building-footprints.bench.ts?scene=mixed'
node autk-compute/test/run-webgpu.mjs '/autk-map/test/building-footprints.bench.ts?scene=mixed&walls=on'
node autk-compute/test/run-webgpu.mjs '/autk-map/test/building-footprints.bench.ts?scene=positive'
```

The source SHA-256 is `75e3561174e1c6a6e1047634eef47684086f7dc647aaf24c95650e25702680e5`. For a paired before/after comparison, prepare a second checkout of `ac7dfb70c861d8e26d044de74a91a8990fd26f09` with the same dependencies, benchmark module and fixture. Run one process per checkout and scene per pair, reversing the order each pair. Inspect the input, drawn, null-height, and zero-height counts before comparing times. [Browser benchmark](../autk-map/test/building-footprints.bench.ts)
