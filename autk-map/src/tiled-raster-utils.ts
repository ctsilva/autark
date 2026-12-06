/**
 * @module TiledRasterUtils
 * Shared reading, geometry and color helpers for the COG and GeoZarr tile sources.
 *
 * Both sources read georeferenced grids and resample them into Web Mercator
 * XYZ tiles. Only how they open a file and fetch its pixels differs. This
 * module holds the rest:
 *
 * - Option checks: the source URL, display bands and display ranges.
 * - Grid geometry: splitting a geographic grid into pieces that fit the
 *   [-180, 180] longitude range, their WGS 84 extent, rectangle union and
 *   intersection, and the pixel centers of a tile.
 * - Reading: choosing the resolution level for a tile, visiting the tile
 *   pixels inside a source footprint, and running reads with a bounded number
 *   in flight.
 * - Output: turning resampled float bands into an RGBA `ImageData`, and
 *   building the `CustomTileSource` that returns both the image and the raw bands.
 */

import { lonLatToCrs } from '@urban-toolkit/autk-core';
import { tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';
import { resolveRasterTileSource } from './tile-source';
import type { CustomTileSource, RawTileSamples } from './tile-source';

/** Output tile edge in pixels when a source does not set `tileSize`. */
export const DEFAULT_RASTER_TILE_SIZE = 256;

/** Lets a level whose resolution equals the target, up to rounding, still be chosen. */
export const LEVEL_RESOLUTION_TOLERANCE = 1.000001;

/** Axis-aligned rectangle `[minX, minY, maxX, maxY]` in some CRS. */
export type RasterBounds = readonly [minX: number, minY: number, maxX: number, maxY: number];
/** Value range `[min, max]` mapped linearly to 0-255 for display. */
export type RasterRange = readonly [min: number, max: number];

/** One piece of a geographic raster that lies within the [-180, 180] longitude range. */
export interface GeographicRasterFootprint {
    /** Extent in WGS 84 degrees, clipped to [-180, 180]. */
    bounds: RasterBounds;
    /** The same extent in Web Mercator meters. */
    mercator: RasterBounds;
    /** Add this to a longitude in the tile's world to locate the source pixel. */
    longitudeOffset: number;
}

/**
 * Splits a geographic source into the intervals that overlap the XYZ world.
 *
 * A grid spanning [0, 360] yields one piece for [0, 180] and one, with a
 * `longitudeOffset` of 360, for [-180, 0].
 *
 * @param bounds Source extent in WGS 84 degrees.
 * @returns The pieces that overlap [-180, 180]; empty when none do.
 */
export function geographicRasterFootprints(bounds: RasterBounds): GeographicRasterFootprint[] {
    const [west, south, east, north] = bounds;
    const footprints: GeographicRasterFootprint[] = [];
    // Geographic grids may use [-180, 180] or extend east to 360.
    for (const longitudeOffset of [0, 360]) {
        const left = Math.max(-180, west - longitudeOffset);
        const right = Math.min(180, Math.min(east, west + 360) - longitudeOffset);
        if (left < right) {
            footprints.push({
                bounds: [left, south, right, north],
                mercator: [...lonLatToCrs('EPSG:3857', left, south), ...lonLatToCrs('EPSG:3857', right, north)],
                longitudeOffset,
            });
        }
    }
    return footprints;
}

/**
 * Smallest longitude interval containing the footprints, with west > east across the antimeridian.
 *
 * The interval is found by leaving out the largest longitude gap between the
 * footprints, including the gap that wraps around the antimeridian.
 *
 * @param bounds Footprint extents in WGS 84 degrees.
 * @returns The combined extent, with latitudes clamped to [-90, 90].
 * @throws When no footprint has a nonempty longitude range within [-180, 180].
 */
export function unionGeographicRasterBounds(bounds: readonly RasterBounds[]): RasterBounds {
    const intervals = bounds.map(([west, , east]) => [Math.max(-180, west), Math.min(180, east)] as const)
        .filter(([west, east]) => west < east).sort((a, b) => a[0] - b[0]);
    if (!intervals.length) throw new Error('Raster bounds do not overlap the geographic tile grid.');
    let right = intervals[0]![1];
    let west = intervals[0]![0];
    let east = right;
    let largestGap = 0;
    for (const [left, end] of intervals.slice(1)) {
        const gap = left - right;
        if (gap > largestGap) {
            largestGap = gap;
            west = left;
            east = right;
        }
        right = Math.max(right, end);
    }
    if (360 + intervals[0]![0] - right >= largestGap) {
        west = intervals[0]![0];
        east = right;
    }
    return [west, Math.max(-90, Math.min(...bounds.map(bound => bound[1]))),
        east, Math.min(90, Math.max(...bounds.map(bound => bound[3])))];
}

/**
 * Web Mercator extent of an XYZ tile.
 *
 * @param tile The tile.
 * @returns `[minX, minY, maxX, maxY]` in meters.
 */
export function mercatorTileBounds(tile: TileIndex): RasterBounds {
    const { minX, minY, maxX, maxY } = tileMercatorBounds(tile);
    return [minX, minY, maxX, maxY];
}

/**
 * Intersection of two rectangles in the same CRS.
 *
 * @param a First rectangle.
 * @param b Second rectangle.
 * @returns The overlap, or `null` when it has no area.
 */
export function intersectRasterBounds(a: RasterBounds, b: RasterBounds): RasterBounds | null {
    const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]);
    const x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]);
    return x0 < x1 && y0 < y1 ? [x0, y0, x1, y1] : null;
}

/**
 * Builds the display image for a square tile from float bands.
 *
 * Each displayed band is scaled linearly from its range to 0-255. A pixel is
 * transparent when any displayed band is not finite there.
 *
 * @param bands Band values, row-major, `size * size` each.
 * @param ranges Display range for each entry in `bands`.
 * @param display One band index for grayscale or three for RGB.
 * @param size Tile width and height in pixels.
 * @returns The RGBA image.
 */
export function rasterTileImageData(bands: readonly Float32Array[], ranges: readonly RasterRange[], display: readonly number[], size: number): ImageData {
    const pixels = new Uint8ClampedArray(size * size * 4);
    const rgb = display.length === 1 ? [display[0]!, display[0]!, display[0]!] : display;
    for (let i = 0; i < size * size; i++) {
        const offset = i * 4;
        let valid = true;
        for (let c = 0; c < 3; c++) {
            const channel = rgb[c]!;
            const value = bands[channel]![i]!;
            if (!Number.isFinite(value)) { valid = false; break; }
            const [low, high] = ranges[channel]!;
            pixels[offset + c] = 255 * (value - low) / (high - low);
        }
        pixels[offset + 3] = valid ? 255 : 0;
    }
    return new ImageData(pixels, size, size);
}
/** Pixel centers shared by raster readers and the upload-time band resampler. */
export function rasterPixelGrid(
    bounds: readonly [number, number, number, number], width: number, height: number,
    transform?: ((point: [number, number]) => number[]) | null, separable = false,
) {
    const dx = (bounds[2] - bounds[0]) / width, dy = (bounds[3] - bounds[1]) / height;
    const x = (column: number) => bounds[0] + (column + 0.5) * dx;
    const y = (row: number) => bounds[3] - (row + 0.5) * dy;
    if (!transform) return { x, y, project: (column: number, row: number) => [x(column), y(row)] };
    if (!separable) return { x, y, project: (column: number, row: number) => transform([x(column), y(row)]) };
    // Geographic and Mercator axes are independent. Transform each axis once
    // without approximating the CRS transform or its nonlinear latitude axis.
    const X = Float64Array.from({ length: width }, (_, column) => transform([x(column), y(0)])[0]);
    const Y = Float64Array.from({ length: height }, (_, row) => transform([x(0), y(row)])[1]);
    return { x, y, project: (column: number, row: number) => [X[column], Y[row]] };
}

/** True for CRSs whose axes transform independently of each other, so {@link rasterPixelGrid} can use its separable path. */
export function isSeparableCrs(crs: string): boolean {
    return crs === 'EPSG:4326' || crs === 'EPSG:3395';
}

/**
 * Checks that a source URL is HTTP, HTTPS or root-relative.
 *
 * @param url URL to check.
 * @param message Error message for an invalid URL.
 * @throws With `message` when the URL has another scheme or is protocol-relative.
 */
export function requireHttpUrl(url: string, message: string): void {
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(url)) throw new Error(message);
}

/**
 * Resolves the bands shown in the display image.
 *
 * Without `colorBands`, band 0 is shown as grayscale when there are fewer than
 * three bands, and bands 0-2 as RGB otherwise.
 *
 * @param colorBands Bands chosen by the caller.
 * @param bandCount Number of bands the source exposes.
 * @param message Error message for an invalid choice.
 * @returns One band index for grayscale or three for RGB.
 * @throws With `message` unless the choice names one or three existing bands.
 */
export function resolveDisplayBands(
    colorBands: readonly number[] | undefined, bandCount: number, message: string,
): readonly number[] {
    const display = colorBands ?? (bandCount < 3 ? [0] : [0, 1, 2]);
    if (![1, 3].includes(display.length) || display.some(band => !Number.isInteger(band) || band < 0 || band >= bandCount)) {
        throw new Error(message);
    }
    return display;
}

/**
 * Checks a display range given by the caller.
 *
 * @param range The range.
 * @param message Error message for an invalid range.
 * @returns The range.
 * @throws With `message` unless the range contains exactly two finite, increasing values.
 */
export function checkRasterRange(range: RasterRange, message: string): RasterRange {
    const [min, max] = range;
    if (range.length !== 2 || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) throw new Error(message);
    return [min, max];
}

/**
 * Default display range for an integer sample type: its full range of values.
 *
 * @param bits Bits per sample.
 * @param signed Whether the type is signed.
 * @returns `[0, 2^bits - 1]` for unsigned types, `[-2^(bits-1), 2^(bits-1) - 1]` for signed ones.
 */
export function integerRasterRange(bits: number, signed: boolean): RasterRange {
    return signed ? [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1] : [0, 2 ** bits - 1];
}

/**
 * The no-data value as stored in the samples. Float32 samples hold it rounded
 * to float32, so a comparison with the unrounded value would never match.
 *
 * @param noData No-data value, or null for none.
 * @param float32 Whether the samples are float32.
 * @returns The value to compare samples with.
 */
export function storedNoData(noData: number | null, float32: boolean): number | null {
    return noData !== null && float32 ? Math.fround(noData) : noData;
}

/**
 * Smallest rectangle containing all the given rectangles, in one CRS.
 *
 * @param bounds Rectangles to combine; at least one.
 * @returns Their union.
 */
export function unionRasterBounds(bounds: readonly RasterBounds[]): RasterBounds {
    return [
        Math.min(...bounds.map(bound => bound[0])), Math.min(...bounds.map(bound => bound[1])),
        Math.max(...bounds.map(bound => bound[2])), Math.max(...bounds.map(bound => bound[3])),
    ];
}

/**
 * Estimates a tile pixel's size in source CRS units over part of the tile.
 *
 * @param tile The tile's Web Mercator extent.
 * @param size Tile edge in pixels.
 * @param overlap Part of the tile covered by the source, in Web Mercator.
 * @param projectedOverlap The same overlap in the source CRS.
 * @returns Pixel width and height in source units.
 */
export function tilePixelSizeInSource(tile: RasterBounds, size: number, overlap: RasterBounds, projectedOverlap: RasterBounds): [number, number] {
    return [
        (projectedOverlap[2] - projectedOverlap[0]) / (overlap[2] - overlap[0]) * (tile[2] - tile[0]) / size,
        (projectedOverlap[3] - projectedOverlap[1]) / (overlap[3] - overlap[1]) * (tile[3] - tile[1]) / size,
    ];
}

/**
 * Chooses the coarsest resolution level that is at least as fine as the tile.
 *
 * @param levels Levels sorted coarsest first.
 * @param pixelSize Level pixel width and height, as positive numbers in source units.
 * @param target Tile pixel size in source units, from {@link tilePixelSizeInSource}.
 * @param finest Level used when none is fine enough.
 * @returns The chosen level.
 */
export function chooseResolutionLevel<Level>(
    levels: readonly Level[], pixelSize: (level: Level) => readonly [number, number], target: readonly [number, number], finest: Level,
): Level {
    return levels.find((level) => {
        const [x, y] = pixelSize(level);
        return x <= target[0] * LEVEL_RESOLUTION_TOLERANCE && y <= target[1] * LEVEL_RESOLUTION_TOLERANCE;
    }) ?? finest;
}

/**
 * Visits each tile pixel whose center lies inside `overlap`, with the center in the source CRS.
 *
 * @param grid Pixel centers of the tile, from {@link rasterPixelGrid}.
 * @param size Tile edge in pixels.
 * @param overlap Part of the tile to visit, in Web Mercator.
 * @param visit Called with the pixel's index in row-major order and its center in the source CRS.
 */
export function forEachTilePixel(
    grid: ReturnType<typeof rasterPixelGrid>, size: number, overlap: RasterBounds,
    visit: (index: number, sourceX: number, sourceY: number) => void,
): void {
    for (let row = 0; row < size; row++) {
        const y = grid.y(row);
        if (y < overlap[1] || y >= overlap[3]) continue;
        for (let column = 0; column < size; column++) {
            const x = grid.x(column);
            if (x < overlap[0] || x >= overlap[2]) continue;
            const [sourceX, sourceY] = grid.project(column, row);
            visit(row * size + column, sourceX!, sourceY!);
        }
    }
}

/**
 * Runs `read` for every item with at most `limit` calls in flight. A new call
 * starts as soon as one finishes. The first failure rejects the returned promise
 * and stops scheduling reads. Reads already in flight can finish.
 *
 * @param items Items to read.
 * @param limit Most concurrent calls.
 * @param read Reads one item.
 */
export async function readWithLimit<T>(items: Iterable<T>, limit: number, read: (item: T) => Promise<void>): Promise<void> {
    const pending = items[Symbol.iterator]();
    let failed = false;
    const worker = async () => {
        try {
            while (!failed) {
                const next = pending.next();
                if (next.done) return;
                await read(next.value);
            }
        } catch (error) {
            failed = true;
            throw error;
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, limit) }, worker));
}

/** Inputs to {@link createRawRasterTileSource}. */
export interface RawRasterTileSourceOptions extends Pick<CustomTileSource, 'attribution' | 'minZoom' | 'maxZoom' | 'sampling' | 'identify'> {
    /** Geographic extent of the data. */
    bounds: NonNullable<CustomTileSource['bounds']>;
    /** Tile edge in pixels. */
    size: number;
    /** Display range of each band. */
    ranges: readonly RasterRange[];
    /** Bands shown in the image, from {@link resolveDisplayBands}. */
    display: readonly number[];
    /** Reads the resampled bands of one Web Mercator tile, or null when the tile has no data. */
    loadRawTile: NonNullable<CustomTileSource['loadRawTile']>;
}

/**
 * Builds and validates a tile source whose tiles carry both raw bands and a display image.
 *
 * `loadTile` reads the raw bands and draws them with {@link rasterTileImageData}.
 * When the request is canceled while the image is created, the image is
 * closed before the cancellation is rethrown, so no bitmap leaks.
 *
 * @param options Source options, the raw reader and the display settings.
 * @returns The tile source.
 * @throws If the common tile source options are invalid.
 */
export function createRawRasterTileSource(options: RawRasterTileSourceOptions): CustomTileSource {
    const { loadRawTile, ranges, display, size } = options;
    const source: CustomTileSource = {
        attribution: options.attribution,
        bounds: options.bounds,
        minZoom: options.minZoom,
        maxZoom: options.maxZoom,
        tileSize: size,
        ...(options.sampling ? { sampling: options.sampling } : {}),
        loadRawTile,
        async loadTile(z, x, y, signal) {
            const raw: RawTileSamples | null = await loadRawTile(z, x, y, signal);
            if (!raw) return null;
            const image = await createImageBitmap(rasterTileImageData(raw.bands, ranges, display, size));
            if (signal.aborted) {
                image.close();
                signal.throwIfAborted();
            }
            return { image, raw };
        },
        ...(options.identify ? { identify: options.identify } : {}),
    };
    resolveRasterTileSource(source);
    return source;
}
