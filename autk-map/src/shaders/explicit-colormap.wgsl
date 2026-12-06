// Layer color map lookup shared by the triangle and building fragment shaders
// (triangle-01.frag.wgsl, buildings-01.frag.wgsl), which include this file.
//
// The including shader declares in group 0, with its own bindings:
//   var cMapTex: texture_2d<f32>;      palette texture, one row
//   var cMapSampler: sampler;
//   var<uniform> domainParams: vec4f;  min, max, mode, count
// This file adds the explicit stop buffer at group 0, binding 9, written by
// `Pipeline.updateColorUniforms` (pipeline.ts) as 8 floats per stop.
//
// `sampleLayerColorMap` maps a thematic value to a color. Modes (domainParams.z):
//   0  value is used directly as the palette coordinate
//   1  numeric domain: value is normalized from min..max
//   2  categories: value is a category index out of `count`
//   3  explicit stops, step: color of the last stop at or below the value
//   4  explicit stops, linear: interpolated between the surrounding stops
// Palette colors (modes 0 to 2) are returned opaque; explicit stop colors keep
// their alpha. Values outside the stops take the first or last stop's color.

struct ExplicitColorStop {
    color: vec4f,
    value: f32,
}

@group(0) @binding(9) var<storage, read> explicitStops: array<ExplicitColorStop>;

fn sampleLayerColorMap(value: f32) -> vec4f {
    let mode = domainParams.z;
    if (mode < 2.5) {
        var t = value;
        if (mode > 1.5) {
            t = clamp(value / max(1.0, domainParams.w - 1.0), 0.0, 1.0);
        } else if (mode > 0.5) {
            let range = domainParams.y - domainParams.x;
            t = select(0.0, clamp((value - domainParams.x) / range, 0.0, 1.0), range > 0.0);
        }
        let paletteColor = textureSampleLevel(cMapTex, cMapSampler, vec2f(t, 0.0), 0.0);
        return vec4f(paletteColor.rgb, 1.0);
    }

    // Binary search for the last stop at or below the value; `count` is the number of stops.
    var low = 0u;
    var high = u32(domainParams.w) - 1u;
    if (value <= explicitStops[low].value) {
        return explicitStops[low].color;
    }
    if (value >= explicitStops[high].value) {
        return explicitStops[high].color;
    }
    while (high - low > 1u) {
        let middle = (low + high) / 2u;
        if (explicitStops[middle].value <= value) { low = middle; }
        else { high = middle; }
    }
    let start = explicitStops[low];
    if (mode < 3.5) {
        return start.color;
    }
    let end = explicitStops[high];
    let fraction = (value - start.value) / (end.value - start.value);
    return mix(start.color, end.color, fraction);
}
