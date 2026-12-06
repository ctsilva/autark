struct KernelUniforms {
    viewProjection: mat4x4<f32>,
    viewport: vec2<f32>,
    radius: f32,
    blur: f32,
};

@group(0) @binding(0) var<uniform> kernel: KernelUniforms;
@group(0) @binding(1) var density: texture_2d<f32>;
@group(0) @binding(2) var<storage, read> gradient: array<vec4<f32>>;
@group(0) @binding(3) var<uniform> opacity: f32;

struct KernelVertex {
    @builtin(position) position: vec4<f32>,
    @location(0) offset: vec2<f32>,
    @location(1) weight: f32,
};

const quad = array<vec2<f32>, 6>(
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
    vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
);

@vertex
fn kernelVertex(@builtin(vertex_index) vertex: u32, @location(0) point: vec3<f32>) -> KernelVertex {
    let center = kernel.viewProjection * vec4(point.xy, 0.0, 1.0);
    let offset = quad[vertex] * (kernel.radius + kernel.blur);
    return KernelVertex(
        vec4(center.xy + 2.0 * offset * center.w / kernel.viewport, center.zw),
        offset, point.z,
    );
}

@fragment
fn kernelFragment(in: KernelVertex) -> @location(0) f32 {
    let distance = length(in.offset);
    if (distance > kernel.radius + kernel.blur) { discard; }
    if (kernel.blur == 0.0) { return in.weight; }
    return in.weight * (1.0 - smoothstep(kernel.radius, kernel.radius + kernel.blur, distance));
}

struct ColorVertex {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn colorVertex(@builtin(vertex_index) vertex: u32) -> ColorVertex {
    let point = quad[vertex];
    return ColorVertex(vec4(point, 0.0, 1.0), vec2(0.5 + 0.5 * point.x, 0.5 - 0.5 * point.y));
}

@fragment
fn colorFragment(in: ColorVertex) -> @location(0) vec4<f32> {
    let size = textureDimensions(density);
    let pixel = min(vec2<u32>(in.uv * vec2<f32>(size)), size - vec2<u32>(1));
    let amount = clamp(textureLoad(density, vec2<i32>(pixel), 0).r, 0.0, 1.0);
    let count = arrayLength(&gradient);
    let position = amount * f32(count - 1);
    let index = u32(position);
    let color = mix(gradient[index], gradient[min(index + 1, count - 1)], fract(position));
    let alpha = color.a * amount * opacity;
    return vec4(color.rgb * alpha, alpha);
}
