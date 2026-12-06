/**
 * @module WmsTileSource
 * Raster tile source that requests XYZ tiles from a WMS server.
 *
 * `createWmsTileSource` returns a `CustomTileSource` for `AutkMap.loadTiles`
 * that sends one GetMap request per tile, with the tile's bounding box in
 * EPSG:3857 or EPSG:4326. The GetMap URL is built once as a template with a
 * bounding-box placeholder, which an optional `resolveUrl` hook may rewrite
 * (for example to go through a proxy) before tiles are requested. Images
 * requested in EPSG:4326 are resampled row by row to Web Mercator, since a
 * tile's latitude spacing differs between the two.
 */

import { mercatorYToLat } from '@urban-toolkit/autk-core';

import { isValidTile, tileLonLatBounds, tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';
import { fetchTileImage } from './tile-loader';
import { resolveRasterTileSource, withTileQuery } from './tile-source';
import type { CustomTileSource } from './tile-source';

/** Options for {@link createWmsTileSource}. */
export interface WmsTileSourceOptions extends Omit<CustomTileSource, 'loadTile'> {
    /** HTTP(S) or root-relative service URL. */
    url: string;
    /** Comma-separated WMS layer names. */
    layers: string;
    /** WMS version. Defaults to 1.3.0. */
    version?: '1.1.1' | '1.3.0';
    /** CRS of the requested bounding box. Defaults to EPSG:3857. */
    crs?: 'EPSG:3857' | 'EPSG:4326';
    /** WMS STYLES parameter. Defaults to empty. */
    styles?: string;
    /** Image MIME type. Defaults to image/png. */
    format?: string;
    /** Defaults to true. */
    transparent?: boolean;
    /** Extra query parameters. The standard GetMap parameters above take precedence. */
    params?: Readonly<Record<string, string | number | boolean>>;
    /** Extra HTTP headers sent with each GetMap request. */
    headers?: HeadersInit;
    /** Optional URL rewriting, such as passing the WMS template through a CORS proxy. */
    resolveUrl?: (urlTemplate: string) => Promise<string>;
}

const BBOX_TOKEN = '{autark-wms-bbox}';
// Matches the placeholder after `resolveUrl`, which may have percent-encoded it once or more.
const RESOLVED_BBOX_TOKEN = /\{autark-wms-bbox\}|%(?:25)*7bautark-wms-bbox%(?:25)*7d/i;

/** GetMap URL with BBOX_TOKEN in place of the bounding box. */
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

/** Tile bounding box in the request CRS; WMS 1.3.0 with EPSG:4326 uses latitude-first order. */
function wmsTileBounds(options: WmsTileSourceOptions, tile: TileIndex): readonly number[] {
    if (!isValidTile(tile)) throw new Error(`Invalid tile ${tile.z}/${tile.x}/${tile.y}.`);
    if (options.crs === 'EPSG:4326') {
        const { west, south, east, north } = tileLonLatBounds(tile);
        return options.version === '1.1.1' ? [west, south, east, north] : [south, west, north, east];
    }
    const { minX, minY, maxX, maxY } = tileMercatorBounds(tile);
    return [minX, minY, maxX, maxY];
}

/**
 * Builds a GetMap URL using the axis order specified by the WMS version.
 * `resolveUrl` is not applied.
 *
 * @param options WMS options.
 * @param tile The XYZ tile.
 * @returns The request URL for the tile.
 * @throws When the tile index is invalid.
 */
export function wmsTileUrl(options: WmsTileSourceOptions, tile: TileIndex): string {
    return wmsUrlTemplate(options).replace(BBOX_TOKEN, wmsTileBounds(options, tile).join(','));
}

/**
 * Creates an XYZ raster source backed by a WMS GetMap request for each tile.
 *
 * @param options WMS options and common tile source options.
 * @returns A custom tile source.
 * @throws When the URL is not HTTP(S) or root-relative, no layer is named,
 * or the version or CRS is not supported.
 */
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
            // Resolve the template once and share it; forget a failure so the next tile retries.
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

/**
 * Resamples an image with rows evenly spaced in latitude to rows evenly spaced
 * in Web Mercator, taking the nearest source row for each output row.
 */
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
