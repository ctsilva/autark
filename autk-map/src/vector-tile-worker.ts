import { isSupportedCrs } from '@urban-toolkit/autk-core';
import { vectorTileBuffers } from './vector-tile-buffers';
import { decodeVectorTile } from './vector-tile-mesh';
import type { VectorTileDecodeOptions, VectorTileMesh } from './vector-tile-mesh';

export interface VectorTileWorkerRequest {
    id: number;
    bytes: ArrayBuffer;
    options: VectorTileDecodeOptions;
}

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
