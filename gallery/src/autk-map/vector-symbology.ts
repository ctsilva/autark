import { AutkMap } from '@urban-toolkit/autk-map';
import type { FeatureCollection, Point, Polygon } from 'geojson';
import { onExampleDispose, runExample } from '../example';

async function main(): Promise<void> {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
    const map = new AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
    onExampleDispose(() => map.destroy());
    await map.init();
    if (!map.isInitialized) throw new Error('The map needs a working WebGPU device and canvas.');
    map.setView({ center: { longitude: -73.99, latitude: 40.72 }, zoom: 17, pitch: 42, bearing: 18 });

    const sites = [-73.9914, -73.9903, -73.9892];
    const south = 40.7196;
    const north = 40.7202;
    const buildings: FeatureCollection<Polygon> = {
        type: 'FeatureCollection',
        features: sites.map((west, index) => {
            const east = west + 0.00065;
            return {
                type: 'Feature',
                geometry: { type: 'Polygon', coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] },
                properties: { stories: [3, 7, 11][index] },
            };
        }),
    };
    map.loadCollection('buildings', {
        collection: buildings,
        type: 'buildings',
        sourceCrs: 'EPSG:4326',
        loadConfig: {
            buildingExtrusion: {
                height: { property: 'stories', domain: [0, 12], range: [0, 52] },
            },
        },
    });
    map.updateColorMap('buildings', { colorMap: { explicitStops: {
        interpolation: 'step',
        stops: [
            { value: 0, color: '#659e77', label: 'Up to 4 stories' },
            { value: 5, color: '#2e7596', label: '5 to 8 stories' },
            { value: 9, color: '#7d569b', label: '9 or more stories' },
        ],
    } } });
    map.updateThematic('buildings', { collection: buildings, property: 'properties.stories' });
    map.updateRenderInfo('buildings', { isColorMap: true });

    const entrances: FeatureCollection<Point> = {
        type: 'FeatureCollection',
        features: sites.map((west, index) => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [west + 0.000325, south - 0.00016] },
            properties: { name: ['West entrance', 'Main entrance', 'East entrance'][index] },
        })),
    };
    map.loadCollection('entrances', { collection: entrances, sourceCrs: 'EPSG:4326', type: 'points' });
    map.updateRenderInfo('entrances', {
        sizeUnits: 'pixels',
        color: { r: 197, g: 89, b: 48, alpha: 1 },
        featureStyle: { pointSize: [5, 8, 11], opacity: [0.6, 0.8, 1] },
    });
    await map.setLayerLabels('entrances', {
        collection: entrances, sourceCrs: 'EPSG:4326',
        style: { property: 'name', fontSize: 13, baseline: 'bottom', haloColor: '#fff' },
    });
    const wireframe = document.querySelector<HTMLInputElement>('#wireframe')!;
    wireframe.addEventListener('change', () =>
        map.updateRenderInfo('buildings', { wireframe: wireframe.checked }));
    const showEntrances = document.querySelector<HTMLInputElement>('#entrances')!;
    showEntrances.addEventListener('change', () =>
        map.updateRenderInfo('entrances', { isSkip: !showEntrances.checked }));
    map.draw({ onDemand: true });
}

void runExample(main);
