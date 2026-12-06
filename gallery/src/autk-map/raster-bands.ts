import { EARTH_RADIUS, lonLatToCrs } from '@urban-toolkit/autk-core';
import { AutkMap, MapRuntimeEvent } from '@urban-toolkit/autk-map';
import type { CustomTileSource, RasterBandExpression } from '@urban-toolkit/autk-map';
import { onExampleDispose, runExample } from '../example';

const CENTER = { longitude: 5.6, latitude: 47.3 };
const CRS = 'EPSG:3857';
const TILE_SIDE = 128;
const HALF_WORLD = Math.PI * EARTH_RADIUS;
const [CENTER_X, CENTER_Y] = lonLatToCrs(CRS, CENTER.longitude, CENTER.latitude);

const red: RasterBandExpression = ['band', 0];
const nearInfrared: RasterBandExpression = ['band', 1];
const vegetationIndex: RasterBandExpression = ['/', ['-', nearInfrared, red], ['+', nearInfrared, red]];

/** Evaluate the same synthetic fields at any XYZ resolution so tile edges agree. */
const source: CustomTileSource = {
    attribution: 'Autark synthetic raster',
    bounds: [-1, 42.5, 12.2, 52],
    tileSize: TILE_SIDE,
    maxZoom: 14,
    async loadTile(z, x, y, signal) {
        signal.throwIfAborted();
        const red = new Float32Array(TILE_SIDE ** 2);
        const infrared = new Float32Array(red.length);
        const preview = new ImageData(TILE_SIDE, TILE_SIDE);
        const tileWidth = 2 * HALF_WORLD / 2 ** z;

        for (let row = 0; row < TILE_SIDE; row++) {
            const north = (HALF_WORLD - (y + (row + 0.5) / TILE_SIDE) * tileWidth - CENTER_Y) / 100000;
            for (let col = 0; col < TILE_SIDE; col++) {
                const east = (-HALF_WORLD + (x + (col + 0.5) / TILE_SIDE) * tileWidth - CENTER_X) / 130000;
                const channel = east - 0.48 * Math.sin(north * 0.85) - 0.16 * Math.sin(north * 2.15);
                const water = Math.exp(-(channel * channel) / 0.04);
                const hills = 0.5 + 0.5 * Math.sin(east * 1.45 + Math.sin(north * 2.7)) * Math.cos(north * 1.35 + Math.cos(east));
                const variation = Math.sin(east * 4.1 + north * 3.23) * Math.cos(east * 1.48 - north * 5.85);
                const vegetation = Math.max(0, Math.min(1, 0.25 + 0.7 * hills + 0.1 * variation - water * 0.85));
                const pixel = row * TILE_SIDE + col;
                red[pixel] = 0.34 - vegetation * 0.23;
                infrared[pixel] = 0.23 + vegetation * 0.52;
                const gray = infrared[pixel] * 255;
                const offset = pixel * 4;
                preview.data[offset] = gray;
                preview.data[offset + 1] = gray;
                preview.data[offset + 2] = gray;
                preview.data[offset + 3] = 255;
            }
        }

        return { image: await createImageBitmap(preview), raw: { crs: CRS, width: TILE_SIDE, height: TILE_SIDE, bands: [red, infrared] } };
    },
};

async function main(): Promise<void> {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
    const values = document.querySelector<HTMLOutputElement>('#raster-values')!;
    const map = new AutkMap(canvas, { crs: CRS, showUi: false });
    onExampleDispose(() => map.destroy());
    await map.init();
    if (!map.isInitialized) throw new Error('The map needs a working WebGPU device and canvas.');

    const layer = 'vegetation';
    map.setView({ center: CENTER, zoom: 6.9 });
    map.loadTiles(layer, {
        source,
        colorStyle: {
            expression: vegetationIndex,
            sampling: 'linear',
            colorMap: {
                interpolation: 'linear',
                stops: [
                    { value: -0.2, color: '#093763' },
                    { value: 0.08, color: '#3d8390' },
                    { value: 0.25, color: '#e0c186' },
                    { value: 0.5, color: '#7ca75a' },
                    { value: 0.8, color: '#164d3b' },
                ],
            },
        },
    });
    map.events.on(MapRuntimeEvent.POINTER_CLICK, ({ x, y }) => {
        const result = map.sampleRasterTile(layer, x, y);
        const [red, infrared] = result?.values ?? [];
        values.value = red === null || red === undefined || infrared === null || infrared === undefined
            ? 'No raster samples at this location.'
            : `Red ${red.toFixed(3)} · Near-infrared ${infrared.toFixed(3)} · Vegetation index ${((infrared - red) / (infrared + red)).toFixed(3)}`;
    });
    map.draw();
}

void runExample(main);
