/**
 * @module VectorTileDecoder
 * Main-thread client for the vector tile decoder worker.
 *
 * All vector tile layers share one worker, started lazily on the first decode
 * and terminated when the last layer's decoder is destroyed. The worker decodes
 * one tile at a time; other requests wait in a queue. A request whose signal is
 * aborted is removed from the queue, or, if the worker is already decoding it,
 * its result is discarded when it arrives. A decode that takes longer than 30
 * seconds terminates the worker and fails with {@link VectorTileDecodeTimeout};
 * the next request starts a new worker.
 *
 * When the worker cannot be created or fails, or reports that it cannot project
 * to the requested CRS, tiles are decoded on the main thread instead by loading
 * `vector-tile-mesh` dynamically.
 */

import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import MvtWorker from './vector-tile-worker?worker&inline';
import type { VectorTileWorkerRequest, VectorTileWorkerResponse } from './vector-tile-worker';
import type { VectorTileDecodeOptions, VectorTileMesh } from './vector-tile-mesh';

/** Time the worker may spend on one tile before it is terminated. */
const WORKER_TIMEOUT_MS = 30_000;
const decoderAbort = () => new DOMException('Vector tile decoding was canceled.', 'AbortError');

/** One decode request waiting for, or running in, the worker. */
interface Job {
    request: VectorTileWorkerRequest;
    signal: AbortSignal;
    /** Settles the caller's promise with a mesh or an error. */
    finish: (mesh?: VectorTileMesh, error?: unknown) => void;
    /** Decodes on the main thread instead of the worker. */
    fallback: () => void;
}

/** Runs queued jobs one at a time on a single worker, shared by every {@link VectorTileDecoder}. */
class DecoderPool {
    private worker?: Worker;
    /** Set once the worker fails; later jobs go straight to the main-thread fallback. */
    private workerUnavailable = false;
    /** CRS names the worker reported it cannot project to. */
    private unsupportedCrs = new Set<string>();
    private queue: Job[] = [];
    /** The request the worker is decoding. `job` is cleared when the caller cancels it. */
    private active?: { id: number; job?: Job };
    /** Watchdog for the active request. */
    private timeout?: ReturnType<typeof setTimeout>;

    submit(job: Job): void {
        if (this.workerUnavailable || this.unsupportedCrs.has(job.request.options.crs)) {
            job.fallback();
            return;
        }
        this.queue.push(job);
        this.start();
    }

    cancel(job: Job): void {
        if (job === this.active?.job) {
            // Leave time for a typical decode to finish without stalling the next view.
            this.active.job = undefined;
            clearTimeout(this.timeout);
            this.timeout = setTimeout(() => {
                this.takeActive();
                this.stopWorker();
                this.start();
            }, 250);
            return;
        }
        const index = this.queue.indexOf(job);
        if (index >= 0) this.queue.splice(index, 1);
    }

    /** Sends the next queued job to the worker when it is idle, creating the worker if needed. */
    private start(): void {
        if (this.active || !this.queue.length) return;
        if (!this.worker) {
            try {
                const worker = new MvtWorker();
                worker.onmessage = ({ data }: MessageEvent<VectorTileWorkerResponse>) => {
                    // Ignore replies from a terminated worker or for a request that already timed out.
                    if (this.worker !== worker || this.active?.id !== data.id) return;
                    const job = this.takeActive();
                    if ('unsupportedCrs' in data) {
                        this.unsupportedCrs.add(data.unsupportedCrs);
                        job?.fallback();
                    } else if ('error' in data) {
                        job?.finish(undefined, new Error(data.error));
                    } else {
                        job?.finish(data.mesh);
                    }
                    this.start();
                };
                worker.onerror = (event) => {
                    event.preventDefault();
                    if (this.worker === worker) this.disableWorker();
                };
                worker.onmessageerror = () => {
                    if (this.worker === worker) this.disableWorker();
                };
                this.worker = worker;
            } catch {
                this.disableWorker();
                return;
            }
        }

        const job = this.queue.shift()!;
        if (job.signal.aborted || this.unsupportedCrs.has(job.request.options.crs)) {
            if (job.signal.aborted) job.finish(undefined, job.signal.reason);
            else job.fallback();
            this.start();
            return;
        }
        this.active = { id: job.request.id, job };
        this.timeout = setTimeout(() => {
            const timedOut = this.takeActive();
            this.stopWorker();
            timedOut?.finish(undefined, new VectorTileDecodeTimeout());
            this.start();
        }, WORKER_TIMEOUT_MS);
        try {
            // Retain a copy on the caller's side in case a browser policy prevents the worker from running.
            this.worker.postMessage(job.request);
        } catch {
            this.disableWorker();
        }
    }

    /** Clears the active slot and its watchdog, returning the job if it was not canceled. */
    private takeActive(): Job | undefined {
        clearTimeout(this.timeout);
        this.timeout = undefined;
        const job = this.active?.job;
        this.active = undefined;
        return job;
    }

    private stopWorker(): void {
        this.worker?.terminate();
        this.worker = undefined;
    }

    /** Stops using the worker for good and moves the active and queued jobs to the main thread. */
    private disableWorker(): void {
        this.workerUnavailable = true;
        this.stopWorker();
        const active = this.takeActive();
        const queued = this.queue.splice(0);
        active?.fallback();
        queued.forEach(job => job.fallback());
    }

    destroy(): void {
        this.takeActive();
        this.stopWorker();
    }
}

/** Error for a tile the worker did not finish decoding within the time limit. */
export class VectorTileDecodeTimeout extends Error {
    constructor() {
        super('The vector tile worker did not respond in time.');
        this.name = 'VectorTileDecodeTimeout';
    }
}

let sharedPool: DecoderPool | undefined;
/** Number of live decoders; the pool is destroyed when it drops to zero. */
let clients = 0;
let nextId = 0;

/**
 * A layer-scoped connection to the worker shared by all active vector tile layers.
 *
 * A vector tile layer creates one decoder when it loads its first tile and
 * destroys it with the layer.
 */
export class VectorTileDecoder {
    private readonly pool = sharedPool ??= new DecoderPool();
    private readonly destroySignal = new AbortController();
    private destroyed = false;

    constructor() { clients++; }

    /**
     * Decodes one tile into render-ready geometry and feature metadata.
     *
     * The bytes are copied to the worker, not transferred, so they remain
     * available for the main-thread fallback.
     *
     * @param bytes Uncompressed MVT bytes.
     * @param options Tile, geometry family and projection to decode with.
     * @param signal Cancels the request.
     * @returns The decoded mesh.
     * @throws When `signal` is aborted or this decoder was destroyed (with the
     * abort reason), when decoding fails, when the worker times out
     * ({@link VectorTileDecodeTimeout}), or when the worker is unavailable and
     * this build lacks the main-thread decoder.
     */
    async decode(bytes: ArrayBuffer, options: VectorTileDecodeOptions, signal: AbortSignal): Promise<VectorTileMesh> {
        signal.throwIfAborted();
        this.destroySignal.signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            const finish = (mesh?: VectorTileMesh, error?: unknown) => {
                signal.removeEventListener('abort', abort);
                this.destroySignal.signal.removeEventListener('abort', abort);
                if (mesh) resolve(mesh);
                else reject(error ?? decoderAbort());
            };
            const abort = () => {
                this.pool.cancel(job);
                finish(undefined, signal.reason ?? this.destroySignal.signal.reason);
            };
            const job: Job = {
                request: { id: nextId++, bytes, options },
                signal,
                fallback: () => {
                    if (!ADVANCED_TILE_SOURCES) {
                        finish(undefined, new Error('Vector tile decoding requires the ESM or CJS build of Autark.'));
                        return;
                    }
                    void import('./vector-tile-mesh').then(({ decodeVectorTile }) => {
                        signal.throwIfAborted();
                        this.destroySignal.signal.throwIfAborted();
                        return decodeVectorTile(bytes, options);
                    }).then(mesh => finish(mesh), error => finish(undefined, error));
                },
                finish,
            };
            signal.addEventListener('abort', abort, { once: true });
            this.destroySignal.signal.addEventListener('abort', abort, { once: true });
            this.pool.submit(job);
        });
    }

    /** Rejects this decoder's pending requests and, if it was the last decoder, stops the shared worker. Safe to call twice. */
    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.destroySignal.abort(decoderAbort());
        if (--clients === 0) {
            this.pool.destroy();
            sharedPool = undefined;
        }
    }
}
