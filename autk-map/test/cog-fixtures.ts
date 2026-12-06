import { tileLonLatBounds } from '../src/tile-index';

/** Two tiled TIFF directories with distinguishable baseline and overview values. */
export function geographicCogFixture(
    pixelIsPoint = false, overviews = true, overviewScale = 1, bounds = tileLonLatBounds({ z: 1, x: 1, y: 0 }),
) {
    const tileSize = 16;
    const baseOffset = 4096;
    const overviewOffset = 8192;
    const bytes = new ArrayBuffer(overviewOffset + tileSize * tileSize);
    const view = new DataView(bytes);
    view.setUint16(0, 0x4949);
    view.setUint16(2, 42, true);
    view.setUint32(4, 8, true);

    function addDirectory(offset: number, next: number, dataOffset: number, size: number, overview: boolean) {
        const span = size / tileSize;
        const blockPixels = tileSize * tileSize;
        const scale = overview ? overviewScale : 1;
        const blockOffsets = Array.from({ length: span * span }, (_, i) => dataOffset + i * blockPixels);
        const directory: Array<[tag: number, type: 3 | 4 | 12, values: number[]]> = [
            [254, 4, [Number(overview)]],          // NewSubfileType
            [256, 4, [size]], [257, 4, [size]],  // ImageWidth, ImageLength
            [258, 3, [8]], [259, 3, [1]], [262, 3, [1]], [277, 3, [1]],
            [322, 4, [tileSize]], [323, 4, [tileSize]],
            [324, 4, blockOffsets], [325, 4, blockOffsets.map(() => blockPixels)],
            [33550, 12, [(bounds.east - bounds.west) * scale / size, (bounds.north - bounds.south) * scale / size, 0]],
            [33922, 12, [0, 0, 0, bounds.west, bounds.north, 0]],
            [34735, 3, [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, pixelIsPoint ? 2 : 1, 2048, 0, 1, 4326]],
        ];
        view.setUint16(offset, directory.length, true);
        const nextPointer = offset + 2 + directory.length * 12;
        view.setUint32(nextPointer, next, true);
        let payload = nextPointer + 4;
        directory.forEach(([tag, type, values], index) => {
            const field = offset + 2 + index * 12;
            const width = type === 3 ? 2 : type === 4 ? 4 : 8;
            const length = width * values.length;
            const start = length <= 4 ? field + 8 : payload;
            view.setUint16(field, tag, true);
            view.setUint16(field + 2, type, true);
            view.setUint32(field + 4, values.length, true);
            if (length > 4) { view.setUint32(field + 8, start, true); payload += length; }
            values.forEach((value, index) => {
                const position = start + index * width;
                if (type === 3) view.setUint16(position, value, true);
                else if (type === 4) view.setUint32(position, value, true);
                else view.setFloat64(position, value, true);
            });
        });
        for (let row = 0; row < size; row++) {
            for (let col = 0; col < size; col++) {
                const block = Math.floor(row / tileSize) * span + Math.floor(col / tileSize);
                const index = blockOffsets[block]! + (row % tileSize) * tileSize + col % tileSize;
                view.setUint8(index, overview ? 200 + row : row + col);
            }
        }
    }

    addDirectory(8, overviews ? 1024 : 0, baseOffset, 32, false);
    if (overviews) addDirectory(1024, 0, overviewOffset, 16, true);
    return { bytes, bounds, baseOffset, overviewOffset };
}
