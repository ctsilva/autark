# `@urban-toolkit/autk-map` — Technical Reference

Detailed API contracts, behavior notes, and edge cases for `@urban-toolkit/autk-map`. For installation, quick start, and full documentation, see [README.md](README.md) and [autarkjs.org](https://autarkjs.org/).

## Camera and events

### Workspace CRS, input CRS, and view

The map and `AutkDb` share the default workspace CRS, **EPSG:3395**. Existing collections
are assumed to already use that projected CRS; coordinates are never guessed. To choose
a different workspace CRS, use `new AutkMap(canvas, { crs: 'EPSG:32618' })`.
Any horizontal CRS understood by Proj4js can be used: register additional definitions before
creating the map. There is no fixed CRS whitelist. Terrain needs projected linear coordinates
rather than angular degrees; elevation meters are converted to the workspace's linear units.

`setView()` positions the camera independently of loading data. Its center is always WGS84,
with named latitude/longitude fields, and zoom uses a 256-pixel Web Mercator reference tile.
On an empty map it establishes the projected origin. Subsequent calls preserve that origin.
Pass `projection: 'orthographic'` or `projection: 'perspective'` to select a mode.
Omitting `projection` preserves the current navigable mode (initially perspective).
The optional `bearing` is clockwise from grid north. The optional `pitch` tilts
the camera away from straight down. Both angles use degrees and default to zero.
`getView()` reads the current geographic pose. `getBounds()` returns the visible
reference-plane extent in the workspace CRS, or `null` when a corner misses the plane.
`getResolution()` reports projected units per CSS pixel at the center.
When a canvas has zero layout size, `setView()` remembers the requested view
and applies it when the canvas becomes visible. Resizing the canvas keeps the
center and geographic zoom of a view established with `setView()`.

`await map.flyTo(view, { duration: 300 })` animates the view and resolves when it
lands or is interrupted. Listen for `MapRuntimeEvent.VIEW_CHANGE` during movement and
`MapRuntimeEvent.VIEW_SETTLED` when it ends. Both events carry a `source` of `'user'`
or `'api'`. Embedded hosts can call `setNavigationEnabled(false)` to stop
dragging, scrolling, and keyboard resets while still moving the map with the API.
The canvas captures active drags, and pointer-down and context-menu events reach
the host through normal DOM propagation.

Wheel and pinch zoom-in stop downward camera movement one workspace unit above
the highest loaded terrain elevation, or above `z = 0` on a flat map. A distant
peak can therefore limit close-ups in lower areas. The perspective near plane
moves inward near this floor; zoom-out, pan, and scripted camera moves are not constrained by it.
Alternatively, load finite datasets and call `fitBounds()` before `draw()`.

```ts
map.setView({ center: { latitude: 40.7831, longitude: -73.9712 }, zoom: 12 });
map.loadCollection('neighborhoods', {
  collection: geographicGeojson,
  sourceCrs: 'EPSG:4326', // GeoJSON order: [longitude, latitude]
});
map.loadTiles('imagery', { source: TILE_SOURCES.esriWorldImagery });
map.loadTerrain({ source: TERRAIN_TILE_SOURCES.awsTerrarium });
map.draw();
```

Optional `sourceCrs` accepts a name known to Proj4js, a PROJ string, or WKT. Reprojection
happens in `autk-core` before origin selection and triangulation, without modifying the
input. Geometry, properties, IDs, and Z values are preserved; declared bounds are recomputed.
For additional named input projections, register their definitions once:

```ts
import { registerCrs } from '@urban-toolkit/autk-core';

registerCrs('MY:UTM23S', '+proj=utm +zone=23 +south +datum=WGS84 +units=m +no_defs');
map.loadCollection('roads', { collection: utmRoads, sourceCrs: 'MY:UTM23S', type: 'roads' });
```

Input and target CRSs can both be projected. Not every EPSG definition is bundled; unknown
CRSs and invalid transformations throw before changing the map. This is horizontal vector
reprojection, not vertical-datum conversion, geometry densification, or raster resampling.
Normalized raster collections and prebuilt local-space meshes must already use the workspace
coordinate system. Use `AutkDb` to prepare raster inputs.

The first collection, `setView()`, imagery, or terrain establishes the shared origin;
subsequent layers use that origin. The workspace CRS itself is fixed by the map constructor. Use `setView({ center, zoom })` before loading imagery or streamed terrain on an empty map.

Gallery: `gallery/src/autk-map/standalone-geographic-geojson-vis.html` loads the existing
longitude/latitude Manhattan neighborhood dataset without `AutkDb` or manual reprojection.

### Pointer events

`MapEvent.CLICK` replaces the former selection event without changing the double-click
gesture. `MapEvent.HOVER` uses the same `{ layerId, selection, source }` payload: one feature
index on a hit or `[]` on clear. `source` is `pointer` for pointer movement and `api` for
`setHover`; listeners that mirror pointer hover should ignore `api` echoes. Hover leaves the click selection intact. Configure
its target with `map.updateRenderInfo(layerId, { isHover: true })`. Click and hover can
be different layers, each exclusive. Set `isHover: false` to stop tracking pointer hover. Optional `map.setTooltip(layerId, id => 'Feature ' + id)` tooltips appear
only when that layer is hovered. Pass `null` to remove the tooltip without
turning off hover. Strings display as text.
Use `map.style.setHighlightColor()` and `map.style.setHoverColor()` to configure the
selection and hover colors. Hover temporarily takes precedence on the hovered feature.
The layer menu cycles through Interaction only, Hover, Click, and Hover + Click.

For named region selections, pass `selectionColor: '#126a82'` to the `AutkMap`
constructor to use one color for drawing previews and automatically created selections.
Omit it to retain the rotating palette. An explicit color passed to
`createNamedSelection(name, color)` overrides this default.

Click and hover reuse the same offscreen feature-ID image while targeting the same vector layer and view. Camera, geometry, visible feature, or picking size changes refresh the image. In flat on-demand mode, a pointer-only pick does not redraw the visible scene; a changed highlight still triggers a redraw. Terrain mode reuses the ID image when its elevation, surface, and overlay are unchanged, but still prepares the visible terrain frame.

Pointer interactions work when the canvas or an ancestor is translated or
uniformly scaled with CSS (positive scale). Rotation, skew, mirroring, and 3D
transforms are outside this support.

### On-demand rendering

`map.draw()` now renders once and then only when something changes. Camera navigation and
`CameraMotion` animations, resize, layer loads/updates/removals, style setters, highlighting,
picking and terrain updates request frames automatically. Changes made before the next frame
are grouped into one redraw. GPU readbacks can request a follow-up frame, for example to show
a picking highlight or updated terrain bounds. An idle map does not keep scheduling frames.

```ts
map.draw();                         // on demand (default)
map.draw({ onDemand: true });       // explicit on demand
map.draw(30);                       // continuous, 30 fps (existing behavior)
map.draw({ fps: 30 });              // continuous, 30 fps
map.draw({ onDemand: false });      // continuous, 60 fps
```

Calling `draw()` again switches modes. `requestRender()` schedules one on-demand frame and
coalesces repeated requests; it has no effect before rendering starts, in continuous mode,
or after `destroy()`.

Existing subsystem getters remain available; inputs are not defensively copied. Direct
writes to objects or buffers are **not observed**. If you write GPU resources yourself,
call `map.requestRender()` afterward. Direct edits to cached render state or CPU geometry
also require `layer.makeLayerRenderInfoDirty()` or `layer.makeLayerDataDirty()` respectively;
these dirty marks already request a frame for attached layers. `requestRender()` alone does
not upload CPU buffers or refresh cached uniforms. Prefer the update APIs, which handle both
resource updates and redraws.

**Migration:** `draw()` no longer runs continuously. Applications doing unobserved updates
every frame should request rendering explicitly or use `draw({ onDemand: false })`.
Numeric `draw(fps)` calls retain their continuous behavior. No encapsulation migration is
required for existing camera and style methods.

## Layer styling

### Generic layer defaults and polygon borders

General-purpose presets use `surface` as the base for muted generic colors: `polygons` are approximately 10% darker, `polylines` 20% darker, and `points` 30% darker; surface, parks, water, roads and buildings keep their existing palettes. Point sprites default to a **radius of 64 local planar units**. Generic polylines default to a **full width of 12 local planar units**, while roads retain their highway-specific widths unless explicitly overridden. These values are centralized in `src/types-layers.ts` and exported as `DEFAULT_POINT_SIZE` and `DEFAULT_LINE_WIDTH`; explicit layer values take precedence.

Sizes belong to each layer's render state, not its geometry. Set or update them after loading:

```ts
map.loadCollection('points', { collection: pointsGeojson, type: 'points' });
map.updateRenderInfo('points', {
  renderInfo: { pointSize: 120 },
});

map.loadCollection('lines', { collection: linesGeojson, type: 'polylines' });
map.updateRenderInfo('lines', {
  renderInfo: { polylinesWidth: 12 },
});
```

Point radii and full line widths use local planar units by default. Set `sizeUnits: 'pixels'` to keep the same size in CSS pixels across zoom levels. Values must be finite positive float32 numbers. Invalid values log a warning and preserve the previous setting. To style individual features, set `featureStyle` with arrays indexed by the original collection order. The arrays can supply point radii, line widths, opacity, colors, and stroke colors. Missing entries inherit the layer style.

Polyline/road layers loaded from collections use width-independent centerlines expanded by the vertex shader, with butt caps and miter joins limited to four half-widths (bevel fallback at acute turns). Updating width does not buffer polygons, retriangulate, or reupload geometry. Visual and picking passes share the same expansion. Theme values, feature IDs, highlight and skip state are preserved. Terrain mode uses the same layers in its overlay pass. Prebuilt triangle meshes loaded via `loadMesh()` retain their geometry and cannot be resized by `polylinesWidth`.

**Migration from 4.0.0:** replace `loadConfig.polylinesWidth` with `updateRenderInfo(id, { renderInfo: { polylinesWidth } })`. The global `TriangulatorPoints.setPointSize()` / `getPointSize()` APIs and `LayerData.pointSize` have been removed; use `LayerRenderInfo.pointSize`. The extra point zoom multiplier has also been removed, so point appearance changes at some zoom levels. These are breaking API/rendering changes.

Generic polygon outlines are visible by default. Toggle their separate border pass at runtime without reloading the layer or hiding its fill:

```ts
map.updateRenderInfo('table_osm_playgrounds_polygons', { showBorders: false });
// Later, show the same borders again:
map.updateRenderInfo('table_osm_playgrounds_polygons', { showBorders: true });
```

The nested form `{ renderInfo: { showBorders: false } }` also works. Border geometry remains synchronized while hidden; the setting does not generate borders for layers that have none. The gallery's typed OSM tag-set polygons start with `showBorders: false`.

Use `borderWidth` for a CSS-pixel polygon outline. `fillOpacity` and `strokeOpacity` multiply the layer's overall opacity. Inclusive `minZoom` and `maxZoom` apply to rendering and picking. `map.setFeatureSkipped(id, indices)` hides every drawn part of each specified source feature.

For point icons, set `pointMarker` with a decoded `ImageBitmap`, an optional width and height in CSS pixels, and an anchor in image-relative coordinates. Use `[0.5, 1]` to place a pin's lower center at its geographic point.

`await map.setLayerLabels(id, { collection, sourceCrs, style })` draws text from a feature property. Labels use point positions, polygon interior points, and line midpoints. A transparent canvas follows the map camera and places higher layers first when labels compete for screen space. Pass `null` to clear a layer's labels.

For an explicit color scale, call `map.updateColorMap(id, { colorMap: { explicitStops } })` with an `ExplicitColorMap`. It accepts ordered numeric stops with hex colors, including alpha, `step` or `linear` interpolation, and a fallback color for missing values. Optional labels name stops in the legend. Set the thematic property with `map.updateThematic()` and enable `isColorMap` to use that scale.

For extruded polygons, load the collection as `buildings` and set `loadConfig.buildingExtrusion`. The `height` option accepts a property path or a clamped linear scale defined by `property`, `domain`, `range`, and an optional `fallback`. `baseHeight` accepts a number or a property path. These elevations use the same linear units as the mesh. Ordinary buildings still read their OSM height tags. Use `map.updateRenderInfo(id, { wireframe: true })` to draw edges. Building layers accept `featureStyle.color` and `featureStyle.opacity` arrays indexed by source feature.

### Map style presets and attribution

The built-in presets are `apple`, `default`, `light`, `google`, `osm`, and `dark`.
The retired `poster` preset falls back to `apple`; use `setCustomStyle()` for a custom palette.

Every `autk-map` canvas includes a bottom-left credit strip, even with `showUi: false`. The “Made with Autark”
link opens `https://www.autarkjs.org` alongside credits for visible tile imagery. All credit
links share the same typography and styling, and wrap on narrow maps. Legends stay at the
bottom right, moving above the credits when needed to avoid overlap. The strip follows
canvas resizing and is removed by `destroy()`; only the strip intercepts pointer events.

### Layer order and elevation

By default, tiles draw first, then surface, parks, water, and roads, then any other 2D layers in load order. Use `setLayerOrder(ids)` to change the stack without reloading:

```ts
map.setLayerOrder(['surface', 'heatmap', 'roads']); // bottom to top
console.log(map.getLayerOrder()); // visible 2D layer IDs, bottom to top
map.setLayerOrder([]); // restore the default order
```

The list can be partial. Listed layers follow the requested order; unlisted layers keep their relative order. The map chooses the result that reverses the fewest layer pairs compared with the default order. If several stacks tie, it keeps the listed layers as low as possible. An ID that is not yet loaded takes its place when it loads. For example, `setLayerOrder(['stops', 'surface'])` changes `surface → roads → heatmap → stops` to `stops → surface → roads → heatmap`.

Buildings render separately in 3D, so listing them in `setLayerOrder` has no effect. `getLayerOrder()` excludes buildings and hidden layers. **Migration:** `LayerInfo.zIndex` was removed. Use `getLayerOrder()` to inspect the visible 2D stack and `setLayerOrder()` to change it.

Polygons, borders, rasters, points, and polylines use a common ground plane and blend in layer order; each
polygon fill is followed by its border before the next layer is drawn. Adding
or reordering layers does not raise geometry or change its apparent size.

Buildings retain their actual geometry heights and depth testing, and their
shared SSAO result is composited over the 2D map. In terrain mode, ordered 2D
layers are draped through the terrain overlay, and buildings retain terrain
occlusion. Tiled imagery stays visible on the flat map beyond the terrain mesh,
whether elevation comes from a fixed raster or streamed tiles. The flat and draped views share the tile
cache and use the usual tile selection limit for each view. Picking uses the
same positions as visible geometry and continues to target the active pick-enabled layer.

Run the rendering regression in a WebGPU-enabled Chrome installation:

```sh
node autk-compute/test/run-webgpu.mjs /autk-map/test/render-order.webgpu.ts
```

### Legends

Categorical legends display one color swatch and wrapping label per row. They stay
within the canvas and scroll when the category list is tall. Continuous legends
retain their horizontal color ramp. Layer-menu legend buttons select one thematic
layer at a time; clicking the selected button switches thematic coloring off. Only
the selected layer uses its color map and displays a legend; other layers use their
base colors. Explicit legend choices survive data refreshes and picking changes.

### Render sizing verification

- Interactive example: `gallery/src/autk-map/render-sizing.html` (point/line sliders and picking).
- CPU and GPU-boundary mocks: `npm test -- autk-core/test/polyline-builder.test.ts autk-map/test/render-sizing.test.ts autk-map/test/polyline-pipeline.test.ts`.
- Real WebGPU regression: run `make build`, serve the repository root with `python3 -m http.server 8000 --bind 127.0.0.1`, and open `http://127.0.0.1:8000/autk-map/test/render-sizing.webgpu.html` in a WebGPU-enabled browser. The page verifies dynamic sizes, picking, road defaults and numerical join expansion against the built packages.

The new line path removes CPU polygon buffering/triangulation, but carries additional adjacency/topology data for GPU expansion. Lower CPU preparation time does not imply lower buffer memory or faster rendering for every dataset.

## Raster sources

### Tile basemaps

`loadTiles` draws web map tiles (satellite imagery or a street map) below the other layers, fetching them as the camera moves:

```ts
import { AutkMap, TILE_SOURCES } from '@urban-toolkit/autk-map';

map.setView({ center: { latitude: 40.7831, longitude: -73.9712 }, zoom: 12 });
map.loadTiles('imagery', { source: TILE_SOURCES.esriWorldImagery });
```

* **Sources.** Presets are `esriWorldImagery`, `openStreetMap`, `osmLight`, and `osmDark`. The OSM themes use the standard OSM raster endpoint and apply muted colors on the client. `osmLight` has a pale background and `osmDark` reverses luminance onto a dark background. Roads and labels baked into the images remain; this does not add vector tile styling. Custom raster sources can also set `theme: 'light' | 'dark' | 'original'`. Colors are processed once when a tile is loaded and cached with the texture; overlays and other render pipelines are unchanged. Anything else works through a URL template with `{z}`, `{x}`, `{y}`, optional `{s}` (with `subdomains`) and `{reverseY}` for TMS-style servers. `attribution` is required and is shown beside the Autark link at the bottom left of the map. It is a string, a `{ text, url }` entry that links to the provider's page, or a list of either; links must be `http(s)` URLs. The OpenStreetMap-based presets link to `openstreetmap.org/copyright`.
* **Provider terms.** Presets are conveniences, not licences. OpenStreetMap's public servers forbid heavy use and bulk downloading; use your own server or a commercial provider in production. Esri imagery needs its attribution to stay visible.
* **Coordinate system.** The constructor's `crs` is the workspace coordinate system, defaulting to `'EPSG:3395'` as in `AutkDb`. Any horizontal CRS understood by Proj4js can be supplied as a name, PROJ string, or WKT definition. Tiles remain Web Mercator and are reprojected into a two-dimensional CPU mesh. Unknown definitions are rejected before creating a layer; choose a projection and view within their valid geographic domain.
* **Order and origin.** By default, tile layers sit under other layers, so a `surface` layer would cover them. An explicit geographic `center` initializes tile-only maps; otherwise the first data layer establishes the origin. `zoom` requires a center and defaults to 12. Centers are WGS84 coordinates regardless of the output CRS.
* **Loading.** At most 8 requests run at once; tiles that leave the view are cancelled, the soft cache limit is 256 tiles (`maxCachedTiles`), and the browser HTTP cache applies as usual. While a tile loads, the nearest loaded ancestor is drawn in its place. Tiles that fail for a transient reason are retried by the layer itself after a delay that doubles with each failure, up to a minute, for as long as they are in view; a definitive error such as 404 is not retried.
* **Sharpness.** The zoom is chosen so a tile pixel is about one screen pixel, counted in device pixels. `zoomBias: 1` gives sharper tiles with roughly four times the requests; `maxTiles` (64) caps selected tiles; ancestor preloads add requests: the zoom drops to fit, and if the source's lowest zoom still needs more, only the tiles nearest the view centre are used.
* **Hiding.** Hiding a tile layer (`updateRenderInfo(id, { isSkip: true })`) cancels its queued, in-flight and retrying requests and keeps the textures already loaded, so showing it again draws at once and loads only what is missing.
* **Statistics.** `map.getTileStats(id)` returns a read-only snapshot: the zoom (and the zoom the view wanted, when the tile cap lowered it), how many selected tiles are drawn with their own image, with an ancestor's or not at all, the request queue, cached textures with an estimated size in bytes, and cumulative counts of requests (retries included, not network transfers), cache reuses and pressure evictions. `map.renderStats` gives the number of frames rendered, the CPU time of the last frame and the average, and the frame rate while rendering. Time is CPU time around preparing and submitting a frame, not GPU time, and the rate is 0 while the map is idle. Reading either does not trigger rendering, so a page can poll them on a timer; a frame count that stops increasing means the map is idle.
* **Limits.** Camera fitting retains automatic far-plane expansion; planet-scale views remain outside the tile feature's scope. Tiles beyond 20 camera heights from the ground point under the camera are not requested, so a nearly level camera shows imagery only up to that distance.

### Custom raster sources

URL sources can supply `headers`, `query`, and geographic `bounds`. A `CustomTileSource` provides `loadTile(z, x, y, signal)` and returns an image, an image with numeric bands, or `null` for an empty tile. The map owns returned bitmaps. `map.sampleRasterTile(id, x, y)` samples a loaded display tile and includes its address, sample pixel, and band values. `await map.identifyRasterTile(id, x, y, signal)` uses native-resolution data when the source provides an Identify reader. Both use `null` for no-data bands. Custom rasters retain up to 64 MiB by default, with tiles needed for the current view protected from eviction. Set `maxCachedBytes` to choose a different limit.

Custom sources can also implement `loadRawTile(z, x, y, signal)`. A layer with GPU `colorStyle` uses it to read numeric bands without preparing an image.

Set the tile source's `sampling` option to `nearest` to preserve sharp cell boundaries when scaling tile images. The default is `linear`. This setting affects the displayed image. Identify samples the stored numeric bands.

`createWmsTileSource` issues WMS 1.1.1 or 1.3.0 `GetMap` requests. `createPmtilesRasterSource` reads a raster archive with byte-range requests. `createHillshadeTileSource` shades a raster DEM using the chosen sun azimuth, elevation, and shadow color. `createCogTileSource` reads windows from the appropriate GeoTIFF overview and can combine bands from multiple files. `createGeoZarrTileSource` reads named arrays from a multiscale GeoZarr store. Remote archive and chunk requests require a server that permits browser access.

Geographic EPSG:4326 COG and GeoZarr grids can use 0–360° longitude. Tile coverage and map queries use the standard −180 to 180° range while source reads use the file's longitude coordinates.

COG, GeoZarr, PMTiles, and MVT readers load on demand in ESM and CommonJS. The UMD build omits these readers and the vector tile worker. Use `ADVANCED_TILE_SOURCES` to check the build's capability. A single-file ESM bundle that does not need these readers can use the Vite define `'globalThis.__AUTK_DISABLE_ADVANCED_TILE_SOURCES__': 'true'` to exclude them at build time.

To shade numeric bands on the GPU, pass `colorStyle` to `loadTiles`. The style takes a band expression, explicit color stops, optional gamma, and nearest or linear sampling. Band indices start at zero. The expression `['-', ['band', 1], ['band', 0]]` subtracts the first band from the second. Sampling returns original values even while the map displays derived colors. `map.setRasterColorStyle(id, style)` replaces the style of a loaded layer without requesting tiles again: each tile keeps its original bands, so only the bands the new expression reads are uploaded. Use it to switch the variable shown from a multi-band source, or to step through bands that hold successive times. An invalid style throws and leaves the layer as it was.

Use `await map.loadImage(id, { url, coordinates })` to place one image at four WGS 84 corners. Supply the corners clockwise, starting at the upper left. Set the view first on an empty map.

### Raster layers

A raster layer draws one band of a GeoTIFF-derived collection through the layer color map. The collection comes from `AutkDb.getLayer()` (or `getRaster()`) after `loadGeoTiff()`.

```ts
map.loadCollection('elevation', { collection, type: 'raster', property: 'band_1' });
```

Use the same `updateColorMap()` configuration for scalar rasters and vector thematic layers. A categorical interpolator maps values by their position in the domain, not by their numeric magnitude. Specify an ordered `USER` domain to keep colors stable across layers and data updates:

```ts
map.updateColorMap('land-cover', { colorMap: {
    type: 'categorical',
    domainSpec: { type: ColorMapDomainStrategy.USER, params: [10, 20, 30] },
    colors: ['#377eb8', '#4daf4a', '#e41a1c'],
} });
```

Without an explicit domain, categories follow first-seen order. Set a vector layer's domain before calling `updateThematic()`; palette-only updates do not require reloading the data. If the palette is short, the remaining categories reuse its last color and still appear in the legend. Categorical raster cells use nearest-neighbor sampling. NoData and values outside the domain are transparent; known cells use layer opacity rather than a numeric transfer function. Continuous scalar rasters retain their existing opacity transfer functions and smoothing.

Custom palettes use `colors` with an explicit `type`, not a named `interpolator`. Use `type: 'sequential'` for two or more evenly spaced ramp stops, or `type: 'diverging'` for three stops at the low value, reference value, and high value. For an explicit asymmetric diverging domain, pass `[low, reference, high]` as the `USER` domain. Named scales continue to use `interpolator` instead of `type` and `colors`.

For an RGB GeoTIFF whose original pixel colors represent classes, load the three RGB bands as usual and call `updateColorMap()` with a custom categorical palette. The first call requires a `USER` domain of names and one distinct source color per name. It decodes the original RGB values, not the stretched display colors. Unmatched pixels become transparent with a warning; if no pixels match, the layer stays RGB and the call throws. Later palette updates recolor the decoded classes without decoding again. Use `resampleMethod: 'nearest'` when loading a color-coded GeoTIFF to preserve exact colors if it is downsized. This map-side conversion does not change the database raster; use `loadGeoTiff({ categoricalRgb: palette, ... })` instead if you need to query the classes in `autk-db`.

A raster alone is enough to start a map: its declared `bbox` establishes the map origin. Call `map.fitBounds()` after loading to frame it; loading does not move the camera automatically. No vector layer has to be loaded first.

Satellite and aerial imagery has red, green and blue bands that should be shown as they are. Pass the three band paths to draw a true-color image; the color map and transfer function do not apply.

```ts
map.loadCollection('imagery', {
    collection,
    type: 'raster',
    property: ['band_1', 'band_2', 'band_3'],
    // Optional: band values mapped to 0 and 255.
    loadConfig: { rgbRange: [0, 3000] },
});

// Later, with different bands or range:
map.updateRaster('imagery', { collection, property: ['band_4', 'band_3', 'band_2'], rgbRange: [0, 3000] });
```

Values in 0 to 255 are shown unchanged. Other data, such as reflectance up to 10000, is stretched using the smallest and largest channel values of complete, finite RGB pixels unless `rgbRange` is given. A pixel with a nonfinite value in any band stays transparent and does not affect that range. Normalized floating-point imagery in 0 to 1 needs `rgbRange: [0, 1]`; it cannot be distinguished reliably from dark byte imagery. Explicit ranges must have two finite endpoints with min <= max and a finite span.

Each band must contain exactly `rasterResX * rasterResY` samples for the existing layer. Missing bands, mismatched dimensions, and invalid ranges log a warning and leave the image and display mode unchanged. Updates keep the existing grid and geometry; remove and reload a layer to change its dimensions or extent.

Switching to RGB suppresses the scalar domain, legend, and palette control. RGB imagery ignores transfer functions and colormap updates, except for an explicit custom categorical palette that requests decoding. Switching back to one band restores the previous scalar legend preference, recomputes its domain, and uses the stored scalar colormap and transfer function. Layer opacity works in both modes.

`loadGeoTiff()` limits a raster to one million cells by default and logs a warning when it resamples a larger image; raise `maxRasterCells` to keep more detail.
After building, run the RGB browser regression with `node autk-compute/test/run-webgpu.mjs /autk-map/test/raster-rgb.webgpu.ts`
and the gallery-control smoke test with `node autk-compute/test/run-webgpu.mjs /gallery/test/raster-rgb.webgpu.ts` from the repository root.

### Terrain and optional imagery

```ts
import { TERRAIN_TILE_SOURCES } from '@urban-toolkit/autk-map';

// Existing vector layers already define the origin and view.
map.loadTerrain({
    source: TERRAIN_TILE_SOURCES.awsTerrarium,
    // CRS and camera are inherited from the map.
    levels: 6,
    windowSize: 512,
    composeBudgetMs: 4,
    overlaySize: 2048,
});
map.getTerrainTileStats();
map.resetTerrainTileTiming();
map.removeTerrain();
```

An existing map needs no center or zoom. For a standalone terrain map, supply the initial view:

```ts
map.setView({ center: { latitude: -22.96, longitude: -43.2075 }, zoom: 14 });
map.loadTerrain({ source: TERRAIN_TILE_SOURCES.awsTerrarium });
// Optional: add imagery without changing terrain or the camera.
map.loadTiles('imagery', { source: TILE_SOURCES.osmLight });
```

Terrain without imagery uses the shaded map surface color. Imagery can be hidden or removed independently; `removeTerrain()` preserves imagery, data, and the camera. Calling `loadTerrain()` again replaces elevation after successful setup.

Normalized raster elevation uses the same API:

```ts
map.loadTerrain({ source: { collection: elevation, property: 'band_1' } });
```

The raster is already in the workspace CRS and can initialize an empty map from its bounds. Tile source descriptors need no additional `type` argument. Use `removeTerrain()` to return to flat rendering.

The shared workspace CRS defaults to the same EPSG:3395 constant as AutkDb. For normalized data from a custom workspace, construct the map with `new AutkMap(canvas, { crs: 'EPSG:3857' })`. This constructor option is the only way to choose the map CRS: imagery, terrain, and data inherit it, and no load call can change it. GeoJSON does not reliably carry workspace CRS metadata, so a custom database CRS must be declared on the map. Explicit center/zoom repositions the camera without changing an existing origin. Terrain zoom uses a 256-pixel Web Mercator reference independent of DEM tile resolution.

Elevation supports Terrarium and Mapbox terrain-RGB encodings in projected Proj4js workspaces with linear units. General projections use two-dimensional terrain sampling; Mercator retains its scalar fast paths. Geographic/angular workspaces cannot display terrain. Terrain clipmaps sample the local projection footprint and retain bounded request budgets; views with excessive projection distortion require smaller windows or fewer levels. Imagery and ordered 2D layers render into the terrain overlay; buildings and picking sample the same height source. Flat maps retain their existing high-DPI tile selection, while terrain selection uses the actual overlay viewport.

Elevation validation is enabled by default for every region, independently of imagery. It uses physical sample spacing, robust local variation, coherent-feature checks, and validated coarser references before replacing isolated spikes or pits. Negative elevations are retained. Unconfirmed features are not automatically flattened. Tile boundaries share neighboring samples; raster terrain uses the same spatial rules with conservative local repair.

```ts
map.loadTerrain({
    source: TERRAIN_TILE_SOURCES.awsTerrarium,
    validation: { minDeviation: 100, maxSlope: 8, madMultiplier: 8 },
});
map.getTerrainValidationStats(); // checked, rejected, corrected, unresolved
// Use validation: false to preserve raw source heights.
```

Validation requests parent references even when only one terrain level is rendered. It uses the existing composition row budget and records its live typed-array storage as `memory.validationScratch`. Diagnostics are per published window and can count overlapping source samples. Broad errors shared across scales cannot reliably be detected without an independent source.

`overlaySize` accepts integer edges from 64 to 4096 and defaults to 2048 for streamed terrain. Existing GeoTIFF terrain retains its previous 4096 target and device-limit clamping. At 4× MSAA the streamed default overlay is approximately 185 MB, compared with approximately 740 MB at 4096. This excludes height data, canvas, building, and depth resources.

Terrain options are validated before starting requests. The requested windows may need at most 4096 tiles. `idle` means no requests, retries, or composition remain; `complete` separately indicates height coverage, and `failedTiles` reports current request failures. A scene can be idle with partial coverage instead of loading forever. Missing elevation uses coarser data where available and zero otherwise.

`composeBudgetMs` is checked between four-row batches, including initial sampling. Published windows remain intact until a replacement finishes; camera movement cancels obsolete scratch grids. A batch, GPU submission, or other frame work can still exceed the requested time, so this is not a frame-time guarantee. Diagnostics include scratch-window memory and retained tile snapshots. Provider terms, data resolution, vertical datums, and available GPU memory still apply. See [the terrain gallery](../gallery/src/autk-map/terrain-tiles.html).

## Vector tiles

`map.loadVectorTiles(id, { source, sourceLayer, type })` streams one geometry family from a Web Mercator MVT template or PMTiles archive. `listVectorTileSourceLayers(source, sample?)` reads the archive metadata or inspects one XYZ tile. Give a numeric `property` together with explicit stops or a fixed numeric user domain to style the data consistently across the visible tiles.

`map.queryVectorTileFeatures(x, y, { layer, tolerance })` queries visible tile features in a flat map using canvas CSS pixels. `map.setVectorTileSelection(id, ids)` highlights every visible part with a matching ID. Set `featureIdProperty` when the same feature spans tiles or zoom levels and the tile generator provides a stable property to identify it.

`map.setVectorTileFeatureOverrides(id, { hidden, colors })` applies visibility and color by feature ID across loaded and future tiles. Use `hidden` for features covered by an editable overlay and `colors` for persistent marks such as pending deletes. Pass an empty override object to restore the layer style and visibility. XYZ requests omit credentials by default. Set `credentials: 'same-origin'` on a trusted tile source to use the current server session.

## Map tools

### Geometry editing

Create a `GeometryEditor` in a positioned host after the map initializes. Its geometry and snap targets use longitude and latitude. Listen for `draw` and `edit` to save sketches and vertex edits in your application.

```ts
const editor = new GeometryEditor(map, mapElement);
editor.events.on('draw', ({ geometry }) => saveGeometry(geometry));
editor.events.on('edit', ({ geometry }) => updateGeometry(geometry));
editor.setSnapTargets([[2.35, 48.86]]);
editor.setTool('Polygon');
```

A point commits on click. Use Enter or double-click to finish a line or polygon, or click the first polygon vertex to close the ring. Escape clears a draft or cancels the current vertex drag. `setTool('none')` exits editing. The map destroys the editor with its canvas.

Hold Space and drag to pan while drawing. `snapDistance` controls the hit radius for snapping, grabbing a vertex, and closing a polygon at its first vertex.

### Transient geometry highlight

Call `map.setGeometryHighlight(geometry, { sourceCrs: 'EPSG:4326' })` after initialization and view setup to show a GeoJSON point, line, polygon, or geometry collection. The highlight uses the map's overlay pass and follows the camera in flat and terrain views. It has no layer ID and leaves layer order and selection unchanged. Call `map.setGeometryHighlight(null)` to clear it.

### Layer swipe

`map.setLayerClips(new Map([['left', [0, 0, 0.5, 1]], ['right', [0.5, 0, 1, 1]]]))` clips the two layers to opposite halves of the flat view. Rectangles use normalized left, top, right, and bottom bounds and scale with the canvas. Clipping also applies to labels, picking, and raster Identify. An empty map clears every clip. Terrain views use the full layer footprints.

## Point aggregation

### Point clustering

`new PointClusterLayer(map, id, points, options?)` groups a geographic GeoJSON point collection within a configurable screen distance. Create it after initializing the map. It groups points once the view is available and regroups them when the camera settles. It uses the existing point symbols and labels each group of two or more features with its count. Set `pointSize` and `clusterSize` to customize symbol sizes in CSS pixels.

```ts
const clusters = new PointClusterLayer(map, 'stations', stations, { radius: 40 });
const hits = await map.queryFeatures(x, y, { layer: 'stations' });
const selected = hits.flatMap(index => clusters.getMembers(index));
clusters.setSelection(hits.flatMap(index => clusters.getMemberIndices(index)));
```

`setSelection()` highlights any cluster that contains a selected source member. The selection follows those members across regrouping. `setData()` replaces the points and clears member selection. `setRadius()` changes the displayed-pixel distance. Use a radius of zero to draw each point separately. `destroy()` removes the cluster layer.

### Density heatmap

`map.loadHeatmap(id, options)` draws the density of geographic GeoJSON points and multipoints. After initializing the map, set a view or load a layer to establish the map origin.

```ts
map.loadHeatmap('station-density', {
    collection: stations,
    radius: 10,
    blur: 15,
    weightProperty: 'intensity',
    gradient: [[0, 0.2, 0.8, 1], [1, 0.25, 0, 1]],
});
```

Radius and blur are in CSS pixels. Weights accept numeric values and numeric strings, are clamped to zero through one, and default to one when missing or nonnumeric. Gradient colors use evenly spaced normalized RGBA values. Use `updateRenderInfo` to change layer opacity or visibility and `removeLayer` to release its resources. Keep the source as a separate point layer when you need to pick individual features.

## API summary

* `new AutkMap(canvas)`: Creates a map controller bound to an HTML canvas.
* `AutkMap.isSupported()` checks asynchronously whether the browser can supply a WebGPU adapter.
* `init()` initializes WebGPU resources, event handlers, the camera, and UI controls. Await it and check `map.isInitialized` before loading layers. When WebGPU is unavailable, initialization resolves with the flag set to false and leaves input with the host.
* `camera`, `renderer`, `layerManager`, `canvas`, `ui`: Expose core map subsystems.
* `events`: Typed event bus for interactions such as clicking and hovering.
* `setView(view)` and `flyTo(view, options?)`: Set or animate a geographic camera pose. `getView()` reads the pose. `getBounds()` and `getResolution()` report the visible reference-plane extent and center resolution in workspace units.
* `setNavigationEnabled(enabled)`: Enables or disables built-in navigation input.
* `activeClickLayer`: Returns the layer currently configured for clicking.
* `loadCollection(id, params)`: Loads a GeoJSON or raster-derived collection as a map layer.
  An empty vector collection is accepted when `type` is supplied explicitly.
* `updateCollection(id, collection, options?)`: Replaces a loaded vector collection while retaining its layer ID, order, render settings, and color map. Selection and hidden feature indices are cleared. The original source CRS and thematic property are reused unless overridden.
* `loadMesh(id, params)`: Loads prebuilt mesh geometry directly.
* `loadTiles(id, params)`: Loads a tile basemap from a URL template or a preset (`TILE_SOURCES`).
* `identifyRasterTile(id, x, y, signal?)`: Reads original numeric samples at a canvas position. Sources can provide a native-resolution reader.
* `setRasterColorStyle(id, style)`: Recolors a tile layer loaded with a `colorStyle`, from the bands its tiles already hold.
* `loadVectorTiles(id, options)` and `queryVectorTileFeatures(x, y, options)`: Load streamed vector geometry and query visible tile features.
* `getTileStats(id)`, `renderStats`: Read-only statistics of a tile layer and of rendered frames; neither triggers rendering.
* `MapRuntimeEvent.TILE_PROGRESS` reports current visible imagery coverage by layer. `MapRuntimeEvent.LAYER_ERROR` reports tile fetch or upload failures, including the layer ID and failure message. `MapRuntimeEvent.RENDER` fires after a scene frame is submitted.
* `MapRuntimeEvent.DEVICE_LOST` reports the WebGPU device loss reason and message. Embedded hosts can use it to switch renderers for the affected view.
* `updateThematic(id, params)`: Updates layer values from a GeoJSON property path.
* `updateRaster(id, params)`: Updates raster values and optional opacity transfer functions, or the three bands of an RGB image.
* `updateColorMap(id, params)`: Patches the layer colormap configuration.
* `updateRenderInfo(id, params)`: Updates render state such as point radius, polyline width, visibility, opacity, clicking, hovering, and colormap activation.
* `removeLayer(id)`: Removes a layer from the map.
* `setSelection(id, selection)`: Replaces highlighted vector components; `[]` clears them. Programmatic highlights remain visible even when the layer does not receive pointer clicks (`isClick: false`), without changing the active picking layer.
* `await map.queryFeatures(x, y, { layer, tolerance: 5 })`: Returns distinct source feature indices visible within a five-CSS-pixel radius around the canvas position. Queries target one vector layer in a flat view and leave hover, click selection, and the active picking layer alone.
* `setFeatureSelection(id, featureIndices)`: Highlights vector features by their indices in the loaded collection. Use this with the indices returned by `queryFeatures()`.
* `setHover(id, selection)`: Highlights every listed component as hovered and emits `MapEvent.HOVER`, without changing `setSelection`. Pass `[]` to clear.
* `setLayerOrder(ids)`, `getLayerOrder()`: Set the 2D stacking order and read the visible 2D layer IDs, bottom first.
* `setSkipped(id, selection)`: Replaces the hidden components of a vector layer, including point layers. Hidden components cannot be picked. Pass the full set of IDs to hide, not just the IDs that changed. Pass `[]` to show all components. Repeating a call does not toggle visibility.
* `draw(options?)`: Starts on-demand rendering by default; a numeric FPS or `{ onDemand: false }` starts a continuous loop.
* `fitBounds(bounds?)`: Moves the camera, looking straight down, so a rectangle (by default the first loaded collection) fits the viewport. A flat map otherwise starts at a fixed height over the middle of the first layer. Opt-in: loading layers does not call it.
* `requestRender()`: Requests one on-demand frame after an unobserved change; does not mark CPU buffers or cached uniforms dirty.
* `screenToLonLat(px, py)`, `lonLatToScreen(lon, lat)`: Convert between canvas pixels and longitude and latitude on the ground plane (elevation 0). `screenToLonLat` returns `null` above the horizon of a tilted view.
* `new RegionDrawer(map, host, options?)`: An overlay that draws polygons, rectangles, and arrows and emits them in longitude and latitude (`region`, `arrow` events). Vertices stay on the ground while the map zooms, and clicks above the horizon are ignored. `setTool('none')` gives the pointer back to the map; `destroy()` removes the overlay.
* `new GeometryEditor(map, host, options?)`: Draw and edit GeoJSON points, lines, and polygons. Call `setTool()` to draw or `edit(geometry)` to move existing vertices. The default snap distance is eight displayed pixels.
* `setGeometryHighlight(geometry, options?)` and `setLayerClips(clips)`: Show a transient geometry overlay or clip layers for flat-map comparison.
* `new PointClusterLayer(map, id, points, options?)` and `loadHeatmap(id, options)`: Group nearby points or display their density.
* `destroy()`: Releases event handlers and GPU resources.
