/**
 * @module RasterTileSamples
 * Validation and point lookup for the raw band values that tiles carry.
 *
 * A custom tile source may return raw samples (float bands in some CRS) along
 * with a tile's image. `TileLayer` checks them with `locateTileSamples` when
 * the tile is loaded, which also fills in their bounds, and later reads the
 * value under a map position with `sampleTileBands`.
 */

import { isSupportedCrs, lonLatToCrs, reprojectBounds } from '@urban-toolkit/autk-core';
import { tileMercatorBounds, type TileIndex } from './tile-index';
import { TileLoadError } from './tile-loader';
import type { RawTileSamples } from './tile-source';

/** Raw tile samples whose bounds are known. */
export type LocatedTileSamples = RawTileSamples & { readonly bounds: NonNullable<RawTileSamples['bounds']> };

/** The original band values sampled from a displayed tile, before any color treatment. */
export interface RasterTileSample {
    /** The tile the values were read from. */
    readonly tile: TileIndex;
    /** Pixel position within the raw samples. */
    readonly pixel: readonly [column: number, row: number];
    /** One value per band; `null` for no data. */
    readonly values: readonly (number | null)[];
}

/**
 * Validates raw data once, when the tile enters the cache.
 *
 * @param tile The tile the samples belong to.
 * @param raw Samples returned by the tile source.
 * @returns The samples with bounds; without declared bounds, the tile's extent in the sample CRS.
 * @throws {TileLoadError} A permanent error when the dimensions, bands, CRS,
 * no-data values or bounds are invalid.
 */
export function locateTileSamples(tile: TileIndex, raw: RawTileSamples): LocatedTileSamples {
    const { width, height, bands, crs, noData } = raw;
    const size = width * height;
    if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1
        || !Number.isSafeInteger(size) || !bands.length || bands.some(band => !(band instanceof Float32Array) || band.length !== size)
        || typeof crs !== 'string' || !isSupportedCrs(crs) || (Array.isArray(noData) && noData.length !== bands.length)) {
        throw new TileLoadError('Tile raw bands, dimensions, CRS, or no-data values are invalid.', { permanent: true });
    }

    const { minX, minY, maxX, maxY } = tileMercatorBounds(tile);
    const bounds = raw.bounds ?? (crs === 'EPSG:3857' ? [minX, minY, maxX, maxY] as const
        : reprojectBounds([minX, minY, maxX, maxY], 'EPSG:3857', crs));
    if (bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
        throw new TileLoadError('Tile raw sample bounds must be a finite, nonempty rectangle.', { permanent: true });
    }
    return { ...raw, bounds };
}

/**
 * Samples at nearest pixel resolution in the raw sample CRS.
 *
 * @param tile The tile, copied into the result.
 * @param raw Located samples of the tile.
 * @param longitude Longitude in degrees.
 * @param latitude Latitude in degrees.
 * @returns The band values at the position, or `null` when it is outside the samples' bounds.
 */
export function sampleTileBands(tile: TileIndex, raw: LocatedTileSamples, longitude: number, latitude: number): RasterTileSample | null {
    const [minX, minY, maxX, maxY] = raw.bounds;
    const [x, y] = lonLatToCrs(raw.crs, longitude, latitude);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < minX || x > maxX || y < minY || y > maxY) return null;
    const column = Math.min(raw.width - 1, Math.floor((x - minX) / (maxX - minX) * raw.width));
    const row = Math.min(raw.height - 1, Math.floor((maxY - y) / (maxY - minY) * raw.height));
    const index = row * raw.width + column;
    const values = raw.bands.map((band, bandIndex) => {
        const value = band[index]!;
        const noData = typeof raw.noData === 'number' ? raw.noData : raw.noData?.[bandIndex];
        return !Number.isFinite(value) || (typeof noData === 'number' && value === Math.fround(noData)) ? null : value;
    });
    return { tile, pixel: [column, row], values };
}
