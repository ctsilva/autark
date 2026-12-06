/**
 * @module TiledRasterUtils
 * Shared geometry and color helpers for the COG and GeoZarr tile sources.
 *
 * Both sources read georeferenced grids and resample them into Web Mercator
 * XYZ tiles. This module holds the parts they share: splitting a geographic
 * grid into pieces that fit the [-180, 180] longitude range, computing the
 * WGS 84 extent of those pieces, rectangle intersection, and turning
 * resampled float bands into an RGBA `ImageData` for display. It also
 * names the default tile size and the tolerance used to choose a resolution level.
 */

import { lonLatToCrs } from '@urban-toolkit/autk-core';
import { tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';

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
