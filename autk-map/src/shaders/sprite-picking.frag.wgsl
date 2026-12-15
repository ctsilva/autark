// Whether a point of the unit disc, `local`, lies outside the wedge `orientation` gives: a heading in radians, clockwise
// from north (+y), and half a spread. A half spread of pi or more is the full disc.
fn outsideWedge(local: vec2<f32>, orientation: vec2<f32>) -> bool {
    if (orientation.y >= 3.14159) {
        return false;
    }
    let r2 = dot(local, local);
    if (r2 < 1e-6) {
        return false;
    }
    let direction = vec2<f32>(sin(orientation.x), cos(orientation.x));
    return dot(local, direction) < cos(orientation.y) * sqrt(r2);
}

@fragment
fn main(@location(0) color: vec3<f32>, @location(1) local: vec2<f32>, @location(2) orientation: vec2<f32>) -> @location(0) vec4<f32> {
    if (all(color == vec3<f32>(0.0)) || dot(local, local) > 1.0 || outsideWedge(local, orientation)) {
        discard;
    }
    return vec4<f32>(color, 1.0);
}
