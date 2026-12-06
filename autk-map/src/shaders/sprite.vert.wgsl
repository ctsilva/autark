@group(1) @binding(0) var<uniform> modelView: mat4x4f;
@group(1) @binding(1) var<uniform> projection: mat4x4f;
@group(2) @binding(0) var<uniform> pointStyle: PointStyle;

#include point-symbol.wgsl
#include point-position.wgsl

struct VSOut {
    @builtin(position) outPosition: vec4<f32>,
    @location(0) outLocal: vec2<f32>,
    @location(1) outThematic: f32,
    @location(2) outHighlighted: f32,
    @location(3) outThematicValid: f32,
    @location(4) outSkipped: f32,
    @location(5) outFeatureOpacity: f32,
    @location(6) outFeatureColor: vec4f,
    @location(7) outEdges: vec2f,
    @location(8) outStroke: vec4f,
 };

@vertex
fn main(
    @location(0) inLocal: vec2f,
    @location(1) inCenter: vec2f,
    @location(2) inThematic: f32,
    @location(3) inHighlighted: f32,
    @location(4) inThematicValid: f32,
    @location(5) inSkipped: f32,
    @location(6) inSizeOpacity: vec2f,
    @location(7) inFeatureColor: vec4f,
    @location(8) inStrokeSize: vec2f,
    @location(9) inStrokeColor: vec4f,
) -> VSOut {
    var vsOut: VSOut;
    let point = pointGeometry(projection * modelView, inCenter, inLocal, pointStyle, inSizeOpacity.x, inStrokeSize.x, inStrokeColor);
    vsOut.outPosition = point.position;
    vsOut.outLocal = inLocal;
    vsOut.outThematic = inThematic;
    vsOut.outHighlighted = inHighlighted;
    vsOut.outThematicValid = inThematicValid;
    vsOut.outSkipped = inSkipped;
    vsOut.outFeatureOpacity = inSizeOpacity.y;
    vsOut.outFeatureColor = inFeatureColor;
    vsOut.outEdges = point.edges;
    vsOut.outStroke = point.stroke;

    return vsOut;
}
