struct PointStyle {
    size: vec4f,
    marker: vec4f,
    strokeColor: vec4f,
    shape: vec4f,
};

fn markerUv(local: vec2f) -> vec2f {
    return vec2f(local.x, -local.y) * 0.5 + vec2f(0.5);
}
