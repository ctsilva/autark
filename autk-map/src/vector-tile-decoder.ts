import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import MvtWorker from './vector-tile-worker?worker&inline';
import type { VectorTileWorkerRequest, VectorTileWorkerResponse } from './vector-tile-worker';
import type { VectorTileDecodeOptions, VectorTileMesh } from './vector-tile-mesh';

const WORKER_TIMEOUT_MS = 30_000;
const decoderAbort = () => new DOMException('Vector tile decoding was canceled.', 'AbortError');

interface Job {
    request: VectorTileWorkerRequest;
    signal: AbortSignal;
    finish: (mesh?: VectorTileMesh, error?: unknown) => void;
    fallback: () => void;
}

class DecoderPool {
    private worker?: Worker;
    private workerUnavailable = false;
    private unsupportedCrs = new Set<string>();
    private queue: Job[] = [];
    private active?: { id: number; job?: Job };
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
            // Keep the slot and its watchdog until the worker finishes this synchronous decode.
            this.active.job = undefined;
            return;
        }
        const index = this.queue.indexOf(job);
        if (index >= 0) this.queue.splice(index, 1);
    }

    private start(): void {
        if (this.active || !this.queue.length) return;
        if (!this.worker) {
            try {
                const worker = new MvtWorker();
                worker.onmessage = ({ data }: MessageEvent<VectorTileWorkerResponse>) => {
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

export class VectorTileDecodeTimeout extends Error {
    constructor() {
        super('The vector tile worker did not respond in time.');
        this.name = 'VectorTileDecodeTimeout';
    }
}

let sharedPool: DecoderPool | undefined;
let clients = 0;
let nextId = 0;

/** A layer-scoped connection to the worker shared by all active vector tile layers. */
export class VectorTileDecoder {
    private readonly pool = sharedPool ??= new DecoderPool();
    private readonly destroySignal = new AbortController();
    private destroyed = false;

    constructor() { clients++; }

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
                        finish(undefined, new Error('Vector tile decoding requires the Autark ESM build.'));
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
