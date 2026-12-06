import { mercatorYToLat } from '@urban-toolkit/autk-core';

import { isValidTile, tileLonLatBounds, tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';
import { fetchTileImage } from './tile-loader';
import { resolveRasterTileSource, withTileQuery } from './tile-source';
import type { CustomTileSource } from './tile-source';

export interface WmsTileSourceOptions extends Omit<CustomTileSource, 'loadTile'> {
    url: string;
    layers: string;
    version?: '1.1.1' | '1.3.0';
    crs?: 'EPSG:3857' | 'EPSG:4326';
    styles?: string;
    format?: string;
    transparent?: boolean;
    params?: Readonly<Record<string, string | number | boolean>>;
    headers?: HeadersInit;
    /** Optional URL rewriting, such as passing the WMS template through a CORS proxy. */
    resolveUrl?: (urlTemplate: string) => Promise<string>;
}

const BBOX_TOKEN = '{autark-wms-bbox}';
const RESOLVED_BBOX_TOKEN = /\{autark-wms-bbox\}|%(?:25)*7bautark-wms-bbox%(?:25)*7d/i;

function wmsUrlTemplate(options: WmsTileSourceOptions): string {
    const version = options.version ?? '1.3.0';
    const crs = options.crs ?? 'EPSG:3857';
    return withTileQuery(options.url, {
        ...options.params,
        SERVICE: 'WMS', REQUEST: 'GetMap', VERSION: version, LAYERS: options.layers,
        STYLES: options.styles ?? '', FORMAT: options.format ?? 'image/png', TRANSPARENT: options.transparent ?? true,
        WIDTH: options.tileSize ?? 256, HEIGHT: options.tileSize ?? 256,
        SRS: version === '1.1.1' ? crs : undefined, CRS: version === '1.3.0' ? crs : undefined,
        BBOX: BBOX_TOKEN,
    }, true).replace(encodeURIComponent(BBOX_TOKEN), BBOX_TOKEN);
}

function wmsTileBounds(options: WmsTileSourceOptions, tile: TileIndex): readonly number[] {
    if (!isValidTile(tile)) throw new Error(`Invalid tile ${tile.z}/${tile.x}/${tile.y}.`);
    if (options.crs === 'EPSG:4326') {
        const { west, south, east, north } = tileLonLatBounds(tile);
        return options.version === '1.1.1' ? [west, south, east, north] : [south, west, north, east];
    }
    const { minX, minY, maxX, maxY } = tileMercatorBounds(tile);
    return [minX, minY, maxX, maxY];
}

/** Builds a GetMap URL using the axis order specified by the WMS version. */
export function wmsTileUrl(options: WmsTileSourceOptions, tile: TileIndex): string {
    return wmsUrlTemplate(options).replace(BBOX_TOKEN, wmsTileBounds(options, tile).join(','));
}

/** Creates an XYZ raster source backed by a WMS GetMap request for each tile. */
export function createWmsTileSource(options: WmsTileSourceOptions): CustomTileSource {
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(options.url) || !options.layers.trim()) {
        throw new Error('A WMS tile source requires an HTTP or root-relative URL and at least one layer.');
    }
    if (options.version !== undefined && options.version !== '1.1.1' && options.version !== '1.3.0') {
        throw new Error('WMS tile source version must be 1.1.1 or 1.3.0.');
    }
    if (options.crs !== undefined && options.crs !== 'EPSG:3857' && options.crs !== 'EPSG:4326') {
        throw new Error('WMS tile source CRS must be EPSG:3857 or EPSG:4326.');
    }
    const template = wmsUrlTemplate(options);
    let resolvedUrl: Promise<string> | undefined;
    const source: CustomTileSource = {
        attribution: options.attribution, bounds: options.bounds, minZoom: options.minZoom, maxZoom: options.maxZoom,
        tileSize: options.tileSize, theme: options.theme,
        async loadTile(z, x, y, signal) {
            const tile = { z, x, y };
            const bounds = wmsTileBounds(options, tile).join(',');
            resolvedUrl ??= (options.resolveUrl?.(template) ?? Promise.resolve(template)).catch(error => {
                resolvedUrl = undefined;
                throw error;
            });
            const url = (await resolvedUrl).replace(RESOLVED_BBOX_TOKEN, bounds);
            signal.throwIfAborted();
            const bitmap = await fetchTileImage(url, signal, undefined, options.headers);
            if (options.crs !== 'EPSG:4326') return bitmap;
            try {
                signal.throwIfAborted();
                return reprojectWmsRows(bitmap, tile);
            } finally {
                bitmap.close();
            }
        },
    };
    resolveRasterTileSource(source);
    return source;
}

function reprojectWmsRows(image: ImageBitmap, tile: TileIndex): ImageBitmap {
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not allocate a canvas for WMS tile reprojection.');
    const { south, north } = tileLonLatBounds(tile);
    const { minY, maxY } = tileMercatorBounds(tile);
    const inputTrack = image.height / (north - south);
    for (let row = 0; row < image.height; row++) {
        const latitude = mercatorYToLat(maxY - (row + 0.5) * (maxY - minY) / image.height);
        const sourceRow = Math.min(image.height - 1, Math.floor((north - latitude) * inputTrack));
        context.drawImage(image, 0, sourceRow, image.width, 1, 0, row, image.width, 1);
    }
    return canvas.transferToImageBitmap();
}
