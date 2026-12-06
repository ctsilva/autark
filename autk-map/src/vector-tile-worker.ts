/**
 * @module VectorTileWorker
 * Web Worker entry point that decodes vector tiles off the main thread.
 *
 * The decoder pool in `vector-tile-decoder` starts this file as an inline
 * worker. Each message is a {@link VectorTileWorkerRequest}; the worker runs
 * {@link decodeVectorTile} and replies with the same `id` and either the mesh
 * (its buffers transferred, not copied), an error message, or the CRS name if
 * the worker does not support the requested CRS. Requests are handled one at a
 * time, synchronously.
 */

import { isSupportedCrs } from '@urban-toolkit/autk-core';
import { vectorTileBuffers } from './vector-tile-buffers';
import { decodeVectorTile } from './vector-tile-mesh';
import type { VectorTileDecodeOptions, VectorTileMesh } from './vector-tile-mesh';

/** A request to decode one tile. */
export interface VectorTileWorkerRequest {
    /** Request number, echoed in the response. */
    id: number;
    /** Uncompressed MVT bytes. */
    bytes: ArrayBuffer;
    /** Tile, geometry family and projection to decode with. */
    options: VectorTileDecodeOptions;
}

/** The worker's reply: a decoded mesh, a decode error message, or a CRS the worker cannot project to. */
export type VectorTileWorkerResponse =
    | { id: number; mesh: VectorTileMesh }
    | { id: number; error: string }
    | { id: number; unsupportedCrs: string };

const worker = globalThis as unknown as {
    onmessage: (event: MessageEvent<VectorTileWorkerRequest>) => void;
    postMessage: (message: VectorTileWorkerResponse, transfer?: Transferable[]) => void;
};

worker.onmessage = ({ data: { id, bytes, options } }) => {
    if (!isSupportedCrs(options.crs)) {
        worker.postMessage({ id, unsupportedCrs: options.crs });
        return;
    }
    try {
        const mesh = decodeVectorTile(bytes, options);
        const transfer = vectorTileBuffers(mesh.data).filter((buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer);
        worker.postMessage({ id, mesh }, transfer);
    } catch (error) {
        worker.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
};
