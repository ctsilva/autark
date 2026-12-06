/**
 * @module VectorTileBuffers
 * Lists the typed-array buffers that hold a decoded vector tile mesh.
 *
 * The decoder worker passes this list as the transfer list when it posts a
 * mesh back, and the vector tile layer sums the byte lengths to estimate the
 * memory each cached tile uses.
 */

import type { LayerData } from './types-layers';

/**
 * Collects the underlying buffers of every typed array in decoded layer data.
 *
 * @param data Geometry, borders, point instances and polyline attributes of one tile.
 * @returns The buffers, in no particular order.
 */
export function vectorTileBuffers(data: LayerData): ArrayBufferLike[] {
    const buffers: ArrayBufferLike[] = [];
    for (const mesh of data.geometry) {
        buffers.push(mesh.position.buffer);
        if (mesh.indices) buffers.push(mesh.indices.buffer);
    }
    for (const border of data.border ?? []) buffers.push(border.position.buffer, border.indices.buffer);
    if (data.pointInstances) buffers.push(data.pointInstances.buffer);
    if (data.polylineAttributes) buffers.push(data.polylineAttributes.buffer);
    return buffers;
}
