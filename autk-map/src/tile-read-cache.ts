/**
 * @module TileReadCache
 * Shared, cancelable reads of tile data, with an optional least-recently-used cache.
 *
 * Several tiles or layers often need the same source data at the same time: a
 * TIFF block for neighboring COG tiles, a Zarr chunk, the DEM tiles around a
 * hillshade tile, or one vector tile drawn by several geometry layers.
 * `TileReadCache` starts one read per key and lets every caller wait on it.
 * Each caller can abort on its own. The shared read is aborted only when the
 * last caller still waiting has aborted, so one tile leaving the view does not
 * cancel work its neighbors still need.
 *
 * With a size function, completed results are kept within a byte and entry
 * budget and the least recently used are evicted first. Without one, the class
 * only shares reads that are in flight. Cached results are shared between
 * callers, who must not modify them.
 */

import { waitForTileRead } from './tile-loader';

/** A read in progress and the callers waiting on it. */
interface InFlight<Payload> {
    /** Aborts the shared read once no caller waits on it. */
    controller: AbortController;
    /** Settles with the loaded payload or the load error. */
    result: Promise<Payload>;
    /** Callers currently waiting on `result`. */
    readers: number;
}

/** Shares in-flight reads and optionally keeps completed results within a byte and entry budget. */
export class TileReadCache<Key, Payload> {
    private readonly active = new Map<Key, InFlight<Payload>>();
    private readonly completed = new Map<Key, { result: Payload; bytes: number }>();
    private bytes = 0;

    /**
     * @param sizeOf Bytes a completed result retains. Omit it to share in-flight reads without caching results.
     * @param maxBytes Byte budget for cached results. A single result larger than this is not cached.
     * @param maxEntries Maximum number of cached results. 0 disables caching.
     */
    constructor(
        private readonly sizeOf?: (value: Payload) => number,
        private readonly maxBytes = 0,
        private readonly maxEntries = 0,
    ) {}

    /**
     * Returns the result for `key`, from the cache, from a read already in flight, or from a new read.
     *
     * @param key Identifies the data. Equal keys must describe the same request, including headers and credentials.
     * @param signal The caller's signal. Aborting it rejects this call without cancelling the read for other callers.
     * @param load Starts the read. Its signal aborts when every caller waiting on the read has aborted.
     * @returns The loaded or cached payload.
     * @throws The reason of `signal` when the caller aborts, or the error from `load`, which every waiting caller receives.
     */
    async read(key: Key, signal: AbortSignal, load: (signal: AbortSignal) => Promise<Payload>): Promise<Payload> {
        signal.throwIfAborted();
        const cached = this.completed.get(key);
        if (cached) {
            this.completed.delete(key);
            this.completed.set(key, cached);
            return cached.result;
        }
        let read = this.active.get(key);
        if (!read) {
            const controller = new AbortController();
            // A result that arrives after the shared read was aborted is not cached.
            const result = load(controller.signal).then(value => {
                if (!controller.signal.aborted && this.sizeOf) this.remember(key, value, this.sizeOf(value));
                return value;
            }).finally(() => {
                // Remove only this read: an aborted read may already have been replaced under the key.
                if (this.active.get(key)?.controller === controller) this.active.delete(key);
            });
            read = { controller, result, readers: 0 };
            this.active.set(key, read);
        }
        read.readers++;
        try {
            return await waitForTileRead(read.result, signal);
        } finally {
            if (--read.readers === 0 && signal.aborted && this.active.get(key) === read) {
                this.active.delete(key);
                read.controller.abort(signal.reason);
            }
        }
    }

    /** Caches a completed result, then evicts the least recently used results past either limit. */
    private remember(key: Key, result: Payload, bytes: number): void {
        if (bytes > this.maxBytes || this.maxEntries === 0) return;
        this.completed.set(key, { result, bytes });
        this.bytes += bytes;
        while (this.bytes > this.maxBytes || this.completed.size > this.maxEntries) {
            const oldest = this.completed.entries().next();
            if (oldest.done) break;
            const [key, entry] = oldest.value;
            this.bytes -= entry.bytes;
            this.completed.delete(key);
        }
    }
}
