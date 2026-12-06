import { Camera } from '@urban-toolkit/autk-core';
import type { FeatureCollection, Point } from 'geojson';

import { AutkMap } from '../src/map';
import type { LoadHeatmapParams } from '../src/layer-heatmap';

export async function runWebGpuCases() {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:128px;height:128px';
    document.body.append(canvas);
    const map = new AutkMap(canvas, { showUi: false, crs: 'EPSG:3857' });
    const resources: Array<GPUTexture | GPUBuffer> = [];
    const assert = (condition: boolean, message: string) => { if (!condition) throw new Error(message); };
    try {
        await map.init();
        map.setView({ center: { longitude: 0, latitude: 0 }, zoom: 12 });
        const { renderer } = map;
        const { device, sampleCount, canvasFormat } = renderer;
        device.pushErrorScope('validation');
        const texture = (format: GPUTextureFormat, samples: number, copy = false) => {
            const target = device.createTexture({
                size: [128, 128], format, sampleCount: samples,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | (copy ? GPUTextureUsage.COPY_SRC : 0),
            });
            resources.push(target);
            return target;
        };
        const output = texture(canvasFormat, 1, true);
        const multisampled = texture(canvasFormat, sampleCount);
        const depth = texture('depth32float', sampleCount);
        const readback = device.createBuffer({ size: 128 * 512, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        resources.push(readback);

        const camera = new Camera();
        camera.resetCamera([0, 1, 0], [0, 0, 0], [0, 0, 100]);
        camera.resize(128, 128);
        camera.update();
        const collection = (weights: number[]): FeatureCollection<Point> => ({
            type: 'FeatureCollection',
            features: weights.map(weight => ({
                type: 'Feature', properties: { weight }, geometry: { type: 'Point', coordinates: [0, 0] },
            })),
        });
        const load = (weights: number[], options: Partial<LoadHeatmapParams> = {}) => {
            map.removeLayer('density');
            map.loadHeatmap('density', {
                collection: collection(weights), radius: 8, blur: 12,
                gradient: [[0, 0, 1, 1], [1, 0, 0, 1]], weightProperty: 'weight', ...options,
            });
        };
        const render = async () => {
            const layer = map.layerManager.searchByLayerId('density')!;
            renderer.start();
            layer.prepareRender(camera, [128, 128]);
            const pass = renderer.commandEncoder.beginRenderPass({
                colorAttachments: [{
                    view: multisampled.createView(), resolveTarget: output.createView(),
                    loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0],
                }],
                depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
            });
            layer.renderPass(camera, pass);
            pass.end();
            renderer.commandEncoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 512 }, [128, 128]);
            renderer.finish();
            await readback.mapAsync(GPUMapMode.READ);
            const pixels = new Uint8Array(readback.getMappedRange()).slice();
            readback.unmap();
            return (x: number, y: number) => {
                const index = (y * 128 + x) * 4;
                const rgba = Array.from(pixels.slice(index, index + 4));
                return canvasFormat.startsWith('bgra') ? [rgba[2], rgba[1], rgba[0], rgba[3]] : rgba;
            };
        };
        const near = (actual: number[], expected: number[], name: string) => {
            assert(actual.every((value, index) => Math.abs(value - expected[index]) <= 2), `${name}: ${actual} != ${expected}`);
        };
        load([0.25]);
        const single = await render();
        near(single(64, 64), [16, 0, 48, 64], 'Weight controls the density and gradient');
        const transition = single(77, 64);
        assert(transition[3] > 0 && transition[3] < 64, `Blur should fade the kernel, saw ${transition}`);
        near(single(85, 64), [0, 0, 0, 0], 'Outside the kernel');

        load([0.25, 0.75], { opacity: 0.5 });
        near((await render())(64, 64), [128, 0, 0, 128], 'Overlapping weights add before layer opacity');
        load([1], { radius: 5, blur: 0, gradient: [[0, 1, 0, 1]] });
        const sharp = await render();
        near(sharp(64, 64), [0, 255, 0, 255], 'A one-color gradient');
        near(sharp(70, 64), [0, 0, 0, 0], 'Radius with no blur');
        assert(!(await map.queryFeatures(64, 64, { layer: 'density' })).length, 'Density pixels must not identify individual points');

        map.removeLayer('density');
        assert(!map.getLayerOrder().includes('density'), 'Removing a heatmap must release its layer slot');
        const error = await device.popErrorScope();
        assert(!error, error?.message ?? '');
        return { status: 'passed', checks: ['weighted accumulation', 'gradient', 'radius and blur', 'opacity', 'layer removal'] };
    } finally {
        resources.forEach(resource => resource.destroy());
        map.destroy();
        canvas.remove();
    }
}
