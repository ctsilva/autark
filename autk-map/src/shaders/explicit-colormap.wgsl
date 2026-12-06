struct ExplicitColorStop {
    color: vec4f,
    value: f32,
}

@group(0) @binding(9) var<storage, read> explicitStops: array<ExplicitColorStop>;

fn sampleLayerColorMap(value: f32) -> vec4f {
    let mode = domainParams.z;
    var t = value;
    if (mode > 1.5) {
        t = clamp(value / max(1.0, domainParams.w - 1.0), 0.0, 1.0);
    } else if (mode > 0.5) {
        let range = domainParams.y - domainParams.x;
        t = select(0.0, clamp((value - domainParams.x) / range, 0.0, 1.0), range > 0.0);
    }
    let paletteColor = textureSample(cMapTex, cMapSampler, vec2f(t, 0.0));
    if (mode < 2.5) {
        return vec4f(paletteColor.rgb, 1.0);
    }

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
