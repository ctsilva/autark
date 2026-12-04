// Same vertex order and diagonal as buildWalls: BL, BR, TR, BL, TR, TL.
fn wallPosition(corner: u32, roof: vec3f, end: vec2f) -> vec3f {
    let xy = select(roof.xy, end, corner == 1u || corner == 2u || corner == 4u);
    let z = select(0.0, roof.z, corner == 2u || corner >= 4u);
    return vec3f(xy, z);
}
