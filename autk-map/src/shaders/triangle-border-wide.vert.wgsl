@group(1) @binding(0) var<uniform> modelView: mat4x4f;
@group(1) @binding(1) var<uniform> projection: mat4x4f;
@group(2) @binding(0) var<uniform> size: vec4f;
@group(2) @binding(1) var<storage, read> positions: array<vec2f>;
@group(2) @binding(2) var<storage, read> edgeIndices: array<u32>;
@group(2) @binding(3) var<storage, read> skipped: array<f32>;
@group(2) @binding(4) var<storage, read> neighbors: array<vec2u>;
@group(2) @binding(5) var<storage, read> featureStyle: array<f32>;
@group(3) @binding(0) var<storage, read> pickingIds: array<u32>;

#include polyline-expansion.wgsl

struct VSOut {
    @builtin(position) position: vec4f,
    @location(0) skip: f32,
    @location(1) featureOpacity: f32,
    @location(2) color: vec4f,
};

const quadSide = array<f32, 6>(1.0, -1.0, 1.0, 1.0, -1.0, -1.0);

fn borderVertex(vertex: u32, edge: u32) -> VSOut {
    let start = edgeIndices[edge * 2u];
    let end = edgeIndices[edge * 2u + 1u];
    var at = end;
    var sideRole = vec2f(0.0);
    if (vertex < 6u) {
        let atStart = vertex == 0u || vertex == 1u || vertex == 4u;
        at = select(end, start, atStart);
        sideRole = vec2f(quadSide[vertex], select(-1.0, 1.0, atStart));
    } else {
        // An extra triangle fills each side of a bevel. Both degenerate at miter joins.
        let side = select(-1.0, 1.0, vertex < 9u);
        let corner = (vertex - 6u) % 3u;
        if (corner < 2u) { sideRole = vec2f(side, select(-1.0, 1.0, corner == 1u)); }
    }
    let center = positions[at];
    let adjacent = neighbors[at];
    let node = PolylineAdjacency(positions[adjacent.x], positions[adjacent.y]);
    let styleOffset = select(0u, at * 6u, arrayLength(&featureStyle) > 6u);
    let width = select(size.x, featureStyle[styleOffset], featureStyle[styleOffset] >= 0.0);
    var out: VSOut;
    out.position = polylinePosition(projection * modelView, center, node, sideRole, width, size);
    out.skip = max(skipped[start], skipped[end]);
    out.featureOpacity = featureStyle[styleOffset + 1u];
    out.color = vec4f(featureStyle[styleOffset + 2u], featureStyle[styleOffset + 3u], featureStyle[styleOffset + 4u], featureStyle[styleOffset + 5u]);
    return out;
}

@vertex
fn main(@builtin(vertex_index) vertex: u32, @builtin(instance_index) edge: u32) -> VSOut {
    return borderVertex(vertex, edge);
}

struct PickingOut {
    @builtin(position) position: vec4f,
    @location(0) skip: f32,
    @location(1) featureOpacity: f32,
    @location(2) color: vec4f,
    @location(3) @interpolate(flat) objectId: u32,
};

@vertex
fn pick(@builtin(vertex_index) vertex: u32, @builtin(instance_index) edge: u32) -> PickingOut {
    let border = borderVertex(vertex, edge);
    return PickingOut(border.position, border.skip, border.featureOpacity, border.color, pickingIds[edge]);
}
