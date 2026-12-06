import type { VectorLayer } from './layer-vector';

type Normal = readonly [number, number, number];
const cached = new WeakMap<Uint32Array, Uint32Array<ArrayBuffer>>();

/** Keeps exterior edges and creases, discarding shared coplanar triangulation edges. */
export function buildingWireframeIndices(mesh: VectorLayer): Uint32Array<ArrayBuffer> {
    const previous = cached.get(mesh.indices);
    if (previous) return previous;
    const { position, indices } = mesh;
    const result: number[] = [];
    const vertexKey = (vertex: number) => `${position[vertex * 3]},${position[vertex * 3 + 1]},${position[vertex * 3 + 2]}`;
    let start = 0;
    for (const component of mesh.components) {
        const edges = new Map<string, { a: number; b: number; normal: Normal; shared: boolean; crease: boolean }>();
        for (let index = start; index < component.nTriangles * 3; index += 3) {
            const a = indices[index], b = indices[index + 1], c = indices[index + 2];
            const x = position[b * 3] - position[a * 3], y = position[b * 3 + 1] - position[a * 3 + 1], z = position[b * 3 + 2] - position[a * 3 + 2];
            const u = position[c * 3] - position[a * 3], v = position[c * 3 + 1] - position[a * 3 + 1], w = position[c * 3 + 2] - position[a * 3 + 2];
            const nx = y * w - z * v, ny = z * u - x * w, nz = x * v - y * u;
            const length = Math.hypot(nx, ny, nz);
            if (!(length > 0)) continue;
            const normal: Normal = [nx / length, ny / length, nz / length];
            for (const [first, second] of [[a, b], [b, c], [c, a]]) {
                const low = vertexKey(first), high = vertexKey(second);
                const key = low < high ? `${low}:${high}` : `${high}:${low}`;
                const edge = edges.get(key);
                if (!edge) {
                    edges.set(key, { a: first, b: second, normal, shared: false, crease: false });
                } else {
                    edge.shared = true;
                    const dot = normal[0] * edge.normal[0] + normal[1] * edge.normal[1] + normal[2] * edge.normal[2];
                    edge.crease ||= Math.abs(dot) < 1 - 1e-6;
                }
            }
        }
        for (const edge of edges.values()) if (!edge.shared || edge.crease) result.push(edge.a, edge.b);
        start = component.nTriangles * 3;
    }
    const lines = Uint32Array.from(result);
    cached.set(indices, lines);
    return lines;
}
