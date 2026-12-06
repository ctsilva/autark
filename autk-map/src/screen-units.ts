/**
 * @module ScreenUnits
 * Viewport sizes used to draw symbols, lines and borders in CSS pixels.
 *
 * Shaders turn a size given in CSS pixels into clip-space offsets by dividing
 * by the viewport size, so each pipeline needs the viewport of the camera it
 * draws with. Usually that is the camera's own viewport. With terrain, vector
 * layers are drawn into an overlay texture through a separate camera whose
 * viewport is the texture's size; the terrain renderer registers a substitute
 * viewport for that camera, in CSS pixels of the main view, so symbols keep
 * their on-screen size whatever the texture resolution.
 */

import type { Camera } from '@urban-toolkit/autk-core';

const terrainSymbolViewports = new WeakMap<Camera, readonly [width: number, height: number]>();

/**
 * Projects CSS-sized symbols into the terrain overlay independently of the overlay texture size.
 * @param camera Terrain overlay camera.
 * @param width Overlay width in CSS pixels of the main view.
 * @param height Overlay height in CSS pixels of the main view.
 */
export function setTerrainSymbolViewport(camera: Camera, width: number, height: number): void {
    terrainSymbolViewports.set(camera, [width, height]);
}

/**
 * Returns the viewport to use for CSS-pixel sizes when drawing with a camera.
 * @param camera Camera being drawn with. Without one, the result is `[1, 1]`.
 * @returns The size registered by {@link setTerrainSymbolViewport}, or the camera's viewport size.
 */
export function symbolViewport(camera?: Camera): readonly [number, number] {
    if (!camera) return [1, 1];
    return terrainSymbolViewports.get(camera) ?? [camera.getViewportWidth(), camera.getViewportHeight()];
}

/**
 * Uploads `[size, width, height, pixelMode]`, using the camera's CSS viewport.
 * Skips the upload when the values have not changed.
 * @param queue Queue used for the write.
 * @param buffer Uniform buffer receiving the four floats.
 * @param data CPU copy of the uniform, compared and updated in place.
 * @param size Width or radius to upload.
 * @param pixels Whether `size` is in CSS pixels. When `false`, the viewport is written as `[1, 1]`.
 * @param camera Camera used to look up the viewport.
 * @param meterFallback Writes pixel mode 2 instead of 1, which the line shader reads as
 * "use local meters when neither the layer nor the feature sets a width".
 */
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
