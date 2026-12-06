import { AutkMap, createGeoZarrTileSource, MapRuntimeEvent } from '@urban-toolkit/autk-map';
import { onExampleDispose, runExample, setExampleState } from '../example';
import { Hvolsvollur } from './geozarr-data';

async function main(): Promise<void> {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
    const details = document.querySelector<HTMLOutputElement>('#sample-status')!;
    const map = new AutkMap(canvas, { showUi: false, crs: 'EPSG:3857' });
    const controller = new AbortController();
    onExampleDispose(() => {
        controller.abort();
        map.destroy();
    });
    await map.init();
    if (!map.isInitialized) throw new Error('The map needs a working WebGPU device and canvas.');

    const layer = 'sentinel-reflectance';
    const source = await createGeoZarrTileSource({
        url: Hvolsvollur.url,
        bands: Hvolsvollur.bands,
        attribution: Hvolsvollur.attribution,
        ranges: [[0, 0.5], [0, 0.5], [0, 0.5]],
        signal: controller.signal,
    });
    map.setView({ center: Hvolsvollur.center, zoom: 9 });
    map.events.on(MapRuntimeEvent.LAYER_ERROR, ({ layerId, message }) => {
        if (layerId === layer && !map.getTileStats(layer)?.readyTiles) setExampleState('error', message);
    });
    map.events.on(MapRuntimeEvent.POINTER_CLICK, ({ x, y }) => {
        const sample = map.sampleRasterTile(layer, x, y);
        if (!sample || sample.values.every(value => value === null)) {
            details.value = 'No reflectance data at this location.';
            return;
        }
        const [red, green, blue] = sample.values.map(value => value?.toFixed(3) ?? 'No data');
        details.value = `Red ${red} · Green ${green} · Blue ${blue} · Tile ${sample.tile.z}/${sample.tile.x}/${sample.tile.y}`;
    });
    map.loadTiles(layer, { source });
    map.draw({ onDemand: true });
}

void runExample(main);
