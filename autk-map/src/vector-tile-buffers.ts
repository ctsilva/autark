import type { LayerData } from './types-layers';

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
