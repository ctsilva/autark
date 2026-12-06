@group(0) @binding(0) var<uniform> modelView: mat4x4f;
@group(0) @binding(1) var<uniform> projection: mat4x4f;
@group(1) @binding(0) var<uniform> size: vec4f;
@group(1) @binding(1) var<storage, read> adjacency: array<PolylineAdjacency>;

struct VSOut {
    @builtin(position) position: vec4f,
    @location(0) color: vec3f,
    @location(1) skipped: f32,
};

@vertex
fn main(
    @builtin(vertex_index) vertexIndex: u32,
    @location(0) center: vec2f,
    @location(4) defaultWidth: f32,
    @location(5) objectId: vec3f,
    @location(8) skipped: f32,
    @location(9) featureSizeOpacity: vec2f,
    @location(10) featureColor: vec4f,
) -> VSOut {
    let layerWidth = select(defaultWidth, size.x, size.x >= 0.0);
    let width = select(layerWidth, featureSizeOpacity.x, featureSizeOpacity.x >= 0.0);
    let node = adjacency[vertexIndex / 5u];
    var out: VSOut;
    let useMeterDefault = size.w > 1.0 && size.x < 0.0 && featureSizeOpacity.x < 0.0;
    let units = vec4f(size.xyz, select(size.w, 0.0, useMeterDefault));
    out.position = polylinePosition(projection * modelView, center, node, polylineSideRole(vertexIndex), width, units);
    out.color = objectId;
    out.skipped = select(skipped, 1.0, featureSizeOpacity.y <= 0.0 || featureColor.a == 0.0);
    return out;
}
