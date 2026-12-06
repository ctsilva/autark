import { PbfWriter } from 'pbf';

type Point = readonly [number, number];

export interface FixtureFeature {
    type: 1 | 2 | 3;
    paths: readonly (readonly Point[])[];
    id?: number | bigint;
    properties?: Record<string, number | string | boolean>;
}

export const extent = 16;

function encodeGeometry({ type, paths }: FixtureFeature): number[] {
    let x = 0;
    let y = 0;
    const geometry: number[] = [];
    const zigzag = (delta: number) => delta < 0 ? -2 * delta - 1 : 2 * delta;
    const position = ([nextX, nextY]: Point) => {
        geometry.push(zigzag(nextX - x), zigzag(nextY - y));
        x = nextX;
        y = nextY;
    };

    for (const path of paths) {
        const [first, ...remaining] = path;
        if (type === 1) {
            geometry.push(path.length * 8 + 1);
            path.forEach(position);
            continue;
        }
        geometry.push(9);
        position(first);
        geometry.push(remaining.length * 8 + 2);
        remaining.forEach(position);
        if (type === 3) geometry.push(15);
    }
    return geometry;
}

export function encodeVectorTile(layers: Record<string, FixtureFeature[]>, tileExtent = extent): ArrayBuffer {
    const tile = new PbfWriter();
    for (const [name, features] of Object.entries(layers)) {
        tile.writeMessage(3, (sourceFeatures, layer) => {
            layer.writeStringField(1, name);
            layer.writeVarintField(5, tileExtent);
            layer.writeVarintField(15, 2);
            const keys: string[] = [];
            const values: Array<string | number | boolean> = [];
            for (const feature of sourceFeatures) {
                layer.writeMessage(2, (record, writer) => {
                    if (typeof record.id === 'number') writer.writeVarintField(1, record.id);
                    if (typeof record.id === 'bigint') {
                        writer.writeTag(1, 0);
                        writer.realloc(10);
                        let id = record.id;
                        while (id >= 128n) {
                            writer.buf[writer.pos++] = Number(id & 127n) | 128;
                            id >>= 7n;
                        }
                        writer.buf[writer.pos++] = Number(id);
                    }
                    const tags: number[] = [];
                    for (const [key, value] of Object.entries(record.properties ?? {})) {
                        let keyIndex = keys.indexOf(key);
                        if (keyIndex === -1) keyIndex = keys.push(key) - 1;
                        let valueIndex = values.indexOf(value);
                        if (valueIndex === -1) valueIndex = values.push(value) - 1;
                        tags.push(keyIndex, valueIndex);
                    }
                    writer.writePackedVarint(2, tags);
                    writer.writeVarintField(3, record.type);
                    writer.writePackedVarint(4, encodeGeometry(record));
                }, feature);
            }
            for (const key of keys) layer.writeStringField(3, key);
            for (const value of values) {
                layer.writeMessage(4, (entry, writer) => {
                    if (typeof entry === 'string') writer.writeStringField(1, entry);
                    if (typeof entry === 'number') writer.writeDoubleField(3, entry);
                    if (typeof entry === 'boolean') writer.writeBooleanField(7, entry);
                }, value);
            }
        }, features);
    }
    return new Uint8Array(tile.finish()).buffer;
}

export function encodePmtiles(tile: ArrayBuffer, tileType = 1): ArrayBuffer {
    const directory = new PbfWriter();
    // One addressed tile with ID 0, run length 1, and offset 0 encoded as 1.
    for (const value of [1, 0, 1, tile.byteLength, 1]) directory.writeVarint(value);
    const root = directory.finish();
    const metadata = new TextEncoder().encode(JSON.stringify({ vector_layers: [{ id: 'regions' }, { id: 'places' }] }));
    const headerSize = 127;
    const metadataOffset = headerSize + root.length;
    const tileOffset = metadataOffset + metadata.length;
    const archive = new Uint8Array(tileOffset + tile.byteLength);
    archive.set(new TextEncoder().encode('PMTiles'));
    archive.set(root, headerSize);
    archive.set(metadata, metadataOffset);
    archive.set(new Uint8Array(tile), tileOffset);
    const header = new DataView(archive.buffer);
    header.setUint8(7, 3);
    for (const [offset, value] of [
        [8, headerSize], [16, root.length], [24, metadataOffset], [32, metadata.length], [40, tileOffset],
        [56, tileOffset], [64, tile.byteLength], [72, 1], [80, 1], [88, 1],
    ]) header.setBigUint64(offset, BigInt(value), true);
    for (const offset of [96, 97, 98]) header.setUint8(offset, 1);
    header.setUint8(99, tileType);
    for (const [offset, value] of [[102, -180], [106, -85], [110, 180], [114, 85]]) {
        header.setInt32(offset, value * 1e7, true);
    }
    return archive.buffer;
}
