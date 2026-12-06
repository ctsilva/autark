/**
 * @module PmtilesSource
 * Shared reader for PMTiles archives over HTTP range requests.
 *
 * Used by the raster PMTiles source and by vector tile sources backed by a
 * PMTiles archive. The `pmtiles` package is imported, and the archive opened,
 * on the first read; later reads reuse the same `PMTiles` instance and its
 * directory cache. Each read can be cancelled with an `AbortSignal`: the
 * caller's promise rejects at once, even if the underlying request keeps
 * running.
 */

import type { Header, PMTiles, RangeResponse } from 'pmtiles';
import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';

/** Tile encoding values from the PMTiles v3 header. */
export const TileType = { Mvt: 1, Png: 2, Jpeg: 3, Webp: 4, Avif: 5 } as const;

/** A lazily opened PMTiles archive. */
export interface PmtilesSource {
    /** Reads the archive header. */
    getHeader(signal?: AbortSignal): Promise<Header>;
    /** Reads the archive's JSON metadata. */
    getMetadata(signal?: AbortSignal): Promise<unknown>;
    /** Reads one tile, or `undefined` when the archive does not contain it. */
    getZxy(z: number, x: number, y: number, signal?: AbortSignal): Promise<RangeResponse | undefined>;
}

/**
 * Creates a lazy HTTP range reader with a shared archive index cache.
 *
 * @param url HTTP(S) or root-relative archive URL.
 * @param headers Extra HTTP headers sent with each range request.
 * @returns The reader. No request is made until the first read.
 * @throws When the build excludes advanced tile sources or the URL is not HTTP(S) or root-relative.
 */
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

/**
 * Runs `read` on the opened archive. When `signal` aborts, the returned promise
 * rejects with its reason without waiting for the read to finish.
 */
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

/**
 * Returns the archive's decoded tile payload, or null when the tile is absent.
 *
 * @param archive The archive reader.
 * @param z Zoom level.
 * @param x Tile column.
 * @param y Tile row.
 * @param signal Cancels the read.
 * @returns The tile bytes, or `null`.
 * @throws When `signal` aborts or the archive cannot be read.
 */
export async function readPmtilesTile(
    archive: PmtilesSource, z: number, x: number, y: number, signal: AbortSignal,
): Promise<ArrayBuffer | null> {
    signal.throwIfAborted();
    const response = await archive.getZxy(z, x, y, signal);
    signal.throwIfAborted();
    return response?.data ?? null;
}
