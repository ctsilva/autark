import type { Header, PMTiles, RangeResponse } from 'pmtiles';
import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';

/** Tile encoding values from the PMTiles v3 header. */
export const TileType = { Mvt: 1, Png: 2, Jpeg: 3, Webp: 4, Avif: 5 } as const;

export interface PmtilesSource {
    getHeader(signal?: AbortSignal): Promise<Header>;
    getMetadata(signal?: AbortSignal): Promise<unknown>;
    getZxy(z: number, x: number, y: number, signal?: AbortSignal): Promise<RangeResponse | undefined>;
}

/** Creates a lazy HTTP range reader with a shared archive index cache. */
export function createPmtilesSource(url: string, headers?: HeadersInit): PmtilesSource {
    if (!ADVANCED_TILE_SOURCES) throw new Error('PMTiles requires the ESM or CJS build of Autark.');
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(url)) {
        throw new Error('A PMTiles archive URL must use HTTP, HTTPS, or a root-relative path.');
    }
    const requestHeaders = headers === undefined ? undefined : new Headers(headers);
    let archive: Promise<PMTiles> | undefined;
    const open = () => archive ??= import('pmtiles').then(({ FetchSource, PMTiles }) =>
        new PMTiles(new FetchSource(url, requestHeaders)));
    return {
        getHeader: (signal) => readWithSignal(open, source => source.getHeader(), signal),
        getMetadata: (signal) => readWithSignal(open, source => source.getMetadata(), signal),
        getZxy: (z, x, y, signal) =>
            readWithSignal(open, source => source.getZxy(z, x, y, signal), signal),
    };
}

async function readWithSignal<T>(
    open: () => Promise<PMTiles>, read: (archive: PMTiles) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
    signal?.throwIfAborted();
    const pending = open().then(archive => {
        signal?.throwIfAborted();
        return read(archive);
    });
    if (!signal) return pending;
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        const cleanup = () => signal.removeEventListener('abort', abort);
        pending.then(value => {
            cleanup();
            resolve(value);
        }, error => {
            cleanup();
            reject(error);
        });
    });
}

/** Returns the archive's decoded tile payload, or null when the tile is absent. */
export async function readPmtilesTile(
    archive: PmtilesSource, z: number, x: number, y: number, signal: AbortSignal,
): Promise<ArrayBuffer | null> {
    signal.throwIfAborted();
    const response = await archive.getZxy(z, x, y, signal);
    signal.throwIfAborted();
    return response?.data ?? null;
}
