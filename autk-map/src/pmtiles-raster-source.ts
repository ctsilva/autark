/**
 * @module PmtilesRasterSource
 * Raster tile source that reads image tiles from a PMTiles archive.
 *
 * `createPmtilesRasterSource` reads the archive header once to check the tile
 * format and to take the zoom range and bounds, then returns a
 * `CustomTileSource` for `AutkMap.loadTiles`. Each tile is read from the
 * archive with an HTTP range request and decoded to an `ImageBitmap`.
 */

import { createPmtilesSource, readPmtilesTile, TileType } from './pmtiles-source';
import { TileLoadError } from './tile-loader';
import { resolveRasterTileSource } from './tile-source';
import type { CustomTileSource } from './tile-source';

/** Options for {@link createPmtilesRasterSource}. Zoom limits are narrowed to the archive's range. */
export interface PmtilesRasterSourceOptions extends Omit<CustomTileSource, 'loadTile'> {
    /** HTTP(S) or root-relative archive URL. */
    url: string;
    /** Extra HTTP headers sent with each range request. */
    headers?: HeadersInit;
    /** Cancels the caller's wait for archive metadata. */
    signal?: AbortSignal;
}

// MIME type used to decode each PMTiles raster tile type.
const IMAGE_TYPES = new Map<number, string>([
    [TileType.Png, 'image/png'], [TileType.Jpeg, 'image/jpeg'], [TileType.Webp, 'image/webp'], [TileType.Avif, 'image/avif'],
]);

/**
 * Opens one raster PMTiles archive and shares its range and index cache across tiles.
 *
 * @param options Archive URL and common tile source options. Without `bounds`,
 * the archive header's bounds are used.
 * @returns A custom tile source. A tile absent from the archive loads as `null`;
 * a tile that cannot be decoded fails with a permanent `TileLoadError`.
 * @throws When the build excludes advanced tile sources, the URL is invalid,
 * the header cannot be read, `options.signal` aborts, or the archive does not
 * hold PNG, JPEG, WebP or AVIF tiles.
 */
export async function createPmtilesRasterSource(options: PmtilesRasterSourceOptions): Promise<CustomTileSource> {
    const archive = createPmtilesSource(options.url, options.headers);
    const header = await archive.getHeader(options.signal);
    const mime = IMAGE_TYPES.get(header.tileType);
    if (!mime) throw new Error('A raster PMTiles archive must contain PNG, JPEG, WebP, or AVIF tiles.');
    const source: CustomTileSource = {
        attribution: options.attribution,
        minZoom: Math.max(header.minZoom, options.minZoom ?? header.minZoom),
        maxZoom: Math.min(header.maxZoom, options.maxZoom ?? header.maxZoom),
        bounds: options.bounds ?? [header.minLon, header.minLat, header.maxLon, header.maxLat],
        tileSize: options.tileSize,
        theme: options.theme,
        async loadTile(z, x, y, signal) {
            const bytes = await readPmtilesTile(archive, z, x, y, signal);
            if (bytes === null) return null;
            let image: ImageBitmap;
            try {
                image = await createImageBitmap(new Blob([bytes], { type: mime }));
            } catch {
                throw new TileLoadError(`Could not decode raster PMTiles tile ${z}/${x}/${y}.`, { permanent: true });
            }
            if (signal.aborted) {
                image.close();
                signal.throwIfAborted();
            }
            return image;
        },
    };
    resolveRasterTileSource(source);
    return source;
}
