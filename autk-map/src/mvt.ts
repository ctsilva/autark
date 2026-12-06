/**
 * @module VectorTileMvt
 * Thin wrappers around the Mapbox Vector Tile (MVT) protobuf decoder.
 *
 * `readMvt` parses a tile with `@mapbox/vector-tile`. `readMvtFeatureIds`
 * reads the feature ID field directly from the protobuf, because the ordinary
 * number reader cannot represent IDs above `Number.MAX_SAFE_INTEGER`. The
 * vector tile mesh builder uses both, and the source-layer listing uses
 * `readMvt` to find layer names.
 */

import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';

/**
 * Parses an uncompressed MVT tile.
 *
 * Mapbox's decoder uses the read methods shared with the PBF v5 reader.
 *
 * @param bytes Raw protobuf bytes of one tile.
 * @returns The parsed tile, with its source layers by name.
 */
export function readMvt(bytes: ArrayBuffer): VectorTile {
    // Mapbox's declaration still names the combined PBF v4 reader/writer class.
    const reader = new PbfReader(bytes) as unknown as ConstructorParameters<typeof VectorTile>[0];
    return new VectorTile(reader);
}

/**
 * Read original IDs as decimal strings when the ordinary PBF number reader loses precision.
 *
 * Only IDs above `Number.MAX_SAFE_INTEGER` are recorded; smaller IDs are left
 * to the ordinary reader.
 *
 * @param bytes Raw protobuf bytes of one tile.
 * @returns For each source layer with at least one such ID, a map from the
 * feature's index in that layer to its ID as a decimal string.
 * @throws When a feature ID varint is longer than 10 bytes or is cut off.
 */
export function readMvtFeatureIds(bytes: ArrayBuffer): Map<string, Map<number, string>> {
    const layers = new Map<string, Map<number, string>>();
    const reader = new PbfReader(bytes);
    reader.readFields((tag, _, tile) => {
        // Tile field 3 is a layer; layer field 1 is its name, field 2 a feature, feature field 1 its ID.
        if (tag !== 3) return;
        const layer = { name: '', index: 0, ids: new Map<number, string>() };
        tile.readMessage((field, data, layerReader) => {
            if (field === 1) data.name = layerReader.readString();
            if (field !== 2) return;
            const index = data.index++;
            layerReader.readMessage((featureField, _, feature) => {
                if (featureField !== 1) return;
                // Decode the varint by hand with BigInt so no bits are lost.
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
