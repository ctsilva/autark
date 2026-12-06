@group(0) @binding(0) var<uniform> color : vec4f;
@group(0) @binding(6) var<uniform> opacity : f32;

@fragment
fn main(@location(0) inSkipped: f32, @location(1) featureOpacity: f32, @location(2) featureColor: vec4f) -> @location(0) vec4f {
    if (inSkipped > 0.0) {
        discard;
    }

    let outColor = select(vec4f(color.rgb / 255.0, color.a), featureColor, featureColor.a >= 0.0);
    let alpha = opacity * featureOpacity * outColor.a;
    return vec4f(outColor.rgb * alpha, alpha);
}

@fragment
fn pick(@location(0) inSkipped: f32, @location(1) featureOpacity: f32, @location(2) featureColor: vec4f,
        @location(3) @interpolate(flat) objectId: u32) -> @location(0) vec4f {
    let alpha = opacity * featureOpacity * select(color.a, featureColor.a, featureColor.a >= 0.0);
    if (inSkipped > 0.0 || alpha <= 0.0 || objectId == 0u) { discard; }
    let encoded = vec3u(objectId, objectId >> 8u, objectId >> 16u) & vec3u(255u);
    return vec4f(vec3f(encoded) / 255.0, 1.0);
}
