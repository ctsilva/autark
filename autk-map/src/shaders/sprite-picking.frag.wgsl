@group(1) @binding(0) var<uniform> pointStyle: PointStyle;
@group(1) @binding(1) var markerImage: texture_2d<f32>;
@group(1) @binding(2) var markerSampler: sampler;

#include point-symbol.wgsl

@fragment
fn main(@location(0) color: vec3<f32>, @location(1) local: vec2<f32>, @location(2) edges: vec2f,
        @location(3) opacity: vec3f) -> @location(0) vec4<f32> {
    if (all(color == vec3<f32>(0.0)) || opacity.x <= 0.0) { discard; }
    if (pointStyle.marker.x > 0.0) {
        if (textureSampleLevel(markerImage, markerSampler, markerUv(local), 0.0).a == 0.0) { discard; }
    } else {
        let distance = length(local);
        let fill = distance <= edges.x && opacity.y > 0.0;
        let stroke = distance >= edges.y && distance <= 1.0 && opacity.z > 0.0;
        if (!fill && !stroke) { discard; }
    }
    return vec4<f32>(color, 1.0);
}
