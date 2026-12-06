import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

/** Mapbox's decoder uses the read methods shared with the PBF v5 reader. */
export function readMvt(bytes: ArrayBuffer): VectorTile {
    // Mapbox's declaration still names the combined PBF v4 reader/writer class.
    const reader = new PbfReader(bytes) as unknown as ConstructorParameters<typeof VectorTile>[0];
    return new VectorTile(reader);
}

/** Read original IDs as decimal strings when the ordinary PBF number reader loses precision. */
export function readMvtFeatureIds(bytes: ArrayBuffer): Map<string, Map<number, string>> {
    const layers = new Map<string, Map<number, string>>();
    const reader = new PbfReader(bytes);
    reader.readFields((tag, _, tile) => {
        if (tag !== 3) return;
        const layer = { name: '', index: 0, ids: new Map<number, string>() };
        tile.readMessage((field, data, layerReader) => {
            if (field === 1) data.name = layerReader.readString();
            if (field !== 2) return;
            const index = data.index++;
            layerReader.readMessage((featureField, _, feature) => {
                if (featureField !== 1) return;
                let id = 0n;
                let shift = 0n;
                for (let i = 0; i < 10 && feature.pos < feature.length; i++) {
                    const byte = feature.buf[feature.pos++];
                    id |= BigInt(byte & 0x7f) << shift;
                    if (byte < 0x80) {
                        if (id > BigInt(Number.MAX_SAFE_INTEGER)) data.ids.set(index, id.toString());
                        return;
                    }
                    shift += 7n;
                }
                throw new Error('Invalid MVT feature identifier.');
            }, undefined);
        }, layer);
        if (layer.ids.size) layers.set(layer.name, layer.ids);
    }, undefined);
    return layers;
}
