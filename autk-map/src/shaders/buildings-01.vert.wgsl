@group(1) @binding(0) var<uniform> modelView: mat4x4f;
@group(1) @binding(1) var<uniform> projection: mat4x4f;

@group(2) @binding(0) var<uniform> terrainHeights: TerrainHeights;
@group(2) @binding(1) var terrainHeightTexture: texture_2d_array<f32>;

#include height-lookup.wgsl;

struct VSOut {
    @builtin(position) outPosition: vec4<f32>,
    @location(0) outNormal: vec3<f32>,
    @location(1) outThematic: f32,
    @location(2) outHighlighted: f32,
    @location(3) outThematicValid: f32,
    @location(4) outSkipped: f32
 };

fn projectVertex(inPosition: vec3f, inNormal: vec3f, inThematic: f32, inHighlighted: f32, inThematicValid: f32, inSkipped: f32) -> VSOut {
    var vsOut: VSOut;

    let terrainZ = terrainHeight(inPosition.xy);
    vsOut.outPosition = projection * modelView * vec4f(inPosition.x, inPosition.y, inPosition.z + terrainZ, 1);
    vsOut.outNormal = inNormal;
    vsOut.outThematic = inThematic;
    vsOut.outHighlighted = inHighlighted;
    vsOut.outThematicValid = inThematicValid;
    vsOut.outSkipped = inSkipped;

    return vsOut;
}

@vertex
fn main(@location(0) inPosition: vec3f, @location(1) inNormal: vec3f, @location(2) inThematic: f32, @location(3) inHighlighted: f32, @location(4) inThematicValid: f32, @location(5) inSkipped: f32) -> VSOut {
    return projectVertex(inPosition, inNormal, inThematic, inHighlighted, inThematicValid, inSkipped);
}

#include building-wall.wgsl;

@vertex
fn wall(@builtin(vertex_index) corner: u32, @location(0) roof: vec3f, @location(1) end: vec2f,
        @location(2) thematic: f32, @location(3) highlighted: f32, @location(4) valid: f32, @location(5) skipped: f32) -> VSOut {
    let face = vec2f(end.y - roof.y, roof.x - end.x) * roof.z;
    // The two corners on the quad diagonal receive two face contributions.
    let weight = select(2.0, 1.0, corner == 1u || corner == 5u);
    let normal = select(vec3f(0, 1, 0), vec3f(normalize(face), 0), weight * length(face) > 1e-6);
    return projectVertex(wallPosition(corner, roof, end), normal, thematic, highlighted, valid, skipped);
}
