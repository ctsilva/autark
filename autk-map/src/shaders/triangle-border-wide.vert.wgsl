// Vertex shader for polygon borders drawn as quads of a given width, used by
// PipelineTriangleBorder (pipeline-triangle-border.ts) for borders with a set
// width or per-feature style, and for border picking. Standalone module with a
// draw entry point (`main`) and a picking entry point (`pick`).
//
// One instance is drawn per border edge, 12 vertices each: vertices 0-5 are the
// edge's quad, and vertices 6-11 are two triangles at the edge's end that fill the
// gap left by a bevel join, one per side. Line joins come from polyline-expansion.wgsl.
//
// Inputs (group 2): `size` is (default width, viewport width, viewport height,
// pixel mode) from `updateSizeUniform`; `positions` are 2D border vertices;
// `edgeIndices` are vertex pairs, one per edge; `skipped` flags hidden vertices;
// `neighbors` holds each vertex's previous and next vertex index (itself at a
// line end); `featureStyle` is the VertexFeatureStyle buffer, either one shared
// default row of 6 floats or one row per vertex. Group 3 holds one picking id
// per edge.
//
// Outputs: clip position, a skip flag, the feature opacity, and the feature
// stroke color (negative alpha means use the layer color).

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
    // A buffer of only 6 floats is the shared default row.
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
