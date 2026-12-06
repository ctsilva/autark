import type { FeatureCollection, Point } from 'geojson';

import { AutkMap } from '../src/map';
import { PointClusterLayer } from '../src/point-cluster-layer';

export async function runWebGpuCases() {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:256px;height:256px;transform:scale(0.8);transform-origin:0 0';
    document.body.append(canvas);
    const map = new AutkMap(canvas, { showUi: false, crs: 'EPSG:3857' });
    const assert = (value: boolean, message: string) => { if (!value) throw new Error(message); };
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const center = { longitude: 0, latitude: 0 };
    let clusters: PointClusterLayer | undefined;
    try {
        await map.init();
        map.setView({ center, zoom: 12 });
        map.draw();
        const data: FeatureCollection<Point> = {
            type: 'FeatureCollection',
            features: [-0.005, 0.005, 0.04].map((longitude, id) => ({
                type: 'Feature', id, properties: { name: `point ${id}` },
                geometry: { type: 'Point', coordinates: [longitude, 0] },
            })),
        };
        clusters = new PointClusterLayer(map, 'points', data, { radius: 40 });
        const picks = async (longitude: number) => {
            const [x, y] = map.lonLatToScreen(longitude, 0)!;
            const rect = canvas.getBoundingClientRect();
            return map.queryFeatures(x * canvas.clientWidth / rect.width,
                y * canvas.clientHeight / rect.height, { layer: 'points' });
        };
        await frame();
        assert(clusters.getMembers(0).map(feature => feature.id).join(',') === '0,1', 'Pick must resolve to both source IDs');
        const picked = await picks(0);
        assert(JSON.stringify(picked) === '[0]', `The cluster symbol must be pickable at its centroid, saw ${JSON.stringify(picked)}`);
        assert(clusters.getMembers(1)[0]?.id === 2, 'An isolated point remains a singleton');
        map.setView({ center, zoom: 15 });
        await frame();
        assert(clusters.getMembers(0).length === 1 && clusters.getMembers(1)[0]?.id === 1,
            'Zooming in must split the cluster');
        map.setView({ center, zoom: 12 });
        await frame();
        assert(clusters.getMembers(0).length === 2, 'Zooming out must regroup the points');
        clusters.setRadius(0);
        assert(clusters.getMembers(0).length === 1 && clusters.getMembers(2)[0]?.id === 2,
            'Zero radius must keep source points separate');
        clusters.setData({ ...data, features: [data.features[2]] });
        assert(clusters.getMembers(0)[0]?.properties?.name === 'point 2' && clusters.getMembers(1).length === 0,
            'A data replacement must replace membership and retain member attributes');
        clusters.destroy();
        assert(!map.getLayerOrder().includes('points'), 'Destroying a cluster layer must remove its visible layer');
        return { status: 'passed', checks: ['cluster picks', 'zoom regrouping', 'source IDs and replacement', 'layer teardown'] };
    } finally {
        clusters?.destroy();
        map.destroy();
        canvas.remove();
    }
}
