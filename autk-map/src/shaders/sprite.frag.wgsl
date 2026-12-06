@group(0) @binding(0) var<uniform> color : vec4f;
@group(0) @binding(1) var<uniform> interactionColors : array<vec4f, 2>;
@group(0) @binding(2) var<uniform> showThematic : f32;
@group(0) @binding(3) var<uniform> showHighlight : f32;
@group(0) @binding(4) var cMapTex : texture_2d<f32>;
@group(0) @binding(5) var cMapSampler : sampler;
@group(0) @binding(6) var<uniform> opacity : f32;
@group(0) @binding(7) var<uniform> domainParams : vec4f;
@group(0) @binding(8) var<uniform> invalidValueColor : vec4f;
@group(2) @binding(0) var<uniform> pointStyle: PointStyle;
@group(2) @binding(1) var markerImage: texture_2d<f32>;
@group(2) @binding(2) var markerSampler: sampler;

#include point-symbol.wgsl
#include explicit-colormap.wgsl;

@fragment
fn main(
    @location(0) inLocal: vec2<f32>,
    @location(1) inThematic: f32,
    @location(2) inHighlighted: f32,
    @location(3) inThematicValid: f32,
    @location(4) inSkipped: f32,
    @location(5) featureOpacity: f32,
    @location(6) featureColor: vec4f,
    @location(7) edges: vec2f,
    @location(8) stroke: vec4f,
) -> @location(0) vec4f {
    let hasMarker = pointStyle.marker.x > 0.0;
    if (inSkipped > 0.0 || (!hasMarker && dot(inLocal, inLocal) > 1.0)) {
        discard;
    }

    var outColor = vec4f(color.rgb / 255.0, color.a);

    let sampledColor = sampleLayerColorMap(inThematic);

    // A highlighted feature is drawn opaque: at the layer's opacity it would fade with the layer, and could vanish.
    var drawOpacity = opacity * featureOpacity;
    if (inHighlighted > 1.5 || (showHighlight > 0.0 && inHighlighted > 0.0)) {
        let interaction = interactionColors[select(0, 1, inHighlighted > 1.5)];
        outColor = vec4f(interaction.rgb / 255.0, interaction.a);
        drawOpacity = 1.0;
    } else if (!hasMarker && featureColor.a >= 0.0) {
        outColor = featureColor;
    } else if (!hasMarker && showThematic > 0.0 && inThematicValid < 0.5) {
        outColor = vec4f(invalidValueColor.r / 255.0, invalidValueColor.g / 255.0, invalidValueColor.b / 255.0, invalidValueColor.a);
    } else if (!hasMarker && showThematic > 0.0) {
        outColor = sampledColor;
    }
    if (hasMarker) {
        let marker = textureSampleLevel(markerImage, markerSampler, markerUv(inLocal), 0.0);
        if (marker.a == 0.0) { discard; }
        let highlighted = inHighlighted > 1.5 || (showHighlight > 0.0 && inHighlighted > 0.0);
        let markerOpacity = select(pointStyle.shape.z * featureOpacity, 1.0, highlighted);
        return select(marker, vec4f(outColor.rgb * marker.a, marker.a), highlighted) * markerOpacity;
    }

    let alpha = outColor.a * drawOpacity;
    let distance = length(inLocal);
    if (distance >= edges.y) {
        let strokeAlpha = stroke.a * pointStyle.shape.z * featureOpacity;
        let fillAlpha = select(0.0, alpha, distance <= edges.x);
        let fill = vec4f(outColor.rgb * fillAlpha, fillAlpha);
        return vec4f(stroke.rgb * strokeAlpha, strokeAlpha) + fill * (1.0 - strokeAlpha);
    }
    if (distance > edges.x) { discard; }
    return vec4f(outColor.rgb * alpha, alpha);
}
