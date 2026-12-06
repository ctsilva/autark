// Raster band fragment shader: colors a tile from its raw band values.
//
// This file is a template. compileRasterColorStyle (raster-color-style.ts)
// replaces the first occurrence of each double-underscore placeholder: the body
// of evaluate(), the linear sampling and linear color flags (true or false),
// the inverse gamma (an f32 literal) and the fallback color (a vec4f).
// Do not write placeholder names in comments above their real use.
//
// Inputs:
//   @location(0) uv           texture coordinate within the tile
//   group 0, binding 6        layer opacity
//   group 2, binding 0        bands: one r32float layer per band the expression reads
//   group 2, binding 1        stops: color stops sorted by value
// Output: premultiplied RGBA color.
//
// NaN marks no data: evaluate() returns NaN when a band sample is not finite,
// undefined operations (division by zero, square root of a negative, some
// powers) return NaN, and a non-finite result is drawn with the fallback color.

// One color stop; only valueAndPadding.x is used, the rest pads to 16 bytes.
struct ColorStop {
    valueAndPadding: vec4f,
    color: vec4f,
}

@group(0) @binding(6) var<uniform> opacity: f32;
@group(2) @binding(0) var bands: texture_2d_array<f32>;
@group(2) @binding(1) var<storage, read> stops: array<ColorStop>;

// Tests the exponent bits instead of comparing values, because WGSL
// implementations may assume floats are never NaN or infinite.
fn finite(value: f32) -> bool {
    return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}

// A quiet NaN built at run time; WGSL constant expressions cannot produce NaN.
fn invalid() -> f32 {
    var quietNaN = 0x7fc00000u;
    return bitcast<f32>(quietNaN);
}

// Wraps constants in a call so expressions that combine them are evaluated at
// run time, not as WGSL constant expressions.
fn literal(value: f32) -> f32 {
    return value;
}

fn divide(value: f32, divisor: f32) -> f32 {
    if divisor == 0.0 { return invalid(); }
    return value / divisor;
}

// WGSL pow is undefined for negative bases; integer exponents are handled by sign.
fn power(base: f32, exponent: f32) -> f32 {
    if exponent == 0.0 { return 1.0; }
    if base == 0.0 && exponent < 0.0 { return invalid(); }
    if base < 0.0 {
        if exponent != trunc(exponent) { return invalid(); }
        let magnitude = pow(-base, exponent);
        return select(magnitude, -magnitude, abs(exponent % 2.0) == 1.0);
    }
    return pow(base, exponent);
}

fn squareRoot(value: f32) -> f32 {
    if value < 0.0 { return invalid(); }
    return sqrt(value);
}

// Reads one band. The texture is unfilterable float, so linear sampling is done
// by hand; it returns NaN when any contributing texel is NaN.
fn bandSample(uv: vec2f, band: i32) -> f32 {
    let size = vec2i(textureDimensions(bands, 0));
    if !__LINEAR_SAMPLING__ {
        let pixel = clamp(vec2i(floor(uv * vec2f(size))), vec2i(0), size - vec2i(1));
        return textureLoad(bands, pixel, band, 0).r;
    }
    let point = uv * vec2f(size) - vec2f(0.5);
    let pixel = vec2i(floor(point));
    let weight = fract(point);
    var total = 0.0;
    for (var dy = 0; dy < 2; dy += 1) {
        for (var dx = 0; dx < 2; dx += 1) {
            let blend = select(1.0 - weight.x, weight.x, dx != 0) * select(1.0 - weight.y, weight.y, dy != 0);
            if blend > 0.0 {
                let coord = clamp(pixel + vec2i(dx, dy), vec2i(0), size - vec2i(1));
                let value = textureLoad(bands, coord, band, 0).r;
                if !finite(value) { return invalid(); }
                total += blend * value;
            }
        }
    }
    return total;
}

fn evaluate(uv: vec2f) -> f32 {
    __BAND_EXPRESSION__
}

// Maps a value to a color. Values are clamped to the stop range, gamma is
// applied to the position within that range, and the stop at or below the
// adjusted value is found by binary search.
fn colorAt(value: f32) -> vec4f {
    if !finite(value) { return __FALLBACK_COLOR__; }
    var low = 0u;
    var high = arrayLength(&stops) - 1u;
    let first = stops[low];
    let last = stops[high];
    if value <= first.valueAndPadding.x { return first.color; }
    if value >= last.valueAndPadding.x { return last.color; }
    let span = last.valueAndPadding.x - first.valueAndPadding.x;
    let adjusted = first.valueAndPadding.x + pow((value - first.valueAndPadding.x) / span, __INVERSE_GAMMA__) * span;
    if adjusted >= last.valueAndPadding.x { return last.color; }
    while high - low > 1u {
        let middle = (high + low) / 2u;
        if stops[middle].valueAndPadding.x <= adjusted { low = middle; }
        else { high = middle; }
    }
    let start = stops[low];
    if !__LINEAR_COLORS__ { return start.color; }
    let end = stops[high];
    let t = (adjusted - start.valueAndPadding.x) / (end.valueAndPadding.x - start.valueAndPadding.x);
    return mix(start.color, end.color, t);
}

@fragment
fn main(@location(0) uv: vec2f) -> @location(0) vec4f {
    let color = colorAt(evaluate(uv));
    // Premultiply alpha.
    let alpha = color.a * opacity;
    return vec4f(color.rgb * alpha, alpha);
}
