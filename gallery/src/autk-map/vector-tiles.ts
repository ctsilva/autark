import { AutkMap, MapRuntimeEvent } from '@urban-toolkit/autk-map';
import { onExampleDispose, runExample } from '../example';

async function main(): Promise<void> {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
    const details = document.querySelector<HTMLOutputElement>('#feature-status')!;
    const base = (import.meta as ImportMeta & { env: { BASE_URL: string } }).env.BASE_URL;
    const map = new AutkMap(canvas, { showUi: false, crs: 'EPSG:3857' });
    onExampleDispose(() => map.destroy());
    await map.init();
    if (!map.isInitialized) throw new Error('The map needs a working WebGPU device and canvas.');

    const layer = 'sample-regions';
    map.setView({ center: { longitude: 6, latitude: 64 }, zoom: 2 });
    map.loadVectorTiles({
        id: layer,
        source: {
            urlTemplate: `${base}data/vector-tiles/{z}/{x}/{y}.pbf`,
            attribution: 'Autark synthetic vector tiles',
            bounds: [-60, 50, 80, 80],
            maxZoom: 1,
        },
        sourceLayer: 'regions',
        type: 'polygons',
        property: 'value',
        featureIdProperty: 'key',
        colorMap: {
            explicitStops: {
                interpolation: 'step',
                stops: [{ value: 0, color: '#2d769e' }, { value: 50, color: '#db8841' }],
            },
        },
    });

    let click = 0;
    map.events.on(MapRuntimeEvent.POINTER_CLICK, async ({ x, y }) => {
        const request = ++click;
        const [hit] = await map.queryVectorTileFeatures(x, y, { layer, tolerance: 2 });
        if (request !== click) return;
        map.setVectorTileSelection(layer, hit?.id === undefined ? [] : [hit.id]);
        details.value = hit
            ? `${hit.properties.name} · Score ${hit.properties.value} · Tile ${hit.tile.z}/${hit.tile.x}/${hit.tile.y}`
            : 'Select a region to see its score and tile.';
    });
    map.draw({ onDemand: true });
}

void runExample(main);
