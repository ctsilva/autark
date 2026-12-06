# Autark code style review

2026-12-06, updated the same day after the first fixes

## Verdict

The Autark code is reasonable, and better than most research code. Its typing is strict, its documentation thorough, and its error messages specific, and failures roll back cleanly. The problems are size and consistency, not quality: two coding conventions coexist, a few files do too much (`map.ts` above all), and some public API shapes disagree. None of this blocks 5.1.0. The three items that were cheaper to fix before the release than after it are now fixed, along with the simple duplication and the CSV and JSON loaders (see Changes since the review).

## Scope and measurements

The review covers the TypeScript sources of the five packages on the `jupytergis` branch, about 64,000 lines in 290 files. Four reviewers each read one area: autk-map's core, autk-map's rendering and tile code, autk-core with autk-compute, and autk-db with autk-plot. They looked at structure, naming, TypeScript idioms, error handling, comments and duplication, not at functional bugs. The counts below come from scripts over the source.

| Package | Lines | `any` | `as Type` casts | `x!` assertions | Private with `_` | Private without `_` | `console` calls |
| --- | --- | --- | --- | --- | --- | --- | --- |
| autk-map | 29,671 | 1 | 64 | 132 | 481 | 542 | 38 |
| autk-plot | 13,119 | 4 | 86 | 64 | 79 | 113 | 3 |
| autk-db | 11,453 | 15 | 56 | 57 | 0 | 166 | 88 |
| autk-core | 7,243 | 3 | 50 | 9 | 4 | 50 | 16 |
| autk-compute | 2,972 | 1 | 3 | 4 | 2 | 43 | 2 |

ESLint passes on all packages, and no file has an empty `catch {}`. Formatting is not enforced: `make lint` does not run Prettier, and 245 of the 290 files differ from the repository's `.prettierrc`, which asks for 2-space indentation while most files use 4.

## Changes since the review

Four commits on `jupytergis` act on the review. The findings below are left as written, with fixed items marked.

- `008d4927` fixes the three items for 5.1.0.
  - `loadVectorTiles` now takes `(id, options)`. The tutorial, gallery, tests, reference docs and the JupyterGIS adapter were updated to match.
  - `isLayerType` checks `LAYER_TYPE_VALUES`, so it accepts `'background'`, and a test covers it.
  - AGENTS.md has a Code Style section on private members, field initialization and loader signatures.
- `42e7aabc` removes the simple duplication.
  - In `map.ts`, the layer creators share `defaultRenderInfo`, `applyInitialThematic` and `neutralThematic`. The file is now 3,556 lines.
  - COG and GeoZarr import `DEFAULT_RASTER_TILE_SIZE` and `LEVEL_RESOLUTION_TOLERANCE` from `tiled-raster-utils.ts`.
  - The nine hand-written SQL escapes call `quoteSqlLiteral`.
  - The nine transaction blocks call a tested `withTransaction` helper.
- The commit "refactor(db): share one loader between CSV and JSON" merges the CSV and JSON loaders.
  - The shared work lives in `use-cases/load-tabular.ts`, written as plain functions like `load-parquet.ts`.
  - Each format adds only its DuckDB read call, and CSV adds its in-memory serializer.
  - The two loaders drop from 1,089 lines to 559. The public API and error messages are unchanged.
  - A new test loads the same rows as CSV and as JSON and checks that the tables match.
- The commit "refactor(map): share COG and GeoZarr reading code" moves their shared code into `tiled-raster-utils.ts`.
  - The shared code covers building the tile source with its abort-safe bitmap, display bands, range checks and integer type ranges, URL checks, level choice, the tile-pixel walk, reads with a concurrency limit, and no-data rounding.
  - The two sources keep only how they open a file and fetch its pixels. They drop from 817 lines to 737; the shared module grows from 168 lines to 390, with documentation.
  - It also fixes a bug: both sources accepted a `sampling` option but never passed it on, so it was ignored.
  - GeoZarr chunk reads now start as soon as a slot frees up, as COG block reads did, instead of waiting for each batch of eight to finish.

All 1,974 unit tests pass after these commits. The raster GPU suites pass after the COG and GeoZarr commit, and the loader commit changes only autk-db.

## Strengths

- **Typing.** `any` appears 24 times in 64,000 lines, mostly in one Node worker shim. There are no `@ts-ignore` or `eslint-disable` comments.
- **Documentation.** Module headers and JSDoc explain intent, not only syntax. autk-core alone has 535 JSDoc blocks, most with parameters, returns and throws.
- **Error messages.** They name the layer and the fix, in a consistent form such as `Layer "id": … Set X instead`. autk-db's errors tell the caller what to change.
- **Failure handling.** Map loaders, `updateCollection` and autk-db transactions roll back on failure. Tile code handles cancellation consistently with `AbortSignal`.
- **Sound designs in places.** The autk-plot registry defines each chart as a small declarative definition. autk-compute wraps GPU work in error scopes and handles device loss. Pure geometry is kept apart from GPU code and is tested.
- **SQL helpers.** autk-db quotes identifiers and literals through one set of helpers, called about 190 times.
- **Recent code.** The tile and data-source modules added for JupyterGIS are, if anything, cleaner than the older pipeline code they build on.

## Issues across packages

Five patterns recur across the packages, ranked by how much they cost maintainers.

1. **Two conventions in one codebase.** Older code prefixes private members with `_` and declares fields with definite assignment (`field!:`). Newer code drops both and uses nullable fields with guards. autk-map is split almost evenly (481 against 542), autk-db never uses the prefix, and autk-plot mostly does. Unenforced formatting adds to the drift.
2. **Files that do too much.**
    - `map.ts` grew from 2,586 to 3,609 lines during the JupyterGIS work. It now holds layer factories, thematic encoding, hover, selection overlays, terrain and labels. Adding features there reversed earlier work that had moved the camera, picking and render paths into their own modules.
    - `db.ts` repeats the same "Database not initialized" guard 18 times, and `loadOsm` runs about 220 lines.
    - `plots/registered.ts` (1,755 lines) mixes types, the registry, validation, the drawing class and the contract checker.
3. **Inconsistent API shapes.**
    - ~~`loadVectorTiles({ id, … })` is the only loader that takes its id inside the options object. The others take `(id, options)`.~~ Fixed.
    - `queryFeatures(x, y, { layer })` calls the id `layer`.
    - autk-db use cases have four `exec` signatures: a params object, positional arguments, params plus extra arguments, and destructuring.
4. **Duplication.**
    - ~~The four `create*Layer` methods in `map.ts` repeat their render-info setup and initial thematic step.~~ Fixed.
    - Render-state uniforms and the color-selection logic are copied between the triangle, sprite and building shaders.
    - ~~The COG and GeoZarr sources share boilerplate, and GeoZarr inlines constants that COG names.~~ Fixed.
    - ~~autk-db's CSV and JSON loaders are near-copies, about 870 lines together.~~ Fixed. ~~Transaction boilerplate appears 9 times.~~ Fixed.
    - ~~Nine places escape SQL literals by hand instead of calling `quoteSqlLiteral`.~~ Fixed. All of them escaped correctly, so this was style, not a security risk.

    The shader uniforms remain. They need a larger refactor.
5. **Boilerplate comments.** `@throws Never throws.` and `@returns Nothing.` appear about 200 times. A few JSDoc examples are wrong, such as an example in `load-csv/queries.ts` that no longer matched quoted identifiers (that file has since been removed).

The review found one real bug: `isLayerType` in autk-core omitted `'background'`, a valid `LayerType`, so the guard rejected it. No source file called the guard, which limited the impact to external callers. It is fixed.

## Package notes

### autk-map: map, layers and tools

`AutkMap` carries about 120 members across ten jobs, which makes it the main maintenance risk in the codebase.

- `updateThematic` is 171 lines and `getSelectionOverlayLayers` 120. The terrain lifecycle and five layer factories also live in `map.ts`.
- Layer types are checked two ways: `instanceof` in 21 places, and `typeLayer === 'raster'` followed by a cast in others. There are 29 "look up the layer, throw if missing" blocks.
- `try { lonLatToCrs(…) } catch { return null }` appears 8 times across the map, region drawer and geometry editor.
- `updateThematic` warns and quietly turns off the color map on bad data, while nearby validation throws. There is no stated rule for warning against throwing.
- Optional fields created lazily with `??=` sit beside fields typed `| null`.

### autk-map: rendering, tiles and data sources

The new source code is careful; the cost sits in the older pipeline layer.

- The `Pipeline` base class forces four abstract hooks on every subclass. `PipelineTiles` stubs three of them, and picking pipelines inherit color-uniform state they never use.
- Several WebGPU setup functions run 115 to 174 lines, such as `_ensureSharedState` in the SSAO pipeline.
- `pipeline.ts` allocates seven uniform buffers, several holding one float. The shaders re-declare the same nine bindings by hand.
- Constructors carry long validation blocks: `createGeoZarrTileSource` is 137 lines with about 16 throws, and opacity is checked in three places.
- Names drift: `_highlightColorBuffer` binds `interactionColors`, render passes are numbered (`Pass01`) rather than named, and two files use camelCase constants.

### autk-core and autk-compute

Both are well typed and documented; the debt is internal style.

- Triangulators are static-only classes, except `triangulator-roofs.ts`, which exports functions. `TriangulatorPolylines.offset` is a mutable static, in effect global state.
- Pure logic sits in private methods of GPU classes, such as shader generation (160 lines) in `ComputeRender`. Tests reach it through string indexing and `as any`.
- The type `{ flatCoords: number[], flatIds: number[] }` is written inline 17 times, and origins are typed `number[]` rather than a pair.
- `BoundingBox` uses `minLon` and `minLat` for coordinates that are projected, and the `OSM_BASE_LAYER_ORDER` comment says buildings are excluded while the list includes them.
- autk-core warns through `console.warn` with three different prefixes; autk-compute throws.

### autk-db and autk-plot

The SQL helpers and the plot registry are good; structure is the issue.

- The use-case folders vary: some have two files, others five, and `db.ts` imports their internals directly instead of their index files. Several use cases are three-line wrappers.
- `load-parquet.ts` follows a different pattern from the rest: free functions in one file rather than a use-case folder. Its function style is arguably the better template.
- `RegisteredPlot.render` is about 247 lines, with validation closures defined inline, and `checkParts` about 220.
- Query builders are named in `SCREAMING_CASE` as arrow functions, while newer code uses camelCase functions.
- autk-db makes 88 `console` calls, which a library usually routes through a logger or leaves to the caller.

## Recommendations

Three items belonged before 5.1.0, because changing them after the release breaks callers. All three are done. The rest can wait.

**Before 5.1.0**

- [x] Change `loadVectorTiles` to take `(id, options)` like the other loaders. It is new and unreleased, so the change costs nothing now.
- [x] Derive `isLayerType` from `LAYER_TYPE_VALUES` so it accepts `'background'`.
- [x] Choose the private-member convention and record it in AGENTS.md. The newer style, with no `_` prefix and no `field!:` declarations, is the better fit.

**Cheap, any time**

- [ ] Add Prettier, or ESLint formatting rules, to `make lint`, and reformat the codebase once in its own commit.
- [ ] Add a naming-convention lint rule so new code follows the chosen style.
- [ ] Remove the `Never throws` and `Returns nothing` tags and fix the stale JSDoc examples.
- [x] Route the hand-written SQL escapes through `quoteSqlLiteral`.
- [ ] Add a lint rule against hand-written SQL escapes.

**Later refactoring**

These fit with the deferred data-source split (L.1 to L.3 in PLAN.md).

- [ ] Split `map.ts` into a layer factory, a pure thematic encoder, and selection, hover and terrain controllers.
- [ ] Add a typed `requireLayer(id, Class)` helper to replace the lookup blocks and the cast-after-type-check pattern.
- [ ] Merge the render-state uniforms into one struct with a shared WGSL include and color function, and narrow the `Pipeline` base class.
- [x] Move shared raster-source code (display bands, level choice, abort-safe bitmaps) into `tiled-raster-utils.ts`.
- [ ] Give autk-db a `ready()` accessor, break up `loadOsm`, and settle on one use-case shape. (The `withTransaction` helper is done.)
- [ ] Split `plots/registered.ts` by responsibility.
- [ ] Turn the triangulators into typed free functions with a shared mesh type, and move pure logic out of the compute GPU classes.
