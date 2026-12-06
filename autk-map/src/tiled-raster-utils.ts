import { lonLatToCrs } from '@urban-toolkit/autk-core';
import { tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';

export type RasterBounds = readonly [minX: number, minY: number, maxX: number, maxY: number];
export type RasterRange = readonly [min: number, max: number];

export interface GeographicRasterFootprint {
    bounds: RasterBounds;
    mercator: RasterBounds;
    /** Add this to a longitude in the tile's world to locate the source pixel. */
    longitudeOffset: number;
}

/** Splits a geographic source into the intervals that overlap the XYZ world. */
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

/** Smallest longitude interval containing the footprints, with west > east across the antimeridian. */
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

export function mercatorTileBounds(tile: TileIndex): RasterBounds {
    const { minX, minY, maxX, maxY } = tileMercatorBounds(tile);
    return [minX, minY, maxX, maxY];
}

export function intersectRasterBounds(a: RasterBounds, b: RasterBounds): RasterBounds | null {
    const x0 = Math.max(a[0], b[0]), y0 = Math.max(a[1], b[1]);
    const x1 = Math.min(a[2], b[2]), y1 = Math.min(a[3], b[3]);
    return x0 < x1 && y0 < y1 ? [x0, y0, x1, y1] : null;
}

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
