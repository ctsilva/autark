@group(1) @binding(0) var<uniform> modelView: mat4x4f;
@group(1) @binding(1) var<uniform> projection: mat4x4f;
@group(2) @binding(0) var<uniform> size: vec4f;
@group(2) @binding(1) var<storage, read> adjacency: array<PolylineAdjacency>;

struct VSOut {
    @builtin(position) outPosition: vec4f,
    @location(0) outThematic: f32,
    @location(1) outHighlighted: f32,
    @location(2) outThematicValid: f32,
    @location(3) outSkipped: f32,
    @location(4) outFeatureOpacity: f32,
    @location(5) outFeatureColor: vec4f,
};

@vertex
fn main(
    @builtin(vertex_index) vertexIndex: u32,
    @location(0) center: vec2f,
    @location(4) defaultWidth: f32,
    @location(5) thematic: f32,
    @location(6) highlighted: f32,
    @location(7) thematicValid: f32,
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
    out.outPosition = polylinePosition(projection * modelView, center, node, polylineSideRole(vertexIndex), width, units);
    out.outThematic = thematic;
    out.outHighlighted = highlighted;
    out.outThematicValid = thematicValid;
    out.outSkipped = skipped;
    out.outFeatureOpacity = featureSizeOpacity.y;
    out.outFeatureColor = featureColor;
    return out;
}
