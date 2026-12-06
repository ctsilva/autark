struct ColorStop {
    valueAndPadding: vec4f,
    color: vec4f,
}

@group(0) @binding(6) var<uniform> opacity: f32;
@group(2) @binding(0) var bands: texture_2d_array<f32>;
@group(2) @binding(1) var<storage, read> stops: array<ColorStop>;

fn finite(value: f32) -> bool {
    return (bitcast<u32>(value) & 0x7f800000u) != 0x7f800000u;
}

fn invalid() -> f32 {
    var quietNaN = 0x7fc00000u;
    return bitcast<f32>(quietNaN);
}

fn literal(value: f32) -> f32 {
    return value;
}

fn divide(value: f32, divisor: f32) -> f32 {
    if divisor == 0.0 { return invalid(); }
    return value / divisor;
}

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
    let alpha = color.a * opacity;
    return vec4f(color.rgb * alpha, alpha);
}
