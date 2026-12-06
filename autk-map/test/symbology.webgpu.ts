import { Camera } from '@urban-toolkit/autk-core';
import type { FeatureCollection, Geometry } from 'geojson';
import { Triangles3DLayer } from '../src/layer-triangles3D';
import { AutkMap } from '../src/map';
import { PipelineBuildingSSAO } from '../src/pipeline-triangle-ssao';

export async function runWebGpuCases() {
    const viewport = 128;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = `width:${viewport}px;height:${viewport}px`;
    document.body.append(canvas);
    const map = new AutkMap(canvas, { showUi: false });
    const resources: Array<{ destroy(): void }> = [];
    const cases: string[] = [];
    const assert = (condition: boolean, message: string) => { if (!condition) throw new Error(message); };
    const camera = (height: number) => {
        const view = new Camera({ eye: [0, 0, height], lookAt: [0, 0, 0], up: [0, 1, 0] });
        view.resize(viewport, viewport);
        return view;
    };
    const collection = (geometry: Geometry, value: number | null = null): FeatureCollection => ({
        type: 'FeatureCollection', features: [{ type: 'Feature', geometry, properties: { value } }],
    });

    try {
        await map.init();
        const renderer = map.renderer;
        const device = renderer.device;
        const errors: string[] = [];
        device.addEventListener('uncapturederror', event => errors.push(event.error.message));
        device.pushErrorScope('validation');
        const texture = (format: GPUTextureFormat, sampleCount = 1, copy = false, size = viewport) => {
            const result = device.createTexture({ size: [size, size], format, sampleCount,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | (copy ? GPUTextureUsage.COPY_SRC : 0) });
            resources.push(result);
            return result;
        };
        const makeTargets = (size: number) => {
            const output = texture(renderer.canvasFormat, 1, true, size);
            const multisampled = texture(renderer.canvasFormat, renderer.sampleCount, false, size);
            const depth = texture('depth32float', renderer.sampleCount, false, size);
            const readback = device.createBuffer({ size: size * size * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            resources.push(readback);
            return { output, multisampled, depth, readback };
        };
        const standard = makeTargets(viewport);
        const highDpi = makeTargets(viewport * 2);
        const sample = async (id: string, view: Camera, scale = 1) => {
            const { output, multisampled, depth, readback } = scale === 1 ? standard : highDpi;
            const size = viewport * scale;
            renderer.start();
            const layer = map.layerManager.searchByLayerId(id)!;
            if (layer instanceof Triangles3DLayer) {
                const geometry = PipelineBuildingSSAO.beginSharedGeometryPass(renderer);
                layer.renderSceneGeometry(view, geometry);
                geometry.end();
            }
            const pass = renderer.commandEncoder.beginRenderPass({
                colorAttachments: [{ view: multisampled.createView(), resolveTarget: output.createView(),
                    loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
                depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
            });
            if (layer instanceof Triangles3DLayer) PipelineBuildingSSAO.compositeSharedPass(renderer, pass);
            else layer.renderPass(view, pass);
            pass.end();
            renderer.commandEncoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: size * 4 }, [size, size]);
            renderer.finish();
            await readback.mapAsync(GPUMapMode.READ);
            const data = new Uint8Array(readback.getMappedRange()).slice();
            readback.unmap();
            return (x: number, y: number) => {
                const i = (y * size + x) * 4;
                return renderer.canvasFormat.startsWith('bgra')
                    ? [data[i + 2], data[i + 1], data[i], data[i + 3]]
                    : [data[i], data[i + 1], data[i + 2], data[i + 3]];
            };
        };
        const red = { r: 255, g: 0, b: 0, alpha: 1 };
        map.loadCollection('point', { collection: collection({ type: 'Point', coordinates: [0, 0] }), type: 'points' });
        map.updateRenderInfo('point', { pointSize: 9, color: red, sizeUnits: 'pixels' });
        map.loadCollection('line', { collection: collection({ type: 'LineString', coordinates: [[-5, 0], [5, 0]] }), type: 'polylines' });
        map.updateRenderInfo('line', { polylinesWidth: 7, color: red, sizeUnits: 'pixels' });
        const near = camera(13);
        const far = camera(26);
        const middle = viewport / 2;
        for (const view of [near, far]) {
            for (const scale of [1, 2]) {
                const point = await sample('point', view, scale);
                const line = await sample('line', view, scale);
                const pointWidth = Array.from({ length: viewport * scale }, (_, x) => point(x, middle * scale)).filter(rgba => rgba[3] > 127).length;
                const lineWidth = Array.from({ length: viewport * scale }, (_, y) => line(middle * scale, y)).filter(rgba => rgba[3] > 127).length;
                assert(Math.abs(pointWidth - 18 * scale) <= 1, `Expected an 18-CSS-pixel point diameter at DPR ${scale}, observed ${pointWidth}.`);
                assert(Math.abs(lineWidth - 7 * scale) <= 1, `Expected a 7-CSS-pixel line width at DPR ${scale}, observed ${lineWidth}.`);
            }
        }
        cases.push('CSS-pixel line width and point diameter at two zoom levels and pixel ratios');

        const ortho = camera(13);
        ortho.setOrthographicBounds(-128, 128, -128, 128);
        map.loadCollection('default-point', { collection: collection({ type: 'Point', coordinates: [0, 0] }) });
        map.loadCollection('default-line', { collection: collection({ type: 'LineString', coordinates: [[-64, 0], [64, 0]] }) });
        const defaultPoint = await sample('default-point', ortho);
        const defaultLine = await sample('default-line', ortho);
        const defaultPointWidth = Array.from({ length: viewport }, (_, x) => defaultPoint(x, middle)).filter(pixel => pixel[3] > 127).length;
        const defaultLineWidth = Array.from({ length: viewport }, (_, y) => defaultLine(middle, y)).filter(pixel => pixel[3] > 127).length;
        assert(defaultPointWidth === 64, `The default 64-meter point radius should span 64 pixels across in this view. Observed ${defaultPointWidth}.`);
        assert(defaultLineWidth === 6, `The default 12-meter line width should span 6 pixels in this view. Observed ${defaultLineWidth}.`);
        map.loadCollection('default-border', { collection: collection({ type: 'Polygon', coordinates: [
            [[-64, -64], [64, -64], [64, 64], [-64, 64], [-64, -64]],
        ] }) });
        map.updateRenderInfo('default-border', { color: red, showBorders: true, strokeColor: { r: 0, g: 255, b: 0, alpha: 1 } });
        for (const scale of [1, 2]) {
            const image = await sample('default-border', ortho, scale);
            let coverage = 0;
            for (let x = 90 * scale; x < 105 * scale; x++) coverage += image(x, middle * scale)[1] / 255;
            assert(Math.abs(coverage - 1) < 0.51, `The default border should cover one device pixel at DPR ${scale}. Observed ${coverage}.`);
        }
        map.removeLayer('default-point');
        map.removeLayer('default-line');
        map.removeLayer('default-border');
        cases.push('Default meter-based points and lines and one-device-pixel borders');

        const tilted = new Camera({ eye: [0, -10, 3], lookAt: [0, 0, 0], up: [0, 0, 1] });
        tilted.resize(viewport, viewport);
        for (const [id, start] of [['behind-camera', [-5, -15]], ['clipped-reference', [-2, -6]]] as const) {
            map.loadCollection(id, { collection: collection({ type: 'LineString', coordinates: [[...start], [0, 0], [5, 3]] }) });
            map.updateRenderInfo(id, { sizeUnits: 'pixels', polylinesWidth: 8, color: red });
        }
        const crossing = await sample('behind-camera', tilted);
        const reference = await sample('clipped-reference', tilted);
        let different = 0;
        for (let y = middle - 10; y <= middle + 10; y++) {
            for (let x = middle - 10; x <= middle + 10; x++) {
                if (Math.abs(crossing(x, y)[3] - reference(x, y)[3]) > 127) different++;
            }
        }
        assert(different <= 2, `Clipping a neighbor outside the view changed ${different} join pixels.`);
        map.removeLayer('behind-camera');
        map.removeLayer('clipped-reference');
        cases.push('Screen-space join geometry is preserved when a neighbor crosses behind the camera');

        const polygon = collection({ type: 'Polygon', coordinates: [[[-3, -3], [3, -3], [3, 3], [-3, 3], [-3, -3]]] });
        map.loadCollection('polygon', { collection: polygon, type: 'polygons' });
        map.updateRenderInfo('polygon', { color: red, fillOpacity: 0.25, opacity: 0.8,
            strokeColor: { r: 0, g: 255, b: 0, alpha: 1 }, strokeOpacity: 0.5, borderWidth: 6 });
        const border = await sample('polygon', near);
        assert(Math.abs(border(middle, middle)[3] - 51) <= 1, 'Fill opacity applies at the center of the polygon.');
        const green = Array.from({ length: viewport - middle }, (_, x) => border(middle + x, middle)[1]).filter(channel => channel >= 100);
        assert(Math.abs(green.length - 6) <= 1, `Expected a 6-pixel outlined edge, observed ${green.length}.`);
        cases.push('Separate polygon fill and stroke alpha with a CSS-pixel outlined edge');

        map.loadMesh('building-opacity', {
            geometry: [{ position: new Float32Array([-3, -3, 1, 3, -3, 1, 0, 3, 1]), indices: new Uint32Array([0, 1, 2]) }],
            components: [{ nPoints: 3, nTriangles: 1, featureIndex: 0 }],
        });
        for (const id of ['point', 'polygon', 'building-opacity']) {
            map.updateRenderInfo(id, { color: red, opacity: 0.25, fillOpacity: 1, showBorders: false });
            const translucent = (await sample(id, near))(middle, middle);
            assert(Math.abs(translucent[3] - 64) <= 1, `${id} should use the layer opacity. Observed ${translucent}.`);
            assert(translucent[0] > 0 && translucent[0] <= translucent[3], `${id} should premultiply RGB by alpha. Observed ${translucent}.`);
            map.setSelection(id, [0]);
            const selected = (await sample(id, near))(middle, middle);
            assert(selected[3] === 255, `${id} selection should be opaque. Observed ${selected}.`);
            map.setSelection(id, []);
            map.updateRenderInfo(id, { opacity: 1 });
        }
        map.removeLayer('building-opacity');
        map.updateRenderInfo('polygon', { showBorders: true });
        cases.push('Default and selected pixel opacity for polygons, points, and buildings');

        map.loadMesh('building-wireframe', {
            geometry: [{ position: new Float32Array([-3, -3, 1, 3, -3, 1, 3, 3, 1, -3, 3, 1]), indices: new Uint32Array([0, 1, 2, 0, 2, 3]) }],
            components: [{ nPoints: 4, nTriangles: 2, featureIndex: 0 }],
        });
        map.updateRenderInfo('building-wireframe', { wireframe: true });
        const wireframe = await sample('building-wireframe', near);
        assert(wireframe(middle, middle)[3] === 0, 'The shared diagonal of a flat face should not be visible.');
        map.camera.restoreState(near.saveState());
        assert((await map.queryFeatures(middle, middle, { layer: 'building-wireframe', tolerance: 2 })).length === 0,
            'The wireframe center should not be pickable.');
        map.updateRenderInfo('building-wireframe', { wireframe: false });
        assert((await map.queryFeatures(middle, middle, { layer: 'building-wireframe' }))[0] === 0,
            'The same center should become pickable when the building is filled.');
        map.removeLayer('building-wireframe');
        cases.push('Wireframe uses exterior edges in both the visible and picking passes');

        map.updateColorMap('polygon', { colorMap: { explicitStops: {
            stops: [{ value: 0, color: '#0000ff' }, { value: 100, color: '#00ff00' }],
            fallback: '#00008080', interpolation: 'step',
        } } });
        map.updateThematic('polygon', { collection: polygon, property: 'properties.value' });
        map.updateRenderInfo('polygon', { isColorMap: true, fillOpacity: 1, opacity: 1 });
        const invalid = (await sample('polygon', near))(middle, middle);
        assert(Math.abs(invalid[2] - 64) <= 1 && Math.abs(invalid[3] - 128) <= 1, `Explicit fallback RGBA was ${invalid}.`);
        polygon.features[0].properties!.value = 100;
        map.updateThematic('polygon', { collection: polygon, property: 'properties.value' });
        const atStop = (await sample('polygon', near))(middle, middle);
        assert(atStop[1] === 255 && atStop[3] === 255, `The exact step boundary RGBA was ${atStop}.`);
        map.updateColorMap('polygon', { colorMap: { explicitStops: {
            stops: [{ value: 0, color: '#0000ff' }, { value: 100, color: '#00ff00' }], interpolation: 'linear',
        } } });
        polygon.features[0].properties!.value = 50;
        map.updateThematic('polygon', { collection: polygon, property: 'properties.value' });
        const betweenStops = (await sample('polygon', near))(middle, middle);
        assert(Math.abs(betweenStops[1] - 128) <= 1 && Math.abs(betweenStops[2] - 128) <= 1,
            `The halfway linear color was ${betweenStops}.`);
        cases.push('Exact thematic steps, linear interpolation, and transparent no-data fallback');

        map.updateRenderInfo('point', { featureStyle: { pointSize: [5], opacity: [0.5], color: [{ r: 0, g: 255, b: 0, alpha: 1 }] } });
        map.updateRenderInfo('line', { featureStyle: { polylinesWidth: [3], opacity: [0.5] } });
        map.updateRenderInfo('polygon', { featureStyle: { color: [{ r: 0, g: 0, b: 255, alpha: 1 }],
            strokeColor: [{ r: 255, g: 0, b: 0, alpha: 1 }], opacity: [0.5] }, strokeOpacity: 1 });
        const pointStyle = await sample('point', near);
        const lineStyle = await sample('line', near);
        const polygonStyle = await sample('polygon', near);
        const coverage = (read: (i: number) => number[]) => Array.from({ length: viewport }, (_, index) => read(index)).filter(pixel => pixel[3] > 64).length;
        assert(Math.abs(coverage(x => pointStyle(x, middle)) - 10) <= 1, 'Feature point radius overrides the layer radius.');
        assert(Math.abs(coverage(y => lineStyle(middle, y)) - 3) <= 1, 'Feature line width overrides the layer width.');
        assert(Math.abs(pointStyle(middle, middle)[1] - 128) <= 1, 'Feature point color and opacity apply together.');
        assert(Math.abs(polygonStyle(middle, middle)[2] - 128) <= 1, 'Feature fill overrides the layer colormap.');
        assert(Array.from({ length: viewport }, (_, x) => polygonStyle(x, middle)).some(rgba => rgba[0] >= 127), 'Feature stroke color is independent of fill.');
        cases.push('Per-feature point radius, line width, opacity, fill, and stroke');

        map.updateRenderInfo('polygon', { fillOpacity: 0, borderWidth: 0, featureStyle: {
            borderWidth: [10], strokeColor: [{ r: 255, g: 0, b: 0, alpha: 1 }],
        } });
        const wideOutline = await sample('polygon', near);
        const redEdge = Array.from({ length: viewport - middle }, (_, x) => middle + x).filter(x => wideOutline(x, middle)[0] >= 200);
        assert(Math.abs(redEdge.length - 10) <= 1, `Feature border should override zero and draw at 10 CSS pixels, got ${redEdge.length}.`);
        const edgeX = redEdge[Math.floor(redEdge.length / 2)];
        map.camera.restoreState(near.saveState());
        assert((await map.queryFeatures(middle, middle, { layer: 'polygon' })).length === 0, 'An outline-only polygon should have no interior hit.');
        assert((await map.queryFeatures(edgeX, middle, { layer: 'polygon' }))[0] === 0, 'The visible polygon outline should be pickable.');
        map.setFeatureSkipped('polygon', [0]);
        assert((await map.queryFeatures(edgeX, middle, { layer: 'polygon' })).length === 0, 'A skipped outline should have no hit.');
        map.setFeatureSkipped('polygon', []);
        map.updateRenderInfo('polygon', { strokeOpacity: 0 });
        assert((await map.queryFeatures(edgeX, middle, { layer: 'polygon' })).length === 0, 'A transparent outline should have no hit.');
        map.updateRenderInfo('polygon', { featureStyle: { borderWidth: [10] }, strokeColor: { ...red, alpha: 0.5 }, strokeOpacity: 0.5 });
        const polygonStroke = (await sample('polygon', near))(edgeX, middle);
        assert(Math.abs(polygonStroke[3] - 64) <= 1, `Polygon stroke fade should multiply authored alpha. Got ${polygonStroke}.`);
        cases.push('A feature border overrides zero layer width and picks only the visible outline');
        map.updateRenderInfo('point', { fillOpacity: 0, pointStrokeWidth: 1, strokeColor: { r: 0, g: 255, b: 0, alpha: 1 },
            featureStyle: { pointStrokeWidth: [4] } });
        const outline = await sample('point', near);
        assert(outline(middle, middle)[3] === 0 && outline(middle + 9, middle)[1] === 255, 'Circle stroke is visible around the transparent fill.');
        map.camera.restoreState(near.saveState());
        assert((await map.queryFeatures(middle, middle, { layer: 'point' })).length === 0, 'Transparent circle fill should not be pickable.');
        assert((await map.queryFeatures(middle + 9, middle, { layer: 'point' }))[0] === 0, 'Visible circle stroke should be pickable.');
        map.updateRenderInfo('point', { strokeColor: { ...red, alpha: 0.5 }, strokeOpacity: 0.5 });
        const pointStroke = (await sample('point', near))(middle + 9, middle);
        assert(Math.abs(pointStroke[3] - 64) <= 1, `Point stroke fade should multiply authored alpha. Got ${pointStroke}.`);
        map.updateRenderInfo('line', { strokeOpacity: 0.5, fillOpacity: 0, featureStyle: undefined });
        const lineStroke = (await sample('line', near))(middle, middle);
        assert(Math.abs(lineStroke[3] - 128) <= 1, `Polyline stroke opacity should control its width path. Got ${lineStroke}.`);
        cases.push('Stroke opacity and authored RGBA alpha apply consistently to explicit strokes');
        for (const id of ['point', 'line', 'polygon']) {
            map.updateRenderInfo(id, { fillOpacity: 1, featureStyle: { opacity: [0] } });
            assert((await map.queryFeatures(middle, middle, { layer: id, tolerance: 10 })).length === 0,
                `${id} should have no hits after feature opacity is set to zero.`);
        }
        for (const id of ['point', 'line', 'polygon']) {
            map.updateRenderInfo(id, { opacity: 0, featureStyle: undefined });
            assert((await map.queryFeatures(middle, middle, { layer: id, tolerance: 10 }))[0] === 0,
                `${id} should remain pickable at zero layer opacity.`);
            map.updateRenderInfo(id, { opacity: 1 });
        }
        map.updateRenderInfo('point', { pointStrokeWidth: 0, featureStyle: undefined });
        const zoom = map.getView()!.zoom;
        map.updateRenderInfo('point', { minZoom: zoom + 1 });
        assert((await map.queryFeatures(middle, middle, { layer: 'point' })).length === 0, 'A feature outside its zoom interval should not be picked.');
        map.updateRenderInfo('point', { minZoom: zoom, maxZoom: zoom });
        assert((await map.queryFeatures(middle, middle, { layer: 'point' }))[0] === 0, 'Zoom interval endpoints should both be inclusive.');
        map.updateRenderInfo('point', { minZoom: undefined, maxZoom: undefined });
        cases.push('Variable outline widths, transparent feature picking, and inclusive zoom visibility');

        const stamp = new OffscreenCanvas(4, 4);
        const stampContext = stamp.getContext('2d')!;
        stampContext.fillStyle = '#f0f';
        stampContext.fillRect(0, 0, 4, 4);
        stampContext.clearRect(0, 0, 2, 2);
        const bitmap = stamp.transferToImageBitmap();
        try {
            map.updateRenderInfo('point', { featureStyle: undefined, pointMarker: { image: bitmap, size: [16, 20], anchor: [0.5, 1] } });
            const rendered = await sample('point', near);
            assert(rendered(68, 55)[0] === 255 && rendered(68, 55)[2] === 255, 'Marker image appears above its bottom-center anchor.');
            assert(rendered(58, 47)[3] === 0 && rendered(68, 67)[3] === 0, 'Marker texture transparency and anchor affect its footprint.');
            map.camera.restoreState(near.saveState());
            assert((await map.queryFeatures(68, 55, { layer: 'point' }))[0] === 0, 'Picking uses the marker symbol.');
            assert((await map.queryFeatures(58, 47, { layer: 'point' })).length === 0, 'Picking ignores transparent marker pixels.');
        } finally {
            map.updateRenderInfo('point', { pointMarker: undefined });
            bitmap.close();
        }
        cases.push('Bitmap point marker dimensions, anchor, and alpha-aware picking');
        map.updateRenderInfo('point', { pointMarker: {} });
        const pin = await sample('point', near);
        assert(pin(middle, middle - 14)[3] > 0 && pin(middle, middle + 2)[3] === 0, 'The built-in pin should anchor by its bottom tip.');
        map.updateRenderInfo('point', { pointMarker: undefined });
        cases.push('Default bitmap pin and bottom-tip anchor');

        const { LabelOverlay } = await import('../src/label-overlay');
        const labels = new LabelOverlay(canvas);
        resources.push(labels);
        const labelCanvas = () => canvas.parentElement!.querySelector<HTMLCanvasElement>('canvas[data-autk-labels]');
        assert(!labelCanvas(), 'Label overlay is lazy before a label source is set.');
        const shapes: FeatureCollection = { type: 'FeatureCollection', features: [
            { type: 'Feature', properties: { name: 'Park' }, geometry: { type: 'Polygon', coordinates: [[[-5, -1], [-3, -1], [-3, 1], [-5, 1], [-5, -1]]] } },
            { type: 'Feature', properties: { name: 'Road' }, geometry: { type: 'LineString', coordinates: [[-2, -0.5], [0, 0], [2, -0.5]] } },
            { type: 'Feature', properties: { name: 'Point' }, geometry: { type: 'Point', coordinates: [4, 0] } },
        ] };
        labels.set('red', shapes, { property: 'name', fillColor: '#f00', fontSize: 9 });
        labels.set('green', shapes, { property: 'name', fillColor: '#0f0', fontSize: 9, haloColor: '#000', haloWidth: 1 });
        const renderLabels = (hideGreen: boolean) => labels.render(near, [0, 0], viewport, viewport, 2, ['red', 'green'],
            id => ({ visible: true, opacity: 1, isFeatureHidden: index => hideGreen && id === 'green' && index === 1 }));
        const labelCoverage = (x0: number, x1: number, channel: number) => {
            const context = labelCanvas()!.getContext('2d')!;
            const data = context.getImageData(x0 * 2, 40 * 2, (x1 - x0) * 2, 48 * 2).data;
            let lit = 0;
            for (let i = channel; i < data.length; i += 4) if (data[i] > 200 && data[i + 3 - channel] > 100) lit++;
            return lit;
        };
        renderLabels(false);
        assert(labelCanvas()?.width === 256, 'Label overlay updates its physical pixel dimensions.');
        assert(labelCoverage(10, 42, 1) > 0 && labelCoverage(45, 82, 1) > 0 && labelCoverage(85, 125, 1) > 0,
            'Polygon, along-line, and point labels appear at their respective screen positions.');
        assert(labelCoverage(0, 128, 0) === 0, 'Topmost labels suppress overlapping lower labels.');
        renderLabels(true);
        assert(labelCoverage(45, 82, 0) > 0 && labelCoverage(45, 82, 1) === 0, 'A layer mask removes its label before collision selection.');
        labels.remove('red');
        labels.remove('green');
        assert(!labelCanvas(), 'Removing all label sources releases the overlay.');
        cases.push('Lazy HiDPI label canvas, point/polygon/line placement, collisions, and masked labels');

        const count = 100_000;
        const manyPoints: FeatureCollection = { type: 'FeatureCollection', features: Array.from({ length: count }, (_, index) => ({
            type: 'Feature', properties: { index }, geometry: { type: 'Point', coordinates: [index % 500 * 50, Math.floor(index / 500) * 50] },
        })) };
        map.loadCollection('many-points', { collection: manyPoints, type: 'points' });
        map.updateRenderInfo('many-points', { sizeUnits: 'pixels', pointSize: 1 });
        await sample('many-points', near);
        const filterMilliseconds: number[] = [];
        for (const offset of [0, 1]) {
            const masked = Array.from({ length: count / 2 }, (_, index) => index * 2 + offset);
            const start = performance.now();
            map.setFeatureSkipped('many-points', masked);
            const rendered = await sample('many-points', near);
            filterMilliseconds.push(Math.round((performance.now() - start) * 100) / 100);
            assert(Number(rendered(middle, middle)[3] > 0) === offset, 'Changing the feature mask updates the displayed features.');
        }
        cases.push('Two sequential 50,000-feature masks on a 100,000-point source');

        const labeledPoint: FeatureCollection = { type: 'FeatureCollection', features: [shapes.features[2]!] };
        const empty: FeatureCollection = { type: 'FeatureCollection', features: [] };
        const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const hasLabelPixels = () => {
            const overlay = labelCanvas();
            return !!overlay && overlay.getContext('2d')!.getImageData(0, 0, overlay.width, overlay.height).data
                .some((value, index) => index % 4 === 3 && value > 0);
        };
        map.draw();
        map.setView({ center: { longitude: 0, latitude: 0 }, zoom: 20 });
        map.loadCollection('labeled-point', { type: 'points', collection: labeledPoint });
        assert(!labelCanvas(), 'Loading a map layer should not allocate a label overlay.');
        await map.setLayerLabels('labeled-point', { collection: labeledPoint, style: { property: 'name' } });
        await nextFrame();
        assert(hasLabelPixels(), 'The map should draw the configured label.');
        map.updateCollection('labeled-point', empty);
        await nextFrame();
        assert(!hasLabelPixels(), 'Removing the feature should remove its label.');
        map.updateCollection('labeled-point', labeledPoint);
        await nextFrame();
        assert(hasLabelPixels(), 'Replacing the collection should reuse its label style.');
        map.removeLayer('labeled-point');
        cases.push('Map labels follow collection replacements without resetting the style');

        const log = (await device.popErrorScope())?.message;
        assert(!log && !errors.length, `WebGPU validation errors: ${[log, ...errors].filter(Boolean).join(', ')}`);
        return { cases, filterMilliseconds };
    } finally {
        for (const resource of resources) resource.destroy();
        map.destroy();
        canvas.remove();
    }
}
