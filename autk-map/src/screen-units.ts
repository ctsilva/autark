import type { Camera } from '@urban-toolkit/autk-core';

const terrainSymbolViewports = new WeakMap<Camera, readonly [width: number, height: number]>();

/** Projects CSS-sized symbols into the terrain overlay independently of the overlay texture size. */
export function setTerrainSymbolViewport(camera: Camera, width: number, height: number): void {
    terrainSymbolViewports.set(camera, [width, height]);
}

export function symbolViewport(camera?: Camera): readonly [number, number] {
    if (!camera) return [1, 1];
    return terrainSymbolViewports.get(camera) ?? [camera.getViewportWidth(), camera.getViewportHeight()];
}

/** Uploads `[size, width, height, pixelMode]`, using the camera's CSS viewport. */
export function updateSizeUniform(
    queue: GPUQueue, buffer: GPUBuffer, data: Float32Array<ArrayBuffer>,
    size: number, pixels: boolean, camera?: Camera, meterFallback = false,
): void {
    const value = Math.fround(size);
    const viewport = pixels ? symbolViewport(camera) : [1, 1];
    const width = Math.fround(Math.max(viewport[0], 1));
    const height = Math.fround(Math.max(viewport[1], 1));
    const pixelMode = pixels ? (meterFallback ? 2 : 1) : 0;
    if (data[0] === value && data[1] === width && data[2] === height && data[3] === pixelMode) return;
    data[0] = value;
    data[1] = width;
    data[2] = height;
    data[3] = pixelMode;
    queue.writeBuffer(buffer, 0, data);
}
