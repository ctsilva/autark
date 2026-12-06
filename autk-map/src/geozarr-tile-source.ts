/**
 * @module GeoZarrTileSource
 * Raster tile source that reads named bands from a GeoZarr group.
 *
 * `createGeoZarrTileSource` returns a `CustomTileSource` for
 * `AutkMap.loadTiles`. It opens the group with `zarrita`, imported on first
 * use, trying Zarr v3 and then v2. Resolution levels come from the group's
 * multiscales metadata, or the group itself is the only level. Each level's
 * grid comes from a shared bounding box or a per-level axis-aligned affine
 * transform.
 *
 * For each XYZ tile the source picks the coarsest level that is at least as
 * fine as the tile's pixels, maps tile pixels to source pixels (reprojecting
 * from Web Mercator when needed) and fetches only the chunks those pixels
 * fall in. Decoded chunks are kept in a small LRU cache shared by all tiles of
 * the source. Tiles carry the resampled band values as raw samples for GPU
 * coloring and identify.
 */

import { createCoordinateTransform, isSupportedCrs, lonLatToCrs, reprojectBounds } from '@urban-toolkit/autk-core';
import type { Array as ZarrArray, Attributes, Chunk, DataType, NumberDataType } from 'zarrita';

import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import { resolveRasterTileSource } from './tile-source';
import type { CustomTileSource } from './tile-source';
import {
    geographicRasterFootprints, intersectRasterBounds, mercatorTileBounds, rasterTileImageData, unionGeographicRasterBounds,
} from './tiled-raster-utils';
import type { RasterBounds, RasterRange } from './tiled-raster-utils';

/** A Zarr group with named two-dimensional numeric arrays and regular spatial grids. */
export interface GeoZarrTileSourceOptions extends Omit<CustomTileSource, 'loadTile' | 'identify' | 'theme'> {
    /** HTTP(S) or root-relative URL of the Zarr group. */
    url: string;
    /** Array names in output order; each resolution level must contain these bands. */
    bands: readonly string[];
    /** Overrides the CRS in the group's geospatial metadata. */
    crs?: string;
    /** Extra HTTP headers sent with each store request. */
    headers?: HeadersInit;
    /** One display range per band. A null entry uses metadata or the array's numeric data type. */
    ranges?: readonly (RasterRange | null)[];
    /** One no-data value per band. Null preserves all finite samples. */
    noData?: readonly (number | null)[];
    /** Zero-based grayscale or RGB channels from the named bands, in display order. */
    colorBands?: readonly [number] | readonly [number, number, number];
    /** Cancels metadata requests. Each tile load receives a separate signal. */
    signal?: AbortSignal;
}

/** A resolution level as declared in the group attributes. */
interface LevelMetadata {
    /** Group-relative path of the level; empty for the group itself. */
    path: string;
    bounds?: RasterBounds;
    transform?: readonly number[];
    crs?: string;
}

/** One band array at one level. */
interface Band {
    array: ZarrArray<NumberDataType>;
    /** Array dimension index of the spatial rows. */
    row: number;
    /** Array dimension index of the spatial columns. */
    column: number;
    noData: number | null;
}

/** An opened resolution level and its grid in the source CRS. */
interface Level {
    bands: readonly Band[];
    width: number;
    height: number;
    /** Grid origin: the outer corner of pixel (0, 0). */
    x: number;
    y: number;
    /** Signed pixel size along columns and rows. */
    dx: number;
    dy: number;
    bounds: RasterBounds;
}

/** Source row and column for each tile pixel; a row of -1 means no source pixel. */
interface PixelMap {
    rows: Float64Array;
    columns: Float64Array;
}

/** The part of a tile covered by one source footprint, in Web Mercator. */
interface RasterOverlap {
    bounds: RasterBounds;
    longitudeOffset: number;
}

const MAX_PARALLEL_CHUNKS = 8;
const MAX_CACHED_CHUNKS = 64;
const MAX_CACHED_BYTES = 16 * 1024 * 1024;

/**
 * Opens named bands from a GeoZarr v2/v3 group. The spatial metadata may declare
 * a bounding box shared by a multiscales layout, or per-level axis-aligned
 * affine transforms. Each XYZ tile requests only chunks used by its pixels.
 *
 * Without `colorBands`, the image shows band 0 as grayscale when there are
 * fewer than three bands, and bands 0-2 as RGB otherwise.
 *
 * @param options Group URL, band names, display options and common tile source options.
 * @returns A custom tile source whose tiles include raw band samples.
 * @throws When the build excludes advanced tile sources, the URL, band names,
 * ranges, no-data values or `colorBands` are invalid, `options.signal`
 * aborts, the group cannot be opened, or its levels, arrays or CRS cannot be
 * used.
 */
export async function createGeoZarrTileSource(options: GeoZarrTileSourceOptions): Promise<CustomTileSource> {
    if (!ADVANCED_TILE_SOURCES) throw new Error('GeoZarr sources require the ESM or CJS build.');
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(options.url)) {
        throw new Error('A GeoZarr source requires an HTTP, HTTPS, or root-relative URL.');
    }
    if (!options.bands.length || options.bands.some(name => !isRelativeZarrPath(name) || name.includes('/'))) {
        throw new Error('A GeoZarr source requires named band arrays.');
    }
    if (options.ranges && options.ranges.length !== options.bands.length) throw new Error('Provide one GeoZarr range per band.');
    if (options.noData && (options.noData.length !== options.bands.length ||
        options.noData.some(value => value !== null && !Number.isFinite(value)))) {
        throw new Error('Provide one finite GeoZarr no-data value or null per band.');
    }
    const display = options.colorBands ?? (options.bands.length < 3 ? [0] as const : [0, 1, 2] as const);
    if (![1, 3].includes(display.length) || display.some(band => !Number.isInteger(band) || band < 0 || band >= options.bands.length)) {
        throw new Error('GeoZarr color bands must name one grayscale band or three RGB bands.');
    }
    options.signal?.throwIfAborted();
    const zarr = await import('zarrita');
    // The caller's signal cancels store requests only while the source opens;
    // tile reads afterwards use their own signals.
    let openingSignal = options.signal;
    const extraHeaders = new Headers(options.headers);
    const remote = new zarr.FetchStore(new URL(options.url, globalThis.location?.href), {
        fetch: (request) => {
            const headers = new Headers(extraHeaders);
            request.headers.forEach((value, key) => headers.set(key, value));
            const signal = openingSignal ? AbortSignal.any([openingSignal, request.signal]) : request.signal;
            return fetch(new Request(request, { headers, signal }));
        },
    });
    let levels: Level[];
    let crs: string;
    try {
        const openGroup = async (version: 'v3' | 'v2') => {
            // Public object stores may omit CORS headers on a missing optional metadata key.
            // Try the native group metadata too when the consolidated probe cannot be fetched.
            const store = await zarr.withMaybeConsolidatedMetadata(remote, { format: version }).catch((error: unknown) => {
                options.signal?.throwIfAborted();
                if (error instanceof TypeError) return remote;
                throw error;
            });
            const groupOptions = { kind: 'group', signal: options.signal } as const;
            const group = version === 'v3' ? await zarr.open.v3(store, groupOptions) : await zarr.open.v2(store, groupOptions);
            return { group, version };
        };
        const { group, version } = await openGroup('v3').catch(() => {
            options.signal?.throwIfAborted();
            return openGroup('v2');
        });
        const attributes = record(group.attrs);
        const metadata = readLevels(attributes);
        const dimensions = attributes['spatial:dimensions'];
        levels = await Promise.all(metadata.map(async (level) => {
            const arrayOptions = { kind: 'array', signal: options.signal } as const;
            const arrays = await Promise.all(options.bands.map(name => {
                const location = group.resolve(level.path ? `${level.path}/${name}` : name);
                return version === 'v3' ? zarr.open.v3(location, arrayOptions) : zarr.open.v2(location, arrayOptions);
            }));
            return buildLevel(level, arrays, dimensions, options.noData);
        }));
        crs = readCrs(attributes, metadata, levels, options.crs);
    } finally {
        openingSignal = undefined;
    }
    options.signal?.throwIfAborted();
    // Coarsest first, so the first level fine enough for a tile is also the cheapest.
    levels.sort((a, b) => Math.abs(b.dx * b.dy) - Math.abs(a.dx * a.dy));
    const finest = levels[levels.length - 1]!;
    const ranges = finest.bands.map((band, index) => displayRange(band.array, options.ranges?.[index]));
    const bounds = unionBounds(levels.map(level => level.bounds));
    const fromMercator = crs === 'EPSG:3857' ? undefined : createCoordinateTransform('EPSG:3857', crs);
    const footprints = crs === 'EPSG:4326' ? geographicRasterFootprints(bounds) : undefined;
    const geographic = footprints ? unionGeographicRasterBounds(footprints.map(part => part.bounds))
        : reprojectBounds(bounds, crs, 'EPSG:4326');
    // Web Mercator areas that may hold data, used to skip tiles outside the source.
    const envelopes = footprints?.map(({ mercator, longitudeOffset }) => ({ bounds: mercator, longitudeOffset })) ?? [{
        bounds: fromMercator ? [
            ...lonLatToCrs('EPSG:3857', geographic[0], geographic[1]),
            ...lonLatToCrs('EPSG:3857', geographic[2], geographic[3]),
        ] as const : bounds,
        longitudeOffset: 0,
    }];
    const size = options.tileSize ?? 256;
    const cache = new ChunkCache();
    const source: CustomTileSource = {
        attribution: options.attribution,
        minZoom: options.minZoom,
        maxZoom: options.maxZoom,
        tileSize: size,
        bounds: options.bounds ?? [
            Math.max(-180, geographic[0]), Math.max(-90, geographic[1]),
            Math.min(180, geographic[2]), Math.min(90, geographic[3]),
        ],
        async loadTile(z, x, y, signal) {
            signal.throwIfAborted();
            const tileBounds = mercatorTileBounds({ z, x, y });
            const overlaps = envelopes.flatMap(({ bounds, longitudeOffset }) => {
                const overlap = intersectRasterBounds(tileBounds, bounds);
                return overlap ? [{ bounds: overlap, longitudeOffset }] : [];
            });
            if (!overlaps.length) return null;
            const mx = (tileBounds[2] - tileBounds[0]) / size;
            const my = (tileBounds[3] - tileBounds[1]) / size;
            // Tile pixel size in source units, estimated from each overlap's projected extent.
            let sourceDx = Infinity, sourceDy = Infinity;
            for (const { bounds: overlap } of overlaps) {
                const projected = fromMercator ? reprojectBounds(overlap, 'EPSG:3857', crs) : overlap;
                sourceDx = Math.min(sourceDx, (projected[2] - projected[0]) / (overlap[2] - overlap[0]) * mx);
                sourceDy = Math.min(sourceDy, (projected[3] - projected[1]) / (overlap[3] - overlap[1]) * my);
            }
            const level = levels.find(level => Math.abs(level.dx) <= sourceDx * 1.000001 && Math.abs(level.dy) <= sourceDy * 1.000001) ?? finest;
            const pixels = mapPixels(level, tileBounds, overlaps, size, fromMercator);
            const bands: Float32Array[] = [];
            // Limit chunk reads across bands even when a tile covers many source chunks.
            for (const band of level.bands) bands.push(await readBand(band, pixels, signal, cache));
            signal.throwIfAborted();
            if (!bands.some(band => band.some(Number.isFinite))) return null;

            const image = await createImageBitmap(rasterTileImageData(bands, ranges, display, size));
            if (signal.aborted) {
                image.close();
                signal.throwIfAborted();
            }
            return { image, raw: { width: size, height: size, crs: 'EPSG:3857', bounds: tileBounds, bands } };
        },
    };
    resolveRasterTileSource(source);
    return source;
}

/** True for a relative path of nonempty segments that are not `.` or `..` and contain no `\`, `?`, `#` or `%`. */
function isRelativeZarrPath(path: unknown): path is string {
    return typeof path === 'string' && path.split('/').every(segment =>
        segment.length > 0 && segment !== '.' && segment !== '..' && !/[\\?#%]/.test(segment));
}

/** The value as an attribute object, or an empty object when it is not one. */
function record(value: unknown): Attributes {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Attributes : {};
}

function numericArray(value: unknown, length: number): number[] | undefined {
    return Array.isArray(value) && value.length === length
        && value.every(entry => typeof entry === 'number' && Number.isFinite(entry)) ? value as number[] : undefined;
}

function rasterBounds(value: unknown): RasterBounds | undefined {
    const values = numericArray(value, 4);
    if (!values || values[0] >= values[2] || values[1] >= values[3]) return undefined;
    return [values[0], values[1], values[2], values[3]];
}

/**
 * Lists the resolution levels from `multiscales.layout`, from the first
 * `multiscales[].datasets`, or, without either, the group itself.
 */
function readLevels(attrs: Attributes): LevelMetadata[] {
    const multi = attrs.multiscales;
    const layout = record(multi).layout;
    const datasets = Array.isArray(multi) ? record(multi[0]).datasets : undefined;
    const bbox = rasterBounds(attrs['spatial:bbox'] ?? attrs.bounds);
    const entries = Array.isArray(layout) ? layout : Array.isArray(datasets) ? datasets : [attrs];
    if (!entries.length) throw new Error('The GeoZarr multiscale metadata has no levels.');
    return entries.map((value) => {
        const entry = record(value);
        const rawPath = entry.asset ?? entry.path ?? '';
        const path = rawPath === '.' ? '' : rawPath;
        if (path !== '' && !isRelativeZarrPath(path)) throw new Error('A GeoZarr resolution level has an invalid array path.');
        const bounds = rasterBounds(entry['spatial:bbox']) ?? bbox;
        const affine = entry['spatial:transform'] ?? attrs['spatial:transform'];
        // Layout levels share the declared bounding box. Their individual transform may have rounded resolutions.
        const transform = Array.isArray(layout) && bounds ? undefined : numericArray(affine, 6);
        if (affine !== undefined && !transform && !(Array.isArray(layout) && bounds)) {
            throw new Error('A GeoZarr spatial transform must contain six finite affine coefficients.');
        }
        return { path, bounds, transform, crs: typeof entry.crs === 'string' ? entry.crs : undefined };
    });
}

/** Checks a level's band arrays and derives its grid from the transform or bounding box. */
function buildLevel(
    metadata: LevelMetadata, arrays: readonly ZarrArray<DataType>[], dimensions: unknown,
    noData?: readonly (number | null)[],
): Level {
    const bands = arrays.map((array, index): Band => {
        if (!array.is('number') || array.shape.length !== 2 || array.shape.some(value => !Number.isSafeInteger(value) || value < 1)
            || array.chunks.length !== 2 || array.chunks.some(value => !Number.isSafeInteger(value) || value < 1)) {
            throw new Error(`GeoZarr band '${array.path}' must be a nonempty two-dimensional numeric array.`);
        }
        const attributes = record(array.attrs);
        // Locate the declared spatial dimensions by name; otherwise assume [row, column].
        const names = array.dimensionNames ?? attributes._ARRAY_DIMENSIONS;
        const row = Array.isArray(dimensions) && dimensions.length === 2 && Array.isArray(names) ? names.indexOf(dimensions[0]) : 0;
        const column = Array.isArray(dimensions) && dimensions.length === 2 && Array.isArray(names) ? names.indexOf(dimensions[1]) : 1;
        if (row < 0 || column < 0 || row === column) throw new Error(`GeoZarr band '${array.path}' lacks the declared spatial dimensions.`);
        const fill = attributes._FillValue ?? attributes.missing_value;
        const missing = noData ? noData[index] ?? null : typeof fill === 'number' ? fill : null;
        return { array, row, column, noData: missing !== null && array.dtype === 'float32' ? Math.fround(missing) : missing };
    });
    const first = bands[0]!;
    const width = first.array.shape[first.column]!;
    const height = first.array.shape[first.row]!;
    if (bands.some(({ array, row, column }) => array.shape[column] !== width || array.shape[row] !== height)) {
        throw new Error('GeoZarr bands at the same resolution must share their spatial shape.');
    }
    const { bounds, transform } = metadata;
    if (transform) {
        const [dx, shearX, x, shearY, dy, y] = transform;
        if (shearX !== 0 || shearY !== 0 || dx === 0 || dy === 0) {
            throw new Error('GeoZarr tiles require an axis-aligned spatial transform with nonzero scales.');
        }
        const endX = x + dx * width, endY = y + dy * height;
        const affineBounds: RasterBounds = [Math.min(x, endX), Math.min(y, endY), Math.max(x, endX), Math.max(y, endY)];
        return { bands, width, height, x, y, dx, dy, bounds: affineBounds };
    }
    if (!bounds) throw new Error('GeoZarr levels need a spatial bounding box or an axis-aligned spatial transform.');
    return {
        bands, width, height, bounds, x: bounds[0], y: bounds[3],
        dx: (bounds[2] - bounds[0]) / width, dy: (bounds[1] - bounds[3]) / height,
    };
}

/**
 * Picks the CRS from the override or the group metadata. Without a declared
 * CRS, bounds that fit [-180, 180] or [0, 360] by [-90, 90] are taken as WGS 84.
 */
function readCrs(attrs: Attributes, metadata: LevelMetadata[], levels: Level[], override?: string): string {
    const declared = override ?? attrs['proj:code'] ?? attrs['proj:wkt2'] ?? attrs.crs ?? metadata.find(level => level.crs)?.crs ??
        attrs.spatial_ref ?? attrs.proj4 ?? attrs.proj4_params;
    if (isSupportedCrs(declared)) return declared;
    const [minX, minY, maxX, maxY] = unionBounds(levels.map(level => level.bounds));
    if (declared === undefined && minX >= -180 && minY >= -90 && maxY <= 90 &&
        (maxX <= 180 || (minX >= 0 && maxX <= 360))) return 'EPSG:4326';
    throw new Error('GeoZarr needs a supported CRS in its metadata or a CRS override.');
}

function unionBounds(bounds: readonly RasterBounds[]): RasterBounds {
    return [
        Math.min(...bounds.map(level => level[0])), Math.min(...bounds.map(level => level[1])),
        Math.max(...bounds.map(level => level[2])), Math.max(...bounds.map(level => level[3])),
    ];
}

/** Display range from the override, then `valid_range` or `valid_min`/`valid_max`, then the data type. */
function displayRange(array: ZarrArray<NumberDataType>, override?: RasterRange | null): RasterRange {
    const attrs = record(array.attrs);
    const metadata = numericArray(attrs.valid_range, 2) ?? numericArray([attrs.valid_min, attrs.valid_max], 2);
    const range = override ?? metadata;
    if (range && range.length === 2 && range.every(Number.isFinite) && range[0] < range[1]) return [range[0], range[1]];
    if (override) throw new Error('GeoZarr display ranges must be finite and increasing.');
    const integer = /^(u?)int(8|16|32)$/.exec(array.dtype);
    if (!integer) return [0, 1];
    const bits = Number(integer[2]);
    return integer[1] ? [0, 2 ** bits - 1] : [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1];
}

/** Finds the level pixel under the center of each tile pixel. */
function mapPixels(
    level: Level, tile: RasterBounds, overlaps: readonly RasterOverlap[], size: number,
    project?: ReturnType<typeof createCoordinateTransform>,
): PixelMap {
    const rows = new Float64Array(size * size).fill(-1);
    const columns = new Float64Array(size * size);
    const dx = (tile[2] - tile[0]) / size;
    const dy = (tile[3] - tile[1]) / size;
    for (const { bounds: overlap, longitudeOffset } of overlaps) {
        for (let row = 0; row < size; row++) {
            const my = tile[3] - (row + 0.5) * dy;
            if (my < overlap[1] || my > overlap[3]) continue;
            for (let column = 0; column < size; column++) {
                const mx = tile[0] + (column + 0.5) * dx;
                if (mx < overlap[0] || mx >= overlap[2]) continue;
                const [x, y] = project ? project([mx, my]) : [mx, my];
                const sourceColumn = Math.floor((x + longitudeOffset - level.x) / level.dx);
                const sourceRow = Math.floor((y - level.y) / level.dy);
                if (!(sourceColumn >= 0 && sourceColumn < level.width && sourceRow >= 0 && sourceRow < level.height)) continue;
                const pixel = row * size + column;
                rows[pixel] = sourceRow;
                columns[pixel] = sourceColumn;
            }
        }
    }
    return { rows, columns };
}

/**
 * Reads one band for the mapped tile pixels. Pixels are grouped by chunk, and
 * chunks are fetched in batches of MAX_PARALLEL_CHUNKS unless cached.
 */
async function readBand(band: Band, pixels: PixelMap, signal: AbortSignal, cache: ChunkCache): Promise<Float32Array> {
    const { array, row, column } = band;
    const chunkRows = array.chunks[row]!;
    const chunkColumns = array.chunks[column]!;
    const output = new Float32Array(pixels.rows.length).fill(NaN);
    const addressed = new Map<string, { indices: number[]; pixels: number[] }>();
    for (let index = 0; index < pixels.rows.length; index++) {
        const y = pixels.rows[index]!;
        if (y < 0) continue;
        const x = pixels.columns[index]!;
        const chunkY = Math.floor(y / chunkRows);
        const chunkX = Math.floor(x / chunkColumns);
        const id = `${array.path}|${chunkY}/${chunkX}`;
        let read = addressed.get(id);
        if (!read) {
            read = { indices: row === 0 ? [chunkY, chunkX] : [chunkX, chunkY], pixels: [] };
            addressed.set(id, read);
        }
        read.pixels.push(index);
    }

    const entries = [...addressed];
    for (let batch = 0; batch < entries.length; batch += MAX_PARALLEL_CHUNKS) {
        signal.throwIfAborted();
        await Promise.all(entries.slice(batch, batch + MAX_PARALLEL_CHUNKS).map(async ([id, { indices, pixels: requests }]) => {
            let chunk = cache.get(id);
            if (!chunk) {
                chunk = await array.getChunk(indices, { signal });
                signal.throwIfAborted();
                cache.set(id, chunk);
            }
            for (const pixel of requests) {
                const chunkRow = pixels.rows[pixel]! % chunkRows;
                const chunkColumn = pixels.columns[pixel]! % chunkColumns;
                const value = chunk.data[chunkRow * chunk.stride[row]! + chunkColumn * chunk.stride[column]!]!;
                if (Number.isFinite(Math.fround(value)) && value !== band.noData) output[pixel] = value;
            }
        }));
    }
    return output;
}

/**
 * Shares completed chunks between nearby XYZ tiles without coupling their cancellation.
 * Least recently used chunks are evicted past MAX_CACHED_CHUNKS or MAX_CACHED_BYTES.
 */
class ChunkCache {
    private readonly chunks = new Map<string, Chunk<NumberDataType>>();
    private bytes = 0;

    get(id: string): Chunk<NumberDataType> | undefined {
        const chunk = this.chunks.get(id);
        if (chunk) {
            this.chunks.delete(id);
            this.chunks.set(id, chunk);
        }
        return chunk;
    }

    set(id: string, chunk: Chunk<NumberDataType>): void {
        const previous = this.chunks.get(id);
        if (previous) this.bytes -= previous.data.byteLength;
        this.chunks.set(id, chunk);
        this.bytes += chunk.data.byteLength;
        while (this.chunks.size > MAX_CACHED_CHUNKS || this.bytes > MAX_CACHED_BYTES) {
            const oldest = this.chunks.keys().next().value;
            if (oldest === undefined) break;
            this.bytes -= this.chunks.get(oldest)!.data.byteLength;
            this.chunks.delete(oldest);
        }
    }
}
