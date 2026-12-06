import { mercatorYToLat } from '@urban-toolkit/autk-core';

import type { DemTile } from './dem-decode';
import { fetchDemTile } from './dem-load';
import { isValidTile, tileMercatorBounds, tilesPerAxis } from './tile-index';
import type { TileIndex } from './tile-index';
import { expandTileUrl, tileIntersectsSourceBounds } from './tile-source';
import type { CustomTileSource } from './tile-source';
import { resolveTerrainTileSource } from './terrain-tile-source';
import type { TerrainTileSource } from './terrain-tile-source';

/** Lighting controls for imagery made from a DEM. */
export interface HillshadeOptions {
    /** Sun azimuth in degrees clockwise from north. Defaults to 315. */
    azimuth?: number;
    /** Sun elevation above the horizon, in degrees from 0 to 90. Defaults to 45. */
    elevation?: number;
    /** Shadow RGB color as #RRGGBB. Defaults to #473b24. */
    shadowColor?: string;
}

export interface HillshadeTileSourceOptions extends HillshadeOptions {
    source: TerrainTileSource;
}

interface HillshadeLighting {
    east: number;
    north: number;
    up: number;
    shadow: readonly [red: number, green: number, blue: number];
}

const DEM_CACHE_BYTES = 16 * 1024 * 1024;
const DEM_CACHE_TILES = 64;

type Neighborhood = Partial<Record<'north' | 'south' | 'east' | 'west', DemTile>>;

interface PendingDem {
    controller: AbortController;
    result: Promise<DemTile>;
    readers: number;
}

/** Keeps the neighboring heights shared across simultaneously loading hillshade tiles. */
class DemNeighborhoodCache {
    private readonly cached = new Map<string, DemTile>();
    private readonly pending = new Map<string, PendingDem>();
    private bytes = 0;

    constructor(private readonly load: (tile: TileIndex, signal: AbortSignal) => Promise<DemTile>) {}

    read(tile: TileIndex, signal: AbortSignal): Promise<DemTile> {
        signal.throwIfAborted();
        const key = `${tile.z}/${tile.x}/${tile.y}`;
        const cached = this.cached.get(key);
        if (cached) {
            this.cached.delete(key);
            this.cached.set(key, cached);
            return Promise.resolve(cached);
        }
        const pending = this.pending.get(key) ?? this.start(tile, key);
        pending.readers++;
        return new Promise((resolve, reject) => {
            let done = false;
            const finish = () => {
                if (done) return false;
                done = true;
                signal.removeEventListener('abort', abort);
                if (--pending.readers === 0 && this.pending.get(key) === pending) {
                    this.pending.delete(key);
                    pending.controller.abort();
                }
                return true;
            };
            const abort = () => { if (finish()) reject(signal.reason); };
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            void pending.result.then(value => { if (finish()) resolve(value); }, error => { if (finish()) reject(error); });
        });
    }

    private start(tile: TileIndex, key: string): PendingDem {
        const controller = new AbortController();
        const result = this.load(tile, controller.signal);
        const pending = { controller, result, readers: 0 };
        this.pending.set(key, pending);
        void result.then(dem => {
            if (this.pending.get(key) !== pending) return;
            this.pending.delete(key);
            this.cached.set(key, dem);
            this.bytes += dem.heights.byteLength;
            for (const [oldest, cached] of this.cached) {
                if (this.bytes <= DEM_CACHE_BYTES && this.cached.size <= DEM_CACHE_TILES) break;
                this.cached.delete(oldest);
                this.bytes -= cached.heights.byteLength;
            }
        }, () => {
            if (this.pending.get(key) === pending) this.pending.delete(key);
        });
        return pending;
    }
}

function lightFromOptions({ azimuth = 315, elevation = 45, shadowColor = '#473b24' }: HillshadeOptions): HillshadeLighting {
    if (!Number.isFinite(azimuth) || !Number.isFinite(elevation) || elevation < 0 || elevation > 90) {
        throw new Error('Hillshade needs a finite azimuth and an elevation between 0 and 90 degrees.');
    }
    if (!/^#[\da-f]{6}$/i.test(shadowColor)) throw new Error('Hillshade shadow color must use the #RRGGBB format.');
    const azimuthRad = azimuth * Math.PI / 180;
    const elevationRad = elevation * Math.PI / 180;
    const horizontal = Math.cos(elevationRad);
    return {
        east: Math.sin(azimuthRad) * horizontal,
        north: Math.cos(azimuthRad) * horizontal,
        up: Math.sin(elevationRad),
        shadow: [1, 3, 5].map(i => Number.parseInt(shadowColor.slice(i, i + 2), 16)) as [number, number, number],
    };
}

/** Converts the local DEM slope to a translucent shadow or highlight. */
export function hillshadePixels(
    dem: DemTile, tile: TileIndex, options: HillshadeOptions = {}, neighbors: Neighborhood = {},
): Uint8ClampedArray<ArrayBuffer> {
    return shade(dem, tile, lightFromOptions(options), neighbors);
}

function shade(dem: DemTile, tile: TileIndex, sun: HillshadeLighting, neighbors: Neighborhood): Uint8ClampedArray<ArrayBuffer> {
    const { size, heights } = dem;
    const pixels = new Uint8ClampedArray(size * size * 4);
    const { minY, maxY } = tileMercatorBounds(tile);
    const mercatorPixel = (maxY - minY) / size;
    for (let y = 0; y < size; y++) {
        const latitude = mercatorYToLat(maxY - (y + 0.5) * mercatorPixel);
        const metersPerPixel = mercatorPixel * Math.cos(latitude * Math.PI / 180);
        const row = y * size;
        for (let x = 0; x < size; x++) {
            const index = row + x;
            const center = heights[index]!;
            if (!Number.isFinite(center)) continue;
            const west = x > 0 ? heights[index - 1] : neighbors.west?.heights[row + size - 1];
            const east = x + 1 < size ? heights[index + 1] : neighbors.east?.heights[row];
            const north = y > 0 ? heights[index - size] : neighbors.north?.heights[(size - 1) * size + x];
            const south = y + 1 < size ? heights[index + size] : neighbors.south?.heights[x];
            const slopeEast = gradient(west, east, center) / metersPerPixel;
            const slopeNorth = -gradient(north, south, center) / metersPerPixel;
            const illumination = Math.max(0, (sun.up - slopeEast * sun.east - slopeNorth * sun.north)
                / Math.hypot(slopeEast, slopeNorth, 1));
            const difference = illumination - sun.up;
            const shaded = difference < 0;
            const offset = index * 4;
            pixels[offset] = shaded ? sun.shadow[0] : 255;
            pixels[offset + 1] = shaded ? sun.shadow[1] : 255;
            pixels[offset + 2] = shaded ? sun.shadow[2] : 255;
            pixels[offset + 3] = shaded ? -difference * 255 / sun.up : difference * 90;
        }
    }
    return pixels;
}

function gradient(low: number | undefined, high: number | undefined, center: number): number {
    const validLow = low !== undefined && Number.isFinite(low);
    const validHigh = high !== undefined && Number.isFinite(high);
    if (validLow && validHigh) return (high - low) / 2;
    if (validLow) return center - low;
    return validHigh ? high - center : 0;
}

/** Makes a hillshade raster source from Terrarium or Mapbox RGB elevation tiles. */
export function createHillshadeTileSource(options: HillshadeTileSourceOptions): CustomTileSource {
    const source = resolveTerrainTileSource(options.source);
    const sun = lightFromOptions(options);
    const cache = new DemNeighborhoodCache((tile, signal) => fetchDemTile(
        expandTileUrl(source, tile), signal, source.encoding, source.tileSize, source.headers,
    ));
    return {
        attribution: source.attribution, bounds: source.bounds, tileSize: source.tileSize,
        minZoom: source.minZoom, maxZoom: source.maxZoom,
        async loadTile(z, x, y, signal) {
            signal.throwIfAborted();
            const neighborhood = new AbortController();
            const request = AbortSignal.any([signal, neighborhood.signal]);
            const index = { z, x, y };
            const span = tilesPerAxis(z);
            const offsets = { north: [x, y - 1], south: [x, y + 1], east: [(x + 1) % span, y], west: [(x + span - 1) % span, y] };
            const neighbors = Object.entries(offsets).map(async ([direction, [x, y]]) => {
                const other = { z, x, y };
                if (!isValidTile(other) || !tileIntersectsSourceBounds(other, source.bounds)) return [direction, undefined] as const;
                try {
                    return [direction, await cache.read(other, request)] as const;
                } catch {
                    request.throwIfAborted();
                    return [direction, undefined] as const;
                }
            });
            const [dem, adjacent] = await Promise.all([cache.read(index, request), Promise.all(neighbors)])
                .finally(() => neighborhood.abort());
            signal.throwIfAborted();
            const bitmap = await createImageBitmap(new ImageData(shade(dem, index, sun, Object.fromEntries(adjacent)), dem.size, dem.size));
            if (signal.aborted) {
                bitmap.close();
                signal.throwIfAborted();
            }
            return { image: bitmap, raw: { crs: 'EPSG:3857', width: dem.size, height: dem.size, bands: [dem.heights] } };
        },
    };
}
