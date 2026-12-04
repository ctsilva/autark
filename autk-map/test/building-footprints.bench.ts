import type { FeatureCollection, Polygon, MultiPolygon } from 'geojson';
import { AutkMap } from '../src/map';
import type { Triangles3DLayer } from '../src/layer-triangles3D';

// Run with autk-compute/test/run-webgpu.mjs. The review note describes fixture preparation.
export async function runWebGpuCases() {
    const query = new URL(import.meta.url).searchParams;
    const positiveOnly = query.get('scene') === 'positive';
    const response = await fetch('/.cache/nit-buildings.geojson');
    if (!response.ok) throw new Error('Expected .cache/nit-buildings.geojson at the repository root');
    const data: FeatureCollection<Polygon | MultiPolygon> = await response.json();
    if (positiveOnly) data.features = data.features.filter(f => Number(f.properties?.height) > 0);
    // Match the comparison fixture's local meter grid, retaining rings, heights and source order.
    const metersPerDegree = 6378137 * Math.PI / 180;
    const metersPerLongitude = metersPerDegree * Math.cos(-22.905 * Math.PI / 180);
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const f of data.features) {
        const polygons = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        for (const polygon of polygons) for (const ring of polygon) for (const p of ring) {
            p[0] = Math.round((p[0] + 43.11) * metersPerLongitude * 100) / 100;
            p[1] = Math.round((p[1] + 22.905) * metersPerDegree * 100) / 100;
            bounds[0] = Math.min(bounds[0], p[0]); bounds[2] = Math.max(bounds[2], p[0]);
            bounds[1] = Math.min(bounds[1], p[1]); bounds[3] = Math.max(bounds[3], p[1]);
        }
    }
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:960px;height:640px';
    document.body.append(canvas);
    const start = performance.now();
    const map = new AutkMap(canvas, { showUi: false });
    try {
        await map.init();
        map.loadCollection('city', { type: 'buildings', collection: data, property: 'properties.height', loadConfig: { instancedBuildingWalls: query.has('walls') } });
        map.updateRenderInfo('city', { isColorMap: true, isClick: true });
        map.fitBounds(bounds as [number, number, number, number]);
        map.draw();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        await map.renderer.device.queue.onSubmittedWorkDone();
        const firstFrameMs = performance.now() - start;
        const center = [(bounds[0] + bounds[2]) / 2 - map.layerManager.origin[0],
            (bounds[1] + bounds[3]) / 2 - map.layerManager.origin[1], 0];
        const distance = Math.max(bounds[2] - bounds[0], bounds[3] - bounds[1]);
        const frames: number[] = [];
        let last = 0;
        for (let i = 0; i < 150; i++) {
            const t = i * Math.PI / 180;
            map.camera.resetCamera([0, 0, 1], center, [center[0] + Math.sin(t) * distance,
                center[1] - Math.cos(t) * distance, distance]);
            map.requestRender();
            const now = await new Promise<number>(resolve => requestAnimationFrame(resolve));
            if (i >= 30) frames.push(now - last);
            last = now;
        }
        await map.renderer.device.queue.onSubmittedWorkDone();
        const orbitP95Ms = frames.sort((a, b) => a - b)[Math.ceil(frames.length * 0.95) - 1];
        const layer = map.layerManager.searchByLayerId('city') as Triangles3DLayer;
        let drawn = 0, unknown = 0, zero = 0, previous = 0;
        for (const [index, component] of layer.components.entries()) {
            if (component.nTriangles > previous) {
                drawn++;
                if (data.features[index].properties?.height == null) unknown++;
                if (data.features[index].properties?.height === 0) zero++;
            }
            previous = component.nTriangles;
        }
        return { scene: positiveOnly ? 'positive' : 'mixed', input: data.features.length, drawn, unknown, zero,
            triangles: layer.indices.length / 3, vertices: layer.position.length / 3, firstFrameMs, orbitP95Ms,
            width: map.renderer.pixelWidth, height: map.renderer.pixelHeight, dpr: devicePixelRatio,
            gpu: map.renderer.device.adapterInfo?.description };
    } finally {
        map.destroy();
        canvas.remove();
    }
}
