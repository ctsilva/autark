@group(0) @binding(0) var<uniform> modelView: mat4x4f;
@group(0) @binding(1) var<uniform> projection: mat4x4f;
@group(1) @binding(0) var<uniform> pointStyle: PointStyle;

#include point-symbol.wgsl
#include point-position.wgsl

struct VSOut {
    @builtin(position) position: vec4<f32>,
    @location(0) color: vec3<f32>,
    @location(1) local: vec2<f32>,
    @location(2) edges: vec2f,
    @location(3) opacity: vec3f,
 };

@vertex
fn main(
    @location(0) inLocal: vec2f,
    @location(1) inCenter: vec2f,
    @location(2) objectId: vec3<f32>,
    @location(3) inSizeOpacity: vec2f,
    @location(4) inFillColor: vec4f,
    @location(5) inStrokeSize: vec2f,
    @location(6) inStrokeColor: vec4f,
) -> VSOut {
    var vsOut: VSOut;
    let point = pointGeometry(projection * modelView, inCenter, inLocal, pointStyle, inSizeOpacity.x, inStrokeSize.x, inStrokeColor);
    vsOut.position = point.position;
    vsOut.color = objectId;
    vsOut.local = inLocal;
    vsOut.edges = point.edges;
    vsOut.opacity = vec3f(inSizeOpacity.y * pointStyle.shape.z,
        pointStyle.shape.y * select(1.0, inFillColor.a, inFillColor.a >= 0.0), point.stroke.a);
    return vsOut;
}
