@group(0) @binding(0) var<uniform> color : vec4f;
@group(0) @binding(1) var<uniform> interactionColors : array<vec4f, 2>;
@group(0) @binding(2) var<uniform> showThematic : f32;
@group(0) @binding(3) var<uniform> showHighlight : f32;
@group(0) @binding(4) var cMapTex : texture_2d<f32>;
@group(0) @binding(5) var cMapSampler : sampler;
@group(0) @binding(6) var<uniform> opacity : f32;
@group(0) @binding(7) var<uniform> domainParams : vec4f;
@group(0) @binding(8) var<uniform> invalidValueColor : vec4f;
#include explicit-colormap.wgsl;

@fragment 
fn main(@location(0) inThematic: f32, @location(1) inHighlighted: f32, @location(2) inThematicValid: f32,
        @location(3) inSkipped: f32, @location(4) featureOpacity: f32, @location(5) featureColor: vec4f) -> @location(0) vec4f {

    if (inSkipped > 0.0) {
        discard;
    }

    var color = vec4f(color.r / 255, color.g / 255, color.b / 255, color.a);

    let sampledColor = sampleLayerColorMap(inThematic);

    // A highlighted feature is drawn opaque: at the layer's opacity it would fade with the layer, and could vanish.
    var drawOpacity = opacity * featureOpacity;
    if(inHighlighted > 1.5 || (showHighlight > 0 && inHighlighted > 0)) {
        let interaction = interactionColors[select(0, 1, inHighlighted > 1.5)];
        color = vec4f(interaction.rgb / 255.0, interaction.a);
        drawOpacity = 1.0;
    }
    else if (featureColor.a >= 0.0) {
        color = featureColor;
    }
    else if (showThematic > 0 && inThematicValid < 0.5) {
        color = vec4f(invalidValueColor.r / 255, invalidValueColor.g / 255, invalidValueColor.b / 255, invalidValueColor.a);
    }
    else if (showThematic > 0) {
        color = sampledColor;
    }
    let alpha = color.a * drawOpacity;
    return vec4f(color.rgb * alpha, alpha);
}
