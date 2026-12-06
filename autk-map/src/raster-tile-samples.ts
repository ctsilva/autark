import { isSupportedCrs, lonLatToCrs, reprojectBounds } from '@urban-toolkit/autk-core';
import { tileMercatorBounds, type TileIndex } from './tile-index';
import { TileLoadError } from './tile-loader';
import type { RawTileSamples } from './tile-source';

export type LocatedTileSamples = RawTileSamples & { readonly bounds: NonNullable<RawTileSamples['bounds']> };

/** The original band values sampled from a displayed tile, before any color treatment. */
export interface RasterTileSample {
    readonly tile: TileIndex;
    readonly pixel: readonly [column: number, row: number];
    readonly values: readonly (number | null)[];
}

/** Validates raw data once, when the tile enters the cache. */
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

/** Samples at nearest pixel resolution in the raw sample CRS. */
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
