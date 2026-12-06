// Heatmap shaders used by HeatmapLayer (layer-heatmap.ts), in two passes.
//
// Kernel pass (kernelVertex, kernelFragment). One instance per point, six
// vertices each. Input at location 0: vec3 of x and y relative to the map
// origin, then the point weight. The vertex shader expands each point into a
// screen-aligned square of half-size radius + blur CSS pixels around its
// projected center. The fragment shader writes the full weight within
// `radius` and fades it to zero over the next `blur` pixels. The target is an
// r16float density texture with additive blending, so overlapping kernels sum.
// Binding: 0 = KernelUniforms.
//
// Color pass (colorVertex, colorFragment). Six vertices and no vertex buffer,
// drawing a full-screen quad. Reads the density texel under each pixel,
// clamps it to [0, 1], interpolates the gradient at that value and outputs a
// premultiplied color with alpha = gradient alpha * density * opacity.
// Bindings: 1 = density texture, 2 = gradient colors from lowest to highest
// density, equally spaced, 3 = layer opacity.
//
// Both pipelines use an 'auto' layout, so each bind group holds only the
// bindings its own pass uses.

struct KernelUniforms {
    viewProjection: mat4x4<f32>,
    // CSS pixel size of the view; kernel sizes are in CSS pixels.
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

// Two triangles covering [-1, 1] in both axes.
const quad = array<vec2<f32>, 6>(
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
    vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
);

@vertex
fn kernelVertex(@builtin(vertex_index) vertex: u32, @location(0) point: vec3<f32>) -> KernelVertex {
    let center = kernel.viewProjection * vec4(point.xy, 0.0, 1.0);
    // Offset from the center in CSS pixels. Multiplying by 2 / viewport gives NDC, and by w undoes the perspective divide.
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
    // smoothstep needs distinct edges, so a zero blur returns the full weight.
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
    // Flip y: clip-space y points up, texture rows go down.
    return ColorVertex(vec4(point, 0.0, 1.0), vec2(0.5 + 0.5 * point.x, 0.5 - 0.5 * point.y));
}

@fragment
fn colorFragment(in: ColorVertex) -> @location(0) vec4<f32> {
    let size = textureDimensions(density);
    // Clamp so a pixel on the far edge reads the last texel.
    let pixel = min(vec2<u32>(in.uv * vec2<f32>(size)), size - vec2<u32>(1));
    // Densities above one saturate at the last gradient color.
    let amount = clamp(textureLoad(density, vec2<i32>(pixel), 0).r, 0.0, 1.0);
    let count = arrayLength(&gradient);
    let position = amount * f32(count - 1);
    let index = u32(position);
    let color = mix(gradient[index], gradient[min(index + 1, count - 1)], fract(position));
    let alpha = color.a * amount * opacity;
    return vec4(color.rgb * alpha, alpha);
}
