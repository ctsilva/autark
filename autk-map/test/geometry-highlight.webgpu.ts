import { AutkMap } from '../src/map';
import type { Geometry } from 'geojson';

export async function runWebGpuCases() {
    const size = 128;
    const bytesPerRow = size * 4;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = `width:${size}px;height:${size}px`;
    document.body.append(canvas);
    const map = new AutkMap(canvas, { showUi: false, crs: 'EPSG:3857' });
    const assert = (condition: boolean, message: string) => { if (!condition) throw new Error(message); };
    const center = { longitude: 0, latitude: 0 };
    const red = { r: 252, g: 8, b: 20, alpha: 1 };
    const point: Geometry = { type: 'Point', coordinates: [0, 0] };
    let readback: GPUBuffer | undefined;

    try {
        await map.init();
        map.renderer.resize(size, size, 1);
        const device = map.renderer.device;
        device.pushErrorScope('validation');
        readback = device.createBuffer({ size: bytesPerRow * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const capture = async () => {
            const finish = map.renderer.finish;
            map.renderer.finish = () => {
                map.renderer.commandEncoder.copyTextureToBuffer({ texture: canvas.getContext('webgpu')!.getCurrentTexture() },
                    { buffer: readback!, bytesPerRow }, [size, size]);
                finish.call(map.renderer);
            };
            try {
                map.requestRender();
                await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
                await readback!.mapAsync(GPUMapMode.READ);
                const result = new Uint8Array(readback!.getMappedRange()).slice();
                readback!.unmap();
                const offset = map.renderer.canvasFormat.startsWith('bgra') ? 2 : 0;
                return (x: number, y: number) => {
                    const index = (Math.floor(y) * size + Math.floor(x)) * 4;
                    return [result[index + offset], result[index + 1], result[index + 2 - offset]];
                };
            } finally {
                map.renderer.finish = finish;
            }
        };
        const isRed = ([r, g, b]: number[]) => r > 140 && r > g + 50 && r > b + 50;
        const middle = size / 2;
        map.setView({ center, zoom: 16 });
        map.draw();
        map.loadCollection('point', { type: 'points', collection: {
            type: 'FeatureCollection', features: [{ type: 'Feature', geometry: point, properties: {} }],
        } });
        map.updateRenderInfo('point', { color: red, sizeUnits: 'pixels', pointSize: 6, minZoom: 15, maxZoom: 17 });
        for (const [zoom, visible] of [[14, false], [16, true], [18, false], [16, true]] as const) {
            map.setView({ center, zoom });
            assert(isRed((await capture())(middle, middle)) === visible, `Visible point at zoom ${zoom} should be ${visible}`);
        }
        map.removeLayer('point');

        const coverage = { type: 'FeatureCollection' as const, features: [{ type: 'Feature' as const, properties: {},
            geometry: { type: 'Polygon' as const, coordinates: [[[-400, -400], [400, -400], [400, 400], [-400, 400], [-400, -400]]] } }] };
        for (const [id, color] of [['left', red], ['right', { r: 0, g: 0, b: 255, alpha: 1 }]] as const) {
            map.loadCollection(id, { type: 'polygons', collection: coverage });
            map.updateRenderInfo(id, { color });
        }
        map.setLayerClips(new Map([['left', [0, 0, 0.5, 1]], ['right', [0.5, 0, 1, 1]]]));
        const split = await capture();
        assert(isRed(split(40, middle)) && split(90, middle)[2] > 240, 'The two layers should fill their corresponding halves');
        assert((await map.queryFeatures(40, middle, { layer: 'left' }))[0] === 0, 'The visible half should remain pickable');
        assert((await map.queryFeatures(90, middle, { layer: 'left' })).length === 0, 'The clipped half should not be pickable');
        map.setLayerClips(new Map([['left', [0, 0, 0.8, 1]], ['right', [0.8, 0, 1, 1]]]));
        assert(isRed((await capture())(90, middle)), 'The clip should follow the divider');
        assert((await map.queryFeatures(90, middle, { layer: 'left' }))[0] === 0, 'Moving the clip should update the picking buffer');
        map.setLayerClips(new Map());
        assert((await capture())(40, middle)[2] > 240, 'Clearing the clips should restore the top layer');
        map.removeLayer('left');
        map.removeLayer('right');

        const parts: Geometry = { type: 'GeometryCollection', geometries: [
            point,
            { type: 'LineString', coordinates: [[40, -20], [40, 20]] },
            { type: 'Polygon', coordinates: [[[-72, -20], [-32, -20], [-32, 20], [-72, 20], [-72, -20]]] },
        ] };
        map.setGeometryHighlight(parts, { color: red });
        const overlay = await capture();
        assert(isRed(overlay(middle, middle)), 'Arbitrary point should draw over an empty map');
        const resolution = map.getResolution()!;
        assert(isRed(overlay(middle + 40 / resolution, middle)), 'Line from a mixed geometry should draw');
        assert(isRed(overlay(middle - 32 / resolution, middle)), 'Polygon outline from a mixed geometry should draw');
        assert(map.getLayerOrder().length === 0, 'Transient geometry must stay out of the layer registry');
        map.setGeometryHighlight(null);
        assert(!isRed((await capture())(middle, middle)), 'Clearing the overlay should restore the picture');

        map.setGeometryHighlight(point, { color: red, sourceCrs: 'EPSG:4326' });
        const measure = async () => {
            const read = await capture();
            return Array.from({ length: size }, (_, x) => read(x, middle)).filter(isRed).length;
        };
        const flatWidth = await measure();
        const terrain = { collection: { type: 'FeatureCollection' as const,
            bbox: [-1000, -1000, 1000, 1000] as [number, number, number, number],
            features: [{ type: 'Feature' as const, geometry: null, properties: { rasterResX: 3, rasterResY: 3, height: Array(9).fill(0) } }],
        }, property: 'height' };
        assert(flatWidth >= 12, `Expected a roughly 14-pixel flat symbol, saw ${flatWidth}`);
        for (const overlaySize of [128, 512]) {
            map.loadTerrain({ source: terrain, overlaySize });
            const drapedWidth = await measure();
            assert(Math.abs(drapedWidth - flatWidth) <= 3,
                `CSS point width should survive terrain texture size ${overlaySize}. Flat ${flatWidth}, terrain ${drapedWidth}.`);
        }

        map.removeTerrain();
        map.setGeometryHighlight(null);
        const labelModuleLoaded = () => performance.getEntriesByType('resource')
            .some(entry => entry.name.includes('/label-overlay'));
        assert(!labelModuleLoaded(), 'Rendering maps without labels must not load the label overlay module');
        const road = { type: 'FeatureCollection' as const, features: [{ type: 'Feature' as const, properties: { name: 'Curved road' },
            geometry: { type: 'LineString' as const, coordinates: [[-112, -25], [0, 20], [112, -25]] } }] };
        map.loadCollection('road', { type: 'polylines', collection: road });
        await map.setLayerLabels('road', { collection: road, style: { property: 'name', fontSize: 10 } });
        assert(labelModuleLoaded(), 'Configuring a label should load the overlay module on demand');
        const glyphs: DOMMatrix[] = [];
        const fillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (...args: Parameters<typeof fillText>) {
            if (this.canvas.hasAttribute('data-autk-labels')) glyphs.push(this.getTransform());
            return fillText.apply(this, args);
        };
        try { await capture(); } finally { CanvasRenderingContext2D.prototype.fillText = fillText; }
        assert(glyphs.some(glyph => glyph.b > 0.1) && glyphs.some(glyph => glyph.b < -0.1),
            'Curved text should rotate its glyphs to both slopes of the line');
        assert(Math.max(...glyphs.map(glyph => glyph.f)) - Math.min(...glyphs.map(glyph => glyph.f)) > 3,
            'Glyphs should follow different heights along the line');

        const error = await device.popErrorScope();
        assert(!error, error?.message ?? 'No GPU validation errors.');
        return { status: 'passed', checks: ['visible zoom ranges', 'layer swipe render and picking', 'mixed transient geometry and clear',
            'terrain CSS symbol sizing', 'lazy curved labels'] };
    } finally {
        readback?.destroy();
        map.destroy();
        canvas.remove();
    }
}
