/* ============================================================================
   FROSTWEAVER LIVE WEBGPU 3D REFRACTIVE ICE & FLUID ENGINE (FW_FROST)
   Merged from poe2_frostweaver_webgpu_lab (v=24) for live Ravenswood Keep gameplay:
     - Multi-caster, multi-spell battlefield support (up to 6 projectiles,
       2 simultaneous Shatterbloom beams, 6 encased/frozen foes, 4 shatter bursts)
     - 1. Frost Breath (Basic Attack, cc_rime): trailing icy-white -> cobalt
          fluid breath, subtle 6-point dendritic snowflakes & behind-target mist
     - 2. Frost Orb (Spell 1, cc_glacialglyph): raymarched physical Snell-refracted
          crystalline Frost Orb + cobalt frosted trail + AoE chill wash
     - 3. Ice Coffin (Spell 2, cc_rimelance): compact growing ice projectile ->
          solid 3D sculpted refractive Ice Coffin + foot crystals -> contained shatter
     - 4. Shatterbloom (Spell 3, cc_hoarbloom): full-res channeled cryogenic frost
          beam from staff crystal -> chest splash + piercing exit jet (chills & slows,
          no solid freeze, no shatter)
     - Transparent premultiplied WebGPU overlay stacked above #cv (z-index: 2),
       zero GPU cost when idle, graceful automatic fallback to frostfx.js when
       WebGPU is unavailable or disabled.
   ============================================================================ */
const FW_FROST = (() => {
'use strict';
if (typeof window === 'undefined' || typeof navigator === 'undefined') {
  return {
    enabled: () => false, active: () => false, setEnabled() {},
    registerTower() {}, onBreathImpact() {}, onOrbImpact() {},
    onCoffinCast() {}, onCoffinShatter() {}, isReady: () => false,
  };
}

const P_STRUCT = /* wgsl */`
struct P {
  dimX: f32, dimY: f32, dimZ: f32, dt: f32,
  time: f32, turbulence: f32, turbScale: f32, vorticity: f32,
  velDamp: f32, windX: f32, windZ: f32, frame: f32,
  cellSize: f32, emberCount: f32, smokeDens: f32, keyX: f32,
  keyY: f32, keyZ: f32, mistAmount: f32, mistLife: f32,
  wakeWidth: f32, swirl: f32, settling: f32, impactMist: f32,
  impactDust: f32, shatterSpeed: f32, shardSize: f32, pad0: f32,
};
`;

const FW_SCENE_STRUCT = /* wgsl */`
struct FwScene {
  counts: vec4<f32>,              // nProj (0..6), nBeams (0..2), nUnits (0..6), nBursts (0..4)
  cfg: vec4<f32>,                 // unitCollide, iceTint, mistAlphaMul, crystalRate
  projPos: array<vec4<f32>, 6>,   // xyz sim pos, w = sim radius
  projVel: array<vec4<f32>, 6>,   // xyz sim vel, w = inject (0..1.5)
  projInf: array<vec4<f32>, 6>,   // x = kind (0=Breath, 1=Coffin, 4=Orb), y = seed, z = age, w = prog
  projOrg: array<vec4<f32>, 6>,   // xyz staff origin, w = pad
  beamA:   array<vec4<f32>, 2>,   // xyz staff crystal, w = inject (0..1.3)
  beamB:   array<vec4<f32>, 2>,   // xyz target chest, w = seed
  unitPos: array<vec4<f32>, 6>,   // xyz base sim pos, w = sim radius
  unitSt:  array<vec4<f32>, 6>,   // x = freezeAmt, y = simH, z = coffinAmt, w = coffinCrack
  bstPos:  array<vec4<f32>, 4>,   // xyz sim pos, w = age (>=0 active)
  bstDir:  array<vec4<f32>, 4>,   // xyz dir, w = reach (sim units)
  bstInf:  array<vec4<f32>, 4>,   // x = kind (0=Breath, 1=CoffinShatter, 4=Orb), y = power, z = seed, w = burstId
};
`;

const FROST_MAT_STRUCT = /* wgsl */`
struct FrostMat {
  a: vec4<f32>, // iceOpacity, refraction, cloudiness, cracks
  b: vec4<f32>, // iceRoughness, surfaceRime, iceGlow, sparkle
  c: vec4<f32>, // surfaceDetail, bubbles, showCore, showMist
  d: vec4<f32>, // showCrystals, pad, pad, pad
};
`;

const COMMON_MATH = /* wgsl */`
fn ihash(v: u32) -> u32 {
  var h = v;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return h ^ (h >> 16u);
}
fn hash3(q: vec3<f32>) -> vec3<f32> {
  let c = bitcast<vec3<u32>>(vec3<i32>(q));
  let h = ihash(c.x ^ ihash(c.y + 0x9e3779b9u) ^ ihash(c.z + 0x85ebca6bu));
  return vec3<f32>(f32(h & 0xffffffu), f32(ihash(h + 17u) & 0xffffffu), f32(ihash(h + 131u) & 0xffffffu)) / 16777216.0;
}
fn hash1(q: vec3<f32>) -> f32 { return hash3(q).x; }
fn hash12(q: vec2<f32>) -> f32 {
  var q3 = fract(vec3<f32>(q.xyx) * 0.1031);
  q3 += dot(q3, q3.yzx + 33.33);
  return fract((q3.x + q3.y) * q3.z);
}
fn vnoise3(x: vec3<f32>) -> vec3<f32> {
  let i = floor(x); let f = fract(x);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  return mix(mix(mix(hash3(i), hash3(i + vec3<f32>(1.0, 0.0, 0.0)), u.x),
                 mix(hash3(i + vec3<f32>(0.0, 1.0, 0.0)), hash3(i + vec3<f32>(1.0, 1.0, 0.0)), u.x), u.y),
             mix(mix(hash3(i + vec3<f32>(0.0, 0.0, 1.0)), hash3(i + vec3<f32>(1.0, 0.0, 1.0)), u.x),
                 mix(hash3(i + vec3<f32>(0.0, 1.0, 1.0)), hash3(i + vec3<f32>(1.0, 1.0, 1.0)), u.x), u.y), u.z) - vec3<f32>(0.5);
}
fn detailRotation(q: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(q, vec3<f32>(0.36, 0.48, -0.8)), dot(q, vec3<f32>(-0.8, 0.60, 0.0)), dot(q, vec3<f32>(0.48, 0.64, 0.60)));
}
fn potential(x: vec3<f32>) -> vec3<f32> {
  return vnoise3(x) + 0.5 * vnoise3(x * 2.03 + vec3<f32>(17.1, 9.3, 4.7));
}
fn curlNoise(x: vec3<f32>) -> vec3<f32> {
  let e = 0.08;
  let dx = vec3<f32>(e, 0.0, 0.0); let dy = vec3<f32>(0.0, e, 0.0); let dz = vec3<f32>(0.0, 0.0, e);
  let px1 = potential(x + dx); let px0 = potential(x - dx);
  let py1 = potential(x + dy); let py0 = potential(x - dy);
  let pz1 = potential(x + dz); let pz0 = potential(x - dz);
  return vec3<f32>((py1.z - py0.z) - (pz1.y - pz0.y), (pz1.x - pz0.x) - (px1.z - px0.z), (px1.y - px0.y) - (py1.x - py0.x)) / (2.0 * e);
}
fn unitCapsuleDist(pos: vec3<f32>, pr: vec4<f32>, st: vec4<f32>) -> f32 {
  if (pr.w <= 0.001) { return 10.0; }
  let qy = clamp(pos.y - pr.y, 0.0, st.y);
  return length(pos - vec3<f32>(pr.x, pr.y + qy, pr.z)) - pr.w;
}
fn solidAt(pos: vec3<f32>) -> bool {
  return false;
}
`;

const ORB_GEO = /* wgsl */`
const ICE_LO: vec3<f32> = vec3<f32>(-2.0, -1.2, -1.2);
const ICE_SPAN: vec3<f32> = vec3<f32>(3.8, 2.4, 2.4);
fn iceUVW(q: vec3<f32>) -> vec3<f32> { return (q - ICE_LO) / ICE_SPAN; }
fn iceSmin(a: f32, b: f32, k: f32) -> f32 { let h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
fn iceEllipsoid(q: vec3<f32>, rad: vec3<f32>) -> f32 { let k0 = length(q / rad); let k1 = length(q / (rad * rad)); return k0 * (k0 - 1.0) / max(k1, 0.0001); }
fn orbBasis(dirIn: vec3<f32>, seed: f32) -> mat3x3<f32> {
  let axis = normalize(dirIn + vec3<f32>(0.000001, 0.0, 0.0));
  let refUp = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0), abs(axis.y) > 0.92);
  let base = normalize(cross(axis, refUp));
  let other = cross(axis, base);
  let spin = p.time * 0.25 + seed * 0.47;
  let y = base * cos(spin) + other * sin(spin);
  return mat3x3<f32>(axis, y, cross(axis, y));
}
fn iceProfile(x: f32) -> f32 {
  let u = clamp((x + 1.45) / 2.65, 0.0, 1.0);
  let dome = sqrt(max(1.0 - pow((x + 0.10) / 1.28, 2.0), 0.0));
  return 0.96 * dome * smoothstep(-1.50, -0.95, x) * (1.0 - 0.14 * u);
}
fn iceFullDistance(q: vec3<f32>) -> f32 {
  let rLen = length(q * vec3<f32>(0.90, 1.0, 1.0));
  let a = atan2(q.y, q.z);
  let b = atan2(q.x, length(q.yz));
  let ns = vnoise3(detailRotation(q) * 4.6 + vec3<f32>(3.0, 6.3, 8.1));
  let fine = vnoise3(detailRotation(q) * 14.5 + vec3<f32>(7.1, 2.4, 9.3));
  let facet = (0.075 * sin(a * 6.0 + q.x * 2.2) + 0.045 * cos(b * 5.0 - a * 3.0)) * 1.05;
  let coreRad = 0.92 + facet + ns.x * 0.105 + fine.x * 0.032;
  var d = (rLen - coreRad) * 0.80;
  for (var j = 0u; j < 8u; j++) {
    let a0 = f32(j) * 2.39996 + 0.3;
    let ringX = -0.35 - f32(j % 3u) * 0.28;
    let radOff = 0.62 + f32(j % 2u) * 0.18;
    let c = vec3<f32>(ringX, cos(a0) * radOff, sin(a0) * radOff);
    let sz = vec3<f32>(0.42 + f32(j % 2u) * 0.16, 0.22, 0.22);
    let v = q - c;
    var spur = iceEllipsoid(v, sz);
    let cutN = normalize(vec3<f32>(-0.45, cos(a0 + 0.3), sin(a0 + 0.3)));
    spur = max(spur, dot(v, cutN) - 0.18);
    d = iceSmin(d, spur, 0.09);
  }
  for (var j = 0u; j < 5u; j++) {
    let a0 = f32(j) * 1.256637 + 0.4;
    let c = vec3<f32>(-1.05 - f32(j % 2u) * 0.22, cos(a0) * 0.40, sin(a0) * 0.40);
    let sliver = iceEllipsoid(q - c, vec3<f32>(0.38, 0.11, 0.13));
    d = iceSmin(d, sliver, 0.05);
  }
  return d;
}
fn iceEnvironment(dir: vec3<f32>, rough: f32) -> vec3<f32> {
  let sky = smoothstep(-0.22, 0.78, dir.y);
  var col = mix(vec3<f32>(0.06, 0.10, 0.12), vec3<f32>(0.55, 0.76, 0.94), sky);
  let soft = 0.028 + rough * 0.20;
  let axis = normalize(vec3<f32>(-0.54, 0.73, -0.42));
  let bx = normalize(cross(axis, vec3<f32>(0.0, 1.0, 0.0))); let by = cross(bx, axis);
  let den = max(dot(dir, axis), 0.05); let uv = vec2<f32>(dot(dir, bx), dot(dir, by)) / den;
  let window = (1.0 - smoothstep(0.32 - soft, 0.32 + soft, abs(uv.x))) * (1.0 - smoothstep(0.68 - soft, 0.68 + soft, abs(uv.y))) * smoothstep(0.0, 0.2, dot(dir, axis));
  let rim = pow(max(dot(dir, normalize(vec3<f32>(0.45, 0.45, 0.72))), 0.0), mix(52.0, 10.0, rough));
  col += vec3<f32>(3.4, 3.7, 4.0) * window + vec3<f32>(1.5, 2.2, 2.8) * rim;
  return col;
}
`;

const SIM_COMMON = P_STRUCT + FW_SCENE_STRUCT + FROST_MAT_STRUCT + /* wgsl */`
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var linSamp: sampler;
@group(0) @binding(2) var<uniform> sc: FwScene;
@group(0) @binding(3) var<uniform> fm: FrostMat;

fn dims() -> vec3<i32> { return vec3<i32>(i32(p.dimX), i32(p.dimY), i32(p.dimZ)); }
fn domain() -> vec3<f32> { return vec3<f32>(p.dimX, p.dimY, p.dimZ) * p.cellSize; }
fn cellPos(id: vec3<i32>) -> vec3<f32> { return (vec3<f32>(id) + 0.5) * p.cellSize; }
fn toUVW(pos: vec3<f32>) -> vec3<f32> { return pos / domain(); }
fn inBounds(id: vec3<i32>) -> bool { let d = dims(); return all(id >= vec3<i32>(0)) && all(id < d); }
fn clampId(id: vec3<i32>) -> vec3<i32> { return clamp(id, vec3<i32>(0), dims() - vec3<i32>(1)); }
fn velDims() -> vec3<i32> { return dims() + vec3<i32>(1); }
fn velAtPos(t: texture_3d<f32>, pos: vec3<f32>) -> vec3<f32> {
  let c = pos / p.cellSize;
  let inv = 1.0 / vec3<f32>(velDims());
  return vec3<f32>(
    textureSampleLevel(t, linSamp, (c + vec3<f32>(0.5, 0.0, 0.0)) * inv, 0.0).x,
    textureSampleLevel(t, linSamp, (c + vec3<f32>(0.0, 0.5, 0.0)) * inv, 0.0).y,
    textureSampleLevel(t, linSamp, (c + vec3<f32>(0.0, 0.0, 0.5)) * inv, 0.0).z);
}
fn cellVelocity(t: texture_3d<f32>, id: vec3<i32>) -> vec3<f32> {
  let c = clampId(id);
  let lo = textureLoad(t, c, 0).xyz;
  return 0.5 * (lo + vec3<f32>(textureLoad(t, c + vec3<i32>(1, 0, 0), 0).x,
    textureLoad(t, c + vec3<i32>(0, 1, 0), 0).y, textureLoad(t, c + vec3<i32>(0, 0, 1), 0).z));
}
fn trace(t: texture_3d<f32>, pos: vec3<f32>, dt: f32) -> vec3<f32> {
  return pos - dt * velAtPos(t, pos - 0.5 * dt * velAtPos(t, pos));
}
fn facePos(id: vec3<i32>, axis: i32) -> vec3<f32> {
  var pos = cellPos(id); pos[axis] -= 0.5 * p.cellSize; return pos;
}
fn validFace(id: vec3<i32>, axis: i32) -> bool {
  var d = dims(); d[axis] += 1; return all(id >= vec3<i32>(0)) && all(id < d);
}
` + COMMON_MATH + /* wgsl */`
fn closedFace(id: vec3<i32>, axis: i32) -> bool {
  return (axis == 1 && id.y == 0);
}
`;

const SH_ADVECT_FWD = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var sclIn: texture_3d<f32>;
@group(1) @binding(2) var velOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(3) var sclOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid);
  if (any(id >= velDims())) { return; }
  var vf = vec3<f32>(0.0);
  if (validFace(id, 0) && !closedFace(id, 0)) { vf.x = velAtPos(velIn, trace(velIn, facePos(id, 0), p.dt)).x; }
  if (validFace(id, 1) && !closedFace(id, 1)) { vf.y = velAtPos(velIn, trace(velIn, facePos(id, 1), p.dt)).y; }
  if (validFace(id, 2) && !closedFace(id, 2)) { vf.z = velAtPos(velIn, trace(velIn, facePos(id, 2), p.dt)).z; }
  textureStore(velOut, id, vec4<f32>(vf, 0.0));
  if (!inBounds(id)) { return; }
  textureStore(sclOut, id, textureSampleLevel(sclIn, linSamp, toUVW(trace(velIn, cellPos(id), p.dt)), 0.0));
}`;

const SH_ADVECT_BWD = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var sclIn: texture_3d<f32>;
@group(1) @binding(2) var velFwd: texture_3d<f32>;
@group(1) @binding(3) var sclFwd: texture_3d<f32>;
@group(1) @binding(4) var velOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(5) var sclOut: texture_storage_3d<rgba16float, write>;
fn advectFace(id: vec3<i32>, axis: i32) -> f32 {
  if (!validFace(id, axis) || closedFace(id, axis)) { return 0.0; }
  let pos = facePos(id, axis);
  let back = trace(velIn, pos, p.dt);
  let c0 = vec3<i32>(floor(back / p.cellSize - vec3<f32>(0.5)));
  var hi = -1e9; var lo = 1e9;
  for (var dz = 0; dz <= 1; dz++) { for (var dy = 0; dy <= 1; dy++) { for (var dx = 0; dx <= 1; dx++) {
    let q = clamp(c0 + vec3<i32>(dx, dy, dz), vec3<i32>(0), velDims() - vec3<i32>(1));
    let v = textureLoad(velIn, q, 0)[axis];
    lo = min(lo, v); hi = max(hi, v);
  }}}
  let f = textureLoad(velFwd, id, 0)[axis];
  let rev = velAtPos(velFwd, pos + p.dt * velAtPos(velIn, pos))[axis];
  let orig = textureLoad(velIn, id, 0)[axis];
  return clamp(f + 0.5 * (orig - rev), lo, hi);
}
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid);
  if (any(id >= velDims())) { return; }
  textureStore(velOut, id, vec4<f32>(advectFace(id, 0), advectFace(id, 1), advectFace(id, 2), 0.0));
  if (!inBounds(id)) { return; }
  let pos = cellPos(id);
  let back = trace(velIn, pos, p.dt);
  let c0 = vec3<i32>(floor(back / p.cellSize - vec3<f32>(0.5)));
  var lo = vec4<f32>(1e9); var hi = vec4<f32>(-1e9);
  for (var dz = 0; dz <= 1; dz++) { for (var dy = 0; dy <= 1; dy++) { for (var dx = 0; dx <= 1; dx++) {
    let q = clampId(c0 + vec3<i32>(dx, dy, dz));
    let s = textureLoad(sclIn, q, 0);
    lo = min(lo, s); hi = max(hi, s);
  }}}
  let sf = textureLoad(sclFwd, id, 0);
  let sRev = textureSampleLevel(sclFwd, linSamp, toUVW(pos + p.dt * velAtPos(velIn, pos)), 0.0);
  let sOrig = textureLoad(sclIn, id, 0);
  textureStore(sclOut, id, max(vec4<f32>(0.0), clamp(sf + 0.5 * (sOrig - sRev), lo, hi)));
}`;

const SH_CURL = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var curlOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let inv2h = 0.5 / p.cellSize;
  let vx1 = cellVelocity(velIn, id + vec3<i32>(1, 0, 0)); let vx0 = cellVelocity(velIn, id - vec3<i32>(1, 0, 0));
  let vy1 = cellVelocity(velIn, id + vec3<i32>(0, 1, 0)); let vy0 = cellVelocity(velIn, id - vec3<i32>(0, 1, 0));
  let vz1 = cellVelocity(velIn, id + vec3<i32>(0, 0, 1)); let vz0 = cellVelocity(velIn, id - vec3<i32>(0, 0, 1));
  let w = vec3<f32>((vy1.z - vy0.z) - (vz1.y - vz0.y), (vz1.x - vz0.x) - (vx1.z - vx0.z), (vx1.y - vx0.y) - (vy1.x - vy0.x)) * inv2h;
  textureStore(curlOut, id, vec4<f32>(w, length(w)));
}`;

const SH_FROST_FORCES = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var sclIn: texture_3d<f32>;
@group(1) @binding(2) var curlIn: texture_3d<f32>;
@group(1) @binding(3) var velOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(4) var sclOut: texture_storage_3d<rgba16float, write>;

@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let pos = cellPos(id);
  let initial = cellVelocity(velIn, id);
  var v = initial;
  let input = textureLoad(sclIn, id, 0);
  var chill = input.x * exp(-p.dt * 7.8);
  var trailFlag = input.y * exp(-p.dt * 0.65);
  var mist = input.z * exp(-p.dt / max(p.mistLife, 0.10));
  var dust = input.w * exp(-p.dt / 0.14);

  let nProj = min(6u, u32(sc.counts.x));
  let nBeams = min(2u, u32(sc.counts.y));
  let nUnits = min(6u, u32(sc.counts.z));
  let nBursts = min(4u, u32(sc.counts.w));

  if (fm.c.w > 0.5) {
    // 1. Active Projectiles: Frost Breath (kind 0), Frost Orb (kind 4), Ice Coffin flying surge (kind 1)
    for (var k = 0u; k < nProj; k++) {
      let pr = sc.projPos[k];
      let pv = sc.projVel[k];
      let inf = sc.projInf[k];
      let prevP = sc.projOrg[k].xyz;
      let inj = pv.w;
      if (inj <= 0.02) { continue; }
      let kind = inf.x;
      let radius = max(pr.w, 0.018);
      // Swept segment from prevP -> pr.xyz so fast or large-map bolts NEVER skip voxels!
      let seg = pr.xyz - prevP;
      let seg2 = dot(seg, seg);
      let uSeg = select(1.0, clamp(dot(pos - prevP, seg) / max(seg2, 1e-6), 0.0, 1.0), seg2 > 1e-6);
      let nearP = mix(prevP, pr.xyz, uSeg);
      let dNear = pos - nearP;
      let d = pos - pr.xyz;
      if (dot(dNear, dNear) > radius * radius * 24.0 && dot(d, d) > radius * radius * 24.0) { continue; }
      let speed = length(pv.xyz);
      let axis = select(vec3<f32>(1.0, 0.0, 0.0), pv.xyz / speed, speed > 0.01);
      if (kind > 0.5 && kind < 1.5) {
        // Ice Coffin compact growing projectile (swept continuous wake!)
        let ax = dot(dNear, axis);
        let radV = dNear - axis * ax;
        let rPerp = length(radV);
        let rHead = max(radius, 0.014);
        let headMask = exp(-pow(ax / (rHead * 1.40), 2.0) - pow(rPerp / (rHead * 0.96), 2.0));
        let tailMask = smoothstep(rHead * 0.5, -rHead * 0.2, dot(d, axis)) * exp(-pow(max(-dot(d, axis), 0.0) / max(rHead * 2.8, 0.035), 2.0)) * exp(-pow(length(d - axis * dot(d, axis)) / (rHead * 0.78), 2.0));
        let projMask = max(headMask * 1.35, tailMask * 0.85);
        if (projMask > 0.004) {
          let q = detailRotation(dNear / max(rHead, 0.014)) * 4.5 + vec3<f32>(p.time * 1.8, -p.time * 0.5, 2.3);
          let ns = vnoise3(q);
          let lacy = 0.55 + 0.45 * smoothstep(-0.15, 0.28, ns.x + ns.y * 0.4);
          mist += p.dt * projMask * lacy * inj * p.mistAmount * 20.0;
          dust += p.dt * headMask * inj * p.mistAmount * 11.5;
          chill = max(chill, clamp(headMask * 1.45 + tailMask * 0.55, 0.0, 1.45));
          trailFlag = max(trailFlag, smoothstep(0.004, 0.04, projMask));
          v += (axis * 0.48 + (radV / max(rPerp, 0.002)) * 0.16) * projMask * p.dt * 6.0;
        }
      } else {
        // Frost Breath (0) & Frost Orb (4): tight, crisp Warcraft 3 Frost Tower style white-cyan frost ribbon!
        let isBreath = (kind < 0.5);
        let axial = dot(d, axis);
        let radial = d - axis * axial;
        let rr = length(radial);
        let side = radial / max(rr, 0.001);
        let rNear = length(dNear);
        let q = detailRotation(dNear / radius) * 5.2 + vec3<f32>(p.time * 1.8, -p.time * 0.65, 1.7 + inf.y);
        let noise = vnoise3(q + vnoise3(q * 0.55) * 0.80);
        let lacy = smoothstep(-0.08, 0.28, noise.x + noise.y * 0.52);
        let localX = axial / radius;
        let inFlight = smoothstep(0.03, 0.18, speed);
        let sweptHead = exp(-pow(rNear / (radius * select(0.76, 0.78, isBreath)), 2.0));
        let breathHead = max(sweptHead, exp(-pow(localX / select(0.74, 0.96, isBreath), 2.0) - pow(rr / (radius * select(0.74, 0.72, isBreath)), 2.0)));
        let wakeBack = smoothstep(0.45, -0.15, localX) * exp(-pow(max(-localX - 0.15, 0.0) / select(1.25, 2.85, isBreath), 2.0)) * inFlight;
        let wakeR = radius * (select(0.58, 0.62, isBreath) + clamp(-localX, 0.0, 3.0) * select(0.12, 0.10, isBreath)) * p.wakeWidth;
        let wakeShell = exp(-pow(rr / max(wakeR, 0.010), 2.0)) * wakeBack;
        let emitMask = max(breathHead * (0.78 + 0.22 * lacy) * select(0.86, 1.24, isBreath), wakeShell * (0.44 + 0.56 * lacy) * select(0.88, 1.32, isBreath));
        mist += p.dt * emitMask * inj * p.mistAmount * select(12.0, 21.0, isBreath);
        dust += p.dt * (breathHead * 0.72 + wakeShell * lacy * 0.60) * inj * p.mistAmount * select(8.5, 13.0, isBreath);
        let chillMask = breathHead * 2.05 + wakeShell * smoothstep(-1.4, 0.35, localX) * 0.40;
        chill = max(chill, min(1.50, chill + p.dt * chillMask * inj * 26.0));
        trailFlag = max(trailFlag, smoothstep(0.005, 0.04, emitMask));
        let tangent = cross(axis, side);
        v += (axis * (0.14 + speed * 0.12) + side * (0.018 + noise.z * 0.045) + tangent * (p.swirl * 0.20)) * emitMask * p.dt * 3.6;
      }
    }

    // 2. Shatterbloom Channeled Cryogenic Frost Beams (up to 2 simultaneous!)
    for (var b = 0u; b < nBeams; b++) {
      let inj = sc.beamA[b].w;
      if (inj <= 0.04) { continue; }
      let aPt = sc.beamA[b].xyz;
      let bPt = sc.beamB[b].xyz;
      let ab = bPt - aPt;
      let abLen = max(length(ab), 0.01);
      let segDir = ab / abLen;
      let relA = pos - aPt;
      let tAlong = dot(relA, segDir);
      let uBeam = clamp(tAlong / abLen, 0.0, 1.0);
      let onSeg = aPt + segDir * clamp(tAlong, 0.0, abLen);
      let radV = pos - onSeg;
      let rPerp = length(radV);
      let radN = radV / max(rPerp, 0.001);
      if (tAlong > -0.02 && tAlong < abLen + 0.03 && rPerp < 0.060) {
        let ns = vnoise3(detailRotation(pos * 34.0 - segDir * p.time * 22.0) + vec3<f32>(0.0, 1.7, 3.3));
        let lacy = 0.42 + 0.58 * smoothstep(-0.18, 0.28, ns.x + ns.y * 0.45);
        let sheath = exp(-pow(rPerp / (0.012 + 0.010 * uBeam), 2.0)) * lacy;
        mist += p.dt * sheath * inj * p.mistAmount * 6.5;
        dust += p.dt * exp(-pow(rPerp / 0.010, 2.0)) * inj * p.mistAmount * 8.0;
        chill = max(chill, clamp(exp(-pow(rPerp / 0.012, 2.0)) * 1.40, 0.0, 1.40));
        trailFlag = max(trailFlag, smoothstep(0.004, 0.04, sheath));
        let swirl = cross(segDir, radN);
        v += (segDir * 0.65 + swirl * 0.20 + radN * 0.08) * sheath * p.dt * 4.5;
      }
      let relB = pos - bPt;
      if (dot(relB, relB) < 0.18 * 0.18) {
        let bAx = dot(relB, segDir);
        let bPerpV = relB - segDir * bAx;
        let bPerp = length(bPerpV);
        let bRadN = bPerpV / max(bPerp, 0.001);
        let ns2 = vnoise3(detailRotation(pos * 38.0 - segDir * p.time * 18.0) + vec3<f32>(4.1, -p.time * 1.2, 2.5));
        let wisp = 0.36 + 0.64 * smoothstep(-0.16, 0.26, ns2.x + ns2.y * 0.52);
        let splashCone = smoothstep(-0.072, -0.008, bAx) * (1.0 - smoothstep(0.012, 0.045, bAx)) * exp(-pow(bPerp / (0.022 + max(-bAx, 0.0) * 0.78), 2.0));
        let exitJet = smoothstep(-0.008, 0.020, bAx) * (1.0 - smoothstep(0.075, 0.145, bAx)) * exp(-pow(bPerp / (0.014 + max(bAx, 0.0) * 0.36), 2.0));
        let sprayM = (splashCone * 1.05 + exitJet * 1.25) * wisp * inj;
        mist += p.dt * sprayM * p.mistAmount * 7.8;
        dust += p.dt * sprayM * p.mistAmount * 9.5;
        chill = max(chill, clamp((splashCone * 0.90 + exitJet * 1.30) * wisp, 0.0, 1.35));
        trailFlag = max(trailFlag, smoothstep(0.004, 0.04, sprayM));
        let splashDir = normalize(-segDir * 0.35 + bRadN * 1.15 + vec3<f32>(0.0, 0.14, 0.0));
        let exitDir = normalize(segDir * 1.10 + bRadN * 0.40);
        v += (splashDir * splashCone * 0.65 + exitDir * exitJet * 0.85) * wisp * p.dt * 4.8;
      }
    }

    // 3. Impact Bursts (up to 4 simultaneous): 0=Frost Breath behind-target mist, 4=Frost Orb AoE chill, 1=Ice Coffin tight shatter puff
    for (var bi = 0u; bi < nBursts; bi++) {
      let age = sc.bstPos[bi].w;
      if (age < 0.0) { continue; }
      let kind = sc.bstInf[bi].x;
      let powVal = sc.bstInf[bi].y;
      let point = sc.bstPos[bi].xyz;
      let dd = pos - point;
      let reach = max(sc.bstDir[bi].w, 0.08);
      if (kind < 0.5 && age < 0.26) {
        // Frost Breath impact: compact crisp icy pop + brief light rising puff that vanishes fast!
        let rXZ = length(dd.xz);
        if (rXZ > 0.056 || dd.y < -0.035 || dd.y > 0.13) { continue; }
        let contactEnv = exp(-age / 0.062) * max(powVal, 0.40);
        let impactContact = exp(-dot(dd, dd) / pow(0.016 + age * 0.022, 2.0)) * contactEnv;
        let riseEnv = smoothstep(0.0, 0.025, age) * exp(-age / 0.125) * max(powVal, 0.40);
        let riseY = 0.010 + age * 0.28;
        let riseBand = exp(-pow((dd.y - riseY) / (0.022 + age * 0.024), 2.0)) * smoothstep(-0.018, 0.008, dd.y);
        let riseRad = exp(-pow(rXZ / (0.019 + max(dd.y, 0.0) * 0.18 + age * 0.014), 2.0));
        let tex = vnoise3(detailRotation(pos * 36.0 - vec3<f32>(0.0, age * 16.0, 0.0)) + vec3<f32>(0.0, -p.time * 1.5, 3.7));
        let lacy = 0.45 + 0.55 * smoothstep(-0.14, 0.26, tex.x + tex.y * 0.50);
        let risePlume = riseBand * riseRad * lacy * riseEnv;
        let mistMask = impactContact * 0.78 + risePlume * 0.82;
        mist += p.dt * mistMask * p.impactMist * 15.0;
        dust += p.dt * (impactContact * 0.90 + risePlume * 0.35) * p.impactDust * 7.5;
        chill = max(chill, clamp(impactContact * 1.15 + risePlume * 0.28, 0.0, 1.15));
        trailFlag = max(trailFlag, smoothstep(0.005, 0.04, mistMask));
        let outXZ = select(vec2<f32>(0.0), dd.xz / max(rXZ, 0.002), rXZ > 0.002);
        let swirlXZ = vec2<f32>(-outXZ.y, outXZ.x);
        v += vec3<f32>(outXZ.x * 0.04 + swirlXZ.x * 0.12, 0.42 + 0.14 * tex.z, outXZ.y * 0.04 + swirlXZ.y * 0.12) * mistMask * p.dt * 6.4;
      } else if (kind > 3.5 && age < 0.34) {
        // Frost Orb: compact fast-fading AoE chill wash!
        if (dot(dd, dd) > reach * reach * 1.65) { continue; }
        let rXZ = length(dd.xz);
        let dirXZ = vec3<f32>(dd.x, 0.0, dd.z) / max(rXZ, 0.001);
        let maxR = max(reach * 0.78, 0.068);
        let frontR = 0.012 + age * 0.26;
        let env = exp(-age / 0.115) * max(powVal, 0.30);
        let wave = exp(-pow((rXZ - frontR) / 0.022, 2.0)) * (1.0 - smoothstep(maxR * 0.68, maxR * 1.10, frontR));
        let coreWash = exp(-dot(dd, dd) / pow(0.020 + age * 0.085, 2.0)) * exp(-age / 0.075);
        let lowBand = smoothstep(-0.012, 0.014, pos.y) * (1.0 - smoothstep(0.032, 0.085, pos.y));
        let tex = vnoise3(detailRotation(pos * 36.0) + vec3<f32>(0.0, -p.time * 1.1, 3.7));
        let lacy = smoothstep(-0.08, 0.26, tex.x + tex.y * 0.48);
        let aoeMask = (wave * lowBand * 0.85 + coreWash * 0.55) * lacy * env;
        mist += p.dt * aoeMask * p.impactMist * 9.0;
        dust += p.dt * aoeMask * p.impactDust * 5.0;
        chill = max(chill, clamp((coreWash * 0.90 + wave * lowBand * 0.30) * env, 0.0, 1.0));
        trailFlag = max(trailFlag, smoothstep(0.004, 0.04, aoeMask));
        let swirlXZ = vec3<f32>(-dirXZ.z, 0.0, dirXZ.x);
        v += (dirXZ * 0.52 + swirlXZ * 0.22 + vec3<f32>(0.0, -0.04, 0.0)) * aoeMask * p.dt * 4.8;
      } else if (kind > 0.5 && kind < 1.5 && age < 0.16) {
        // Ice Coffin contained tight shatter puff!
        if (dot(dd, dd) > 0.12 * 0.12) { continue; }
        let rXZ = length(dd.xz);
        let dirXZ = vec3<f32>(dd.x, 0.0, dd.z) / max(rXZ, 0.001);
        let waveR = 0.012 + age * 0.14;
        let ring = exp(-pow((rXZ - waveR) / 0.015, 2.0)) * (1.0 - smoothstep(0.030, 0.054, waveR));
        let lowBand = smoothstep(-0.016, 0.016, pos.y) * (1.0 - smoothstep(0.035, 0.085, pos.y));
        let env = exp(-age / 0.052) * max(powVal, 0.30);
        let tex = vnoise3(detailRotation(pos * 34.0) + vec3<f32>(0.0, -p.time * 1.2, 4.1));
        let fil = 0.45 + 0.55 * smoothstep(-0.22, 0.22, tex.x + tex.y * 0.4);
        let waveMask = ring * lowBand * fil * env;
        mist += p.dt * waveMask * p.impactMist * 4.5;
        let coreFlash = exp(-dot(dd, dd) / pow(0.018 + age * 0.085, 2.0)) * exp(-age / 0.045);
        dust += p.dt * (coreFlash * 0.55 + waveMask * 0.45) * p.impactDust * 7.5;
        chill = max(chill, clamp(coreFlash * 0.80 + waveMask * 0.38, 0.0, 1.05));
        let curl = vec3<f32>(-dirXZ.z, 0.0, dirXZ.x);
        v += (dirXZ * 0.30 + curl * 0.18 + vec3<f32>(0.0, 0.10, 0.0)) * waveMask * p.dt * 4.5;
      }
    }

    // 4. Cold sinking vapour hugging Ice Coffin statues & enveloping blue chill haze on Frost Breath targets
    for (var ui = 0u; ui < nUnits; ui++) {
      let pr = sc.unitPos[ui];
      let st = sc.unitSt[ui];
      let isCoffin = st.z > 0.05;
      let isChill = (!isCoffin) && (st.x > 0.02);
      if (pr.w <= 0.002 || (!isCoffin && !isChill)) { continue; }
      let c = vec3<f32>(pr.x, pr.y + st.y * 0.50, pr.z);
      let rel = pos - c;
      let rXZ = length(rel.xz);
      if (isChill) {
        // Whisper-light icy-blue chill rim hugging ONLY the chilled enemy's silhouette (zero battlefield fog!)
        let outerR = pr.w * 0.58;
        if (rXZ > outerR * 1.25 || abs(rel.y) > st.y * 0.62) { continue; }
        let radialEnv = exp(-pow(rXZ / max(outerR * 0.62, 0.008), 2.0));
        let vertEnv = smoothstep(-st.y * 0.45, -st.y * 0.10, rel.y) * (1.0 - smoothstep(st.y * 0.20, st.y * 0.52, rel.y));
        let shell = radialEnv * vertEnv;
        if (shell < 0.025) { continue; }
        let q = detailRotation(rel * 34.0) + vec3<f32>(p.time * 0.45, -p.time * 0.55, 2.3 + f32(ui) * 1.7);
        let ns = vnoise3(q + vnoise3(q * 0.55) * 0.55);
        let wisp = 0.38 + 0.62 * smoothstep(-0.10, 0.26, ns.x + ns.y * 0.48);
        let mask = shell * wisp * st.x;
        mist += p.dt * mask * p.mistAmount * 0.85;
        chill = max(chill, clamp(shell * 0.36 * st.x, 0.0, 0.48));
        trailFlag = max(trailFlag, smoothstep(0.015, 0.07, mask));
        let outDir = vec3<f32>(rel.x, 0.0, rel.z) / max(rXZ, 0.001);
        let swirlDir = vec3<f32>(-outDir.z, 0.0, outDir.x);
        v += (swirlDir * 0.14 - outDir * 0.03 + vec3<f32>(0.0, -0.02, 0.0)) * mask * p.dt * 2.0;
      } else {
        // Subtle delicate cold sinking vapour hugging the solid-ice statue so the carved model stays crystal clear!
        let outerR = pr.w * 1.02;
        if (rXZ > outerR * 1.5 || abs(rel.y) > st.y) { continue; }
        let shell = exp(-pow(max(rXZ - pr.w * 0.58, 0.0) / max(outerR * 0.26, 0.009), 2.0)) *
                    smoothstep(-st.y * 0.56, -st.y * 0.14, rel.y) * (1.0 - smoothstep(st.y * 0.42, st.y * 0.78, rel.y));
        if (shell < 0.015) { continue; }
        let q = detailRotation(rel * 20.0) + vec3<f32>(0.0, p.time * 0.65, 2.3);
        let ns = vnoise3(q);
        let wisp = smoothstep(-0.10, 0.24, ns.x + ns.y * 0.45);
        let mask = shell * wisp * st.z;
        mist += p.dt * mask * p.mistAmount * 1.35;
        trailFlag = max(trailFlag, smoothstep(0.01, 0.08, mask));
        let outDir = vec3<f32>(rel.x, 0.0, rel.z) / max(rXZ, 0.001);
        let swirlDir = vec3<f32>(-outDir.z, 0.0, outDir.x);
        v += (outDir * 0.02 + swirlDir * 0.06 + vec3<f32>(0.0, -0.18, 0.0)) * mask * p.dt * 1.6;
      }
    }
  }

  // 5. Vorticity confinement + cold air sinking gravity + gentle eddies
  if (mist + dust > 0.001) {
    let visible = smoothstep(0.004, 0.06, mist + dust);
    let cL = textureLoad(curlIn, clampId(id - vec3<i32>(1, 0, 0)), 0).w;
    let cR = textureLoad(curlIn, clampId(id + vec3<i32>(1, 0, 0)), 0).w;
    let cD = textureLoad(curlIn, clampId(id - vec3<i32>(0, 1, 0)), 0).w;
    let cU = textureLoad(curlIn, clampId(id + vec3<i32>(0, 1, 0)), 0).w;
    let cB = textureLoad(curlIn, clampId(id - vec3<i32>(0, 0, 1)), 0).w;
    let cF = textureLoad(curlIn, clampId(id + vec3<i32>(0, 0, 1)), 0).w;
    let grad = vec3<f32>(cR - cL, cU - cD, cF - cB);
    let nG = grad / max(length(grad), 1e-5);
    let w = textureLoad(curlIn, id, 0).xyz;
    v += cross(nG, w) * p.vorticity * p.cellSize * visible * p.dt * 0.45;
    v += curlNoise(detailRotation(pos) * p.turbScale + vec3<f32>(0.11, -0.14, 0.06) * p.time) * p.turbulence * visible * p.dt * 0.22;
    v += vec3<f32>(p.windX - v.x * 0.35, -p.settling, p.windZ - v.z * 0.35) * visible * p.dt;
  }

  v *= exp(-p.velDamp * p.dt);
  let uv = pos / domain();
  let edge = min(min(uv.x, 1.0 - uv.x), min(min(uv.z, 1.0 - uv.z), 1.0 - uv.y));
  let drain = exp(-p.dt * 12.0 * (1.0 - smoothstep(0.0, 0.08, edge)));
  mist *= drain; dust *= drain; chill *= drain; trailFlag *= drain;
  textureStore(velOut, id, vec4<f32>(v - initial, 0.0));
  textureStore(sclOut, id, vec4<f32>(min(chill, 1.5), min(trailFlag, 1.0), min(mist, 2.4), min(dust, 2.2)));
}`;

const SH_APPLY_FORCES = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var deltaIn: texture_3d<f32>;
@group(1) @binding(2) var velOut: texture_storage_3d<rgba16float, write>;
fn applyAxis(id: vec3<i32>, axis: i32) -> f32 {
  if (!validFace(id, axis) || closedFace(id, axis)) { return 0.0; }
  var lo = id; lo[axis] -= 1;
  let d0 = select(0.0, textureLoad(deltaIn, lo, 0)[axis], inBounds(lo));
  let d1 = select(0.0, textureLoad(deltaIn, id, 0)[axis], inBounds(id));
  let count = f32(i32(inBounds(lo)) + i32(inBounds(id)));
  return textureLoad(velIn, id, 0)[axis] + (d0 + d1) / max(count, 1.0);
}
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (any(id >= velDims())) { return; }
  textureStore(velOut, id, vec4<f32>(applyAxis(id, 0), applyAxis(id, 1), applyAxis(id, 2), 0.0));
}`;

const SH_DIVERGENCE = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var divOut: texture_storage_3d<r32float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let lo = textureLoad(velIn, id, 0).xyz;
  let hx = textureLoad(velIn, id + vec3<i32>(1, 0, 0), 0).x;
  let hy = textureLoad(velIn, id + vec3<i32>(0, 1, 0), 0).y;
  let hz = textureLoad(velIn, id + vec3<i32>(0, 0, 1), 0).z;
  textureStore(divOut, id, vec4<f32>(((hx - lo.x) + (hy - lo.y) + (hz - lo.z)) / p.cellSize, 0.0, 0.0, 0.0));
}`;

const SH_PRESSURE = SIM_COMMON + /* wgsl */`
override PARITY: u32 = 0u;
@group(1) @binding(0) var pTex: texture_storage_3d<r32float, read_write>;
@group(1) @binding(1) var divTex: texture_3d<f32>;
fn nb(id: vec3<i32>, off: vec3<i32>, pc: f32) -> vec2<f32> {
  let q = id + off;
  if (!inBounds(q)) {
    if (off.y < 0) { return vec2<f32>(pc, 1.0); }
    return vec2<f32>(0.0, 1.0);
  }
  return vec2<f32>(textureLoad(pTex, q).x, 1.0);
}
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid);
  if (!inBounds(id) || ((gid.x + gid.y + gid.z) & 1u) != PARITY) { return; }
  let pc = textureLoad(pTex, id).x;
  let div = textureLoad(divTex, id, 0).x;
  var acc = vec2<f32>(0.0);
  acc += nb(id, vec3<i32>(-1, 0, 0), pc); acc += nb(id, vec3<i32>(1, 0, 0), pc);
  acc += nb(id, vec3<i32>(0, -1, 0), pc); acc += nb(id, vec3<i32>(0, 1, 0), pc);
  acc += nb(id, vec3<i32>(0, 0, -1), pc); acc += nb(id, vec3<i32>(0, 0, 1), pc);
  let tgt = (acc.x - div * p.cellSize * p.cellSize) / max(acc.y, 1.0);
  textureStore(pTex, id, vec4<f32>(mix(pc, tgt, 1.5), 0.0, 0.0, 0.0));
}`;

const SH_PROJECT = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var pIn: texture_3d<f32>;
@group(1) @binding(2) var velOut: texture_storage_3d<rgba16float, write>;
fn projectAxis(id: vec3<i32>, axis: i32) -> f32 {
  if (!validFace(id, axis) || closedFace(id, axis)) { return 0.0; }
  var lo = id; lo[axis] -= 1;
  let p0 = select(0.0, textureLoad(pIn, lo, 0).x, inBounds(lo));
  let p1 = select(0.0, textureLoad(pIn, id, 0).x, inBounds(id));
  return textureLoad(velIn, id, 0)[axis] - (p1 - p0) / p.cellSize;
}
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (any(id >= velDims())) { return; }
  textureStore(velOut, id, vec4<f32>(projectAxis(id, 0), projectAxis(id, 1), projectAxis(id, 2), 0.0));
}`;

const SH_ORB_SHAPE = SIM_COMMON + ORB_GEO + /* wgsl */`
@group(1) @binding(0) var orbShape: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let d = textureDimensions(orbShape); if (any(id >= d)) { return; }
  let q = ICE_LO + (vec3<f32>(id) + 0.5) / vec3<f32>(d) * ICE_SPAN;
  textureStore(orbShape, vec3<i32>(id), vec4<f32>(iceFullDistance(q), 0.0, 0.0, 0.0));
}`;

const SH_CRYSTALS = SIM_COMMON + ORB_GEO + /* wgsl */`
struct Particle { pos: vec4<f32>, vel: vec4<f32>, anchor: vec4<f32>, state: vec4<f32> };
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var<storage, read_write> parts: array<Particle>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x; if (i >= u32(p.emberCount)) { return; }
  var q = parts[i];
  if (fm.d.x < 0.5) { q.vel.w = 0.0; parts[i] = q; return; }

  let nProj = min(6u, u32(sc.counts.x));
  let nBeams = min(2u, u32(sc.counts.y));
  let nUnits = min(6u, u32(sc.counts.z));
  let nBursts = min(4u, u32(sc.counts.w));

  // ---- SLOT 0..383: Contained Ice Coffin Shatter Shards (4 burst slots x 96 shards!) ----
  if (i < 384u) {
    let bIdx = i / 96u;
    let lIdx = i % 96u;
    if (bIdx < nBursts) {
      let bPos = sc.bstPos[bIdx];
      let bInf = sc.bstInf[bIdx];
      let isCoffinShatter = (bInf.x > 0.5 && bInf.x < 1.5 && bPos.w >= 0.0);
      let bId = bInf.w;
      let maxShards = min(96u, u32(64.0 * sc.cfg.w));
      if (isCoffinShatter && lIdx < maxShards && q.anchor.w != bId && bPos.w < 0.14) {
        let rnd = hash3(vec3<f32>(f32(lIdx) * 19.0 + 13.0, bInf.z * 23.0, 71.0));
        let r2 = hash3(vec3<f32>(f32(lIdx) * 37.0 + 7.0, bInf.z * 11.0, 97.0));
        let kind = select(select(0.0, 1.0, lIdx >= 16u), 2.0, lIdx >= 40u);
        let a = rnd.y * 6.2831853;
        let elev = 0.28 + r2.x * 0.92;
        let hOff = (r2.y - 0.10) * 0.11;
        let radOff = 0.022 + r2.z * 0.024;
        let dir = normalize(vec3<f32>(cos(a), elev, sin(a)));
        let pos = bPos.xyz + vec3<f32>(cos(a) * radOff, max(0.015, hOff), sin(a) * radOff);
        let spdBase = 0.22 * p.shatterSpeed * sqrt(max(bInf.y, 0.35));
        let vel = dir * spdBase * (0.45 + rnd.z * 0.65 + kind * 0.14);
        var size = (0.0052 + r2.z * 0.0068) * p.shardSize;
        var life = 0.48 + rnd.z * 0.34;
        if (kind > 0.5) { size = (0.0022 + pow(r2.y, 2.0) * 0.0038) * p.shardSize; life = 0.36 + rnd.z * 0.32; }
        if (kind > 1.5) { size = (0.0006 + pow(r2.y, 2.2) * 0.0014) * p.shardSize; life = 0.24 + rnd.z * 0.28; }
        q.pos = vec4<f32>(pos, size);
        q.vel = vec4<f32>(vel, life);
        q.anchor = vec4<f32>(vel, bId);
        q.state = vec4<f32>(kind, p.time, life, 5.0);
        parts[i] = q; return;
      }
    }
    if (q.vel.w > 0.0) {
      let kind = q.state.x;
      let drag = select(select(1.65, 2.2, kind > 0.5), 3.2, kind > 1.5);
      var vel = q.vel.xyz * exp(-drag * p.dt);
      vel.y -= p.dt * select(select(3.4, 2.2, kind > 0.5), 0.55, kind > 1.5);
      if (kind > 1.5) { vel = mix(vel, velAtPos(velIn, q.pos.xyz), min(1.0, p.dt * 0.75)); }
      var pos = q.pos.xyz + vel * p.dt;
      var life = q.vel.w - p.dt;
      let gndY = 0.007 + q.pos.w;
      if (pos.y < gndY) { pos.y = gndY; vel.y = abs(vel.y) * 0.15; vel.x *= 0.55; vel.z *= 0.55; life = min(life, 0.28); }
      q.pos = vec4<f32>(pos, q.pos.w); q.vel = vec4<f32>(vel, life);
      parts[i] = q;
    }
    return;
  }

  // ---- SLOT 384..895: Shatterbloom Channeled Beam Spray Streaks & Needles ----
  if (i < 896u) {
    if (q.vel.w > 0.0 && q.state.w > 4.5) {
      var v = q.vel.xyz * exp(-p.dt * 2.2);
      v.y -= p.dt * 0.45;
      var pos = q.pos.xyz + v * p.dt;
      var life = q.vel.w - p.dt;
      if (pos.y < 0.008) { pos.y = 0.008; life = min(life, 0.08); }
      q.pos = vec4<f32>(pos, q.pos.w); q.vel = vec4<f32>(v, life);
      parts[i] = q; return;
    }
    if (nBeams == 0u) { q.vel.w = 0.0; parts[i] = q; return; }
    let bIdx = (i - 384u) % nBeams;
    let aPt = sc.beamA[bIdx].xyz;
    let bPt = sc.beamB[bIdx].xyz;
    let inj = sc.beamA[bIdx].w;
    if (inj <= 0.05) { q.vel.w = 0.0; parts[i] = q; return; }
    let rnd = hash3(vec3<f32>(f32(i) * 19.0 + 7.0, floor(p.time * 90.0), sc.beamB[bIdx].w * 11.0));
    let r2  = hash3(vec3<f32>(f32(i) * 31.0 + 13.0, floor(p.time * 60.0), 67.0));
    if (rnd.x < p.dt * 4.2 * sc.cfg.w) {
      let segDir = normalize(bPt - aPt + vec3<f32>(0.00001));
      let side1 = normalize(cross(segDir, vec3<f32>(0.0, 1.0, 0.0)) + vec3<f32>(0.0001, 0.0, 0.0));
      let side2 = cross(side1, segDir);
      let ang = rnd.y * 6.2831853;
      let radDir = side1 * cos(ang) + side2 * sin(ang);
      let isExit = (i % 3u == 0u);
      let isBeamMote = (i % 5u == 0u);
      var pos = bPt + radDir * (0.010 + r2.x * 0.018);
      var vel = normalize(-segDir * (0.25 + r2.y * 0.55) + radDir * (0.85 + r2.z * 0.65) + vec3<f32>(0.0, 0.22 * r2.x, 0.0)) * (0.35 + rnd.z * 0.55);
      if (isExit) {
        pos = bPt + segDir * (0.02 + r2.x * 0.04) + radDir * (0.006 + r2.y * 0.014);
        vel = normalize(segDir * (1.25 + r2.y * 0.6) + radDir * (0.28 + r2.z * 0.42)) * (0.48 + rnd.z * 0.65);
      } else if (isBeamMote) {
        pos = mix(aPt, bPt, rnd.y * 0.85) + radDir * (0.005 + r2.x * 0.014);
        vel = segDir * (0.85 + rnd.z * 0.65) + radDir * 0.14;
      }
      let isShard = (i % 7u == 0u);
      let sz = select(0.0012 + r2.z * 0.0020, 0.0024 + r2.z * 0.0028, isShard) * p.shardSize;
      let life = 0.16 + rnd.z * 0.24;
      parts[i] = Particle(vec4<f32>(pos, sz), vec4<f32>(vel, life), vec4<f32>(0.0), vec4<f32>(select(2.0, 1.0, isShard), p.time, life, 5.0));
    }
    return;
  }

  // ---- SLOT 896..1663: Crisp Spinning 6-Point Frost Emblems (Snowflakes) on Frost Breath & Frost Orb ----
  if (i < 1664u) {
    if (q.vel.w > 0.0) {
      var v = mix(q.vel.xyz, velAtPos(velIn, q.pos.xyz), min(1.0, p.dt * 0.72));
      v *= exp(-p.dt * 1.95);
      v.y -= p.dt * 0.04;
      var pos = q.pos.xyz + v * p.dt;
      var life = q.vel.w - p.dt * 1.12;
      if (pos.y < 0.008) { pos.y = 0.008; life = min(life, 0.15); }
      q.pos = vec4<f32>(pos, q.pos.w); q.vel = vec4<f32>(v, life);
      parts[i] = q; return;
    }
    if (nProj == 0u) { return; }
    let pIdx = (i - 896u) % nProj;
    let pr = sc.projPos[pIdx];
    let pv = sc.projVel[pIdx];
    let inf = sc.projInf[pIdx];
    if (pv.w <= 0.05 || (inf.x > 0.5 && inf.x < 1.5)) { return; }
    let isBreath = (inf.x < 0.5);
    let speed = length(pv.xyz);
    let rnd = hash3(vec3<f32>(f32(i), floor(p.time * 120.0), inf.y * 7.0));
    let spawnRate = select(max(speed, 0.55) * 0.07, max(speed, 1.15) * 0.26, isBreath);
    if (rnd.x >= p.dt * spawnRate * sc.cfg.w) { return; }
    let dir = select(vec3<f32>(1.0, 0.0, 0.0), pv.xyz / speed, speed > 0.01);
    let basis = orbBasis(dir, inf.y);
    let n = normalize(hash3(vec3<f32>(f32(i) + 19.0, inf.y + floor(p.time * 60.0), 71.0)) * 2.0 - 1.0);
    let spread = select(0.85, 0.58, isBreath);
    let pos = pr.xyz + basis * vec3<f32>(-0.12 - rnd.y * select(0.85, 1.35, isBreath), n.y * spread, n.z * spread) * max(pr.w, 0.014);
    let v = n * select(0.06, 0.028, isBreath) + dir * speed * 0.16;
    let size = (select(0.0012, 0.0013, isBreath) + pow(rnd.y, 1.8) * select(0.0016, 0.0015, isBreath)) * p.shardSize;
    let life = select(0.22, 0.26, isBreath) + rnd.z * select(0.16, 0.18, isBreath);
    parts[i] = Particle(vec4<f32>(pos, size), vec4<f32>(v, life), vec4<f32>(0.0), vec4<f32>(0.0, p.time, life, 3.0));
    return;
  }

  // ---- SLOT 1664..2047: Orbiting Frost Emblems inside Chill Haze + Subtle Statue Glints ----
  if (nUnits == 0u) { q.vel.w = 0.0; parts[i] = q; return; }
  let local = i - 1664u;
  if (local >= nUnits * 14u) { q.vel.w = 0.0; parts[i] = q; return; }
  let uIdx = local / 14u;
  let k = local % 14u;
  let upr = sc.unitPos[uIdx];
  let ust = sc.unitSt[uIdx];
  let isCoffin = ust.z > 0.05;
  let isChill = (!isCoffin) && (ust.x > 0.05);
  if (!isCoffin && !isChill) { q.vel.w = 0.0; parts[i] = q; return; }
  let rnd = hash3(vec3<f32>(f32(k) * 19.0 + 5.0, f32(uIdx) * 11.0, 37.0));
  let ang = rnd.x * 6.2831853 + p.time * (1.45 + rnd.y * 1.15) * select(-1.0, 1.0, k % 2u == 0u);
  let cyc = fract(rnd.z + p.time * 0.62);
  let rad = mix(upr.w * select(0.82, 0.92, isCoffin), upr.w * select(0.45, 0.48, isCoffin), cyc) * (0.75 + rnd.y * 0.35);
  let h = 0.015 + rnd.y * ust.y * 0.86 - cyc * 0.018;
  let pos = vec3<f32>(upr.x + cos(ang) * rad, max(0.01, upr.y + h), upr.z + sin(ang) * rad);
  if (isChill && k < 3u) {
    // 3 tiny crisp frost emblems orbiting tightly on the chilled enemy!
    let sz = (0.0011 + pow(rnd.x, 1.8) * 0.0011) * p.shardSize;
    q.pos = vec4<f32>(pos, sz);
    q.vel = vec4<f32>(0.0, 0.0, 0.0, sin(cyc * 3.14159265) * 0.42 * ust.x);
    q.state = vec4<f32>(0.0, p.time - cyc * 0.35, 0.6, 3.0);
  } else {
    let sz = (0.0009 + pow(rnd.x, 3.0) * 0.0016) * p.shardSize;
    q.pos = vec4<f32>(pos, sz);
    q.vel = vec4<f32>(0.0, 0.0, 0.0, sin(cyc * 3.14159265) * 0.38 * max(ust.z, ust.x));
    q.state = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  }
  parts[i] = q;
}`;

// ---------- RENDER SHADERS ----------
const RENDER_COMMON = P_STRUCT + FW_SCENE_STRUCT + FROST_MAT_STRUCT + /* wgsl */`
struct R {
  invVP: mat4x4<f32>,
  vp: mat4x4<f32>,
  wMap: vec4<f32>,     // xyz: world origin, w: world units per 1.0 sim unit
  dom: vec4<f32>,      // domain xyz in sim units, w: cellSize
  res: vec4<f32>,      // volW, volH, 1/volW, 1/volH
  full: vec4<f32>,     // fullW, fullH, 1/fullW, 1/fullH
  a: vec4<f32>,        // exposure, smokeDensity, stepCells, bloom
  b: vec4<f32>,        // albedo, keyIntensity, ambient, bloomThreshold
  c: vec4<f32>,        // keyDir.xyz, frame
  d: vec4<f32>,        // bgReady, temporalWeight, smokeDetail, iceTint
};
@group(0) @binding(0) var<uniform> r: R;
@group(0) @binding(1) var linSamp: sampler;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var<uniform> sc: FwScene;
@group(0) @binding(4) var<uniform> fm: FrostMat;
` + COMMON_MATH + /* wgsl */`
struct Ray { ro: vec3<f32>, rd: vec3<f32> };
fn pixelRayRes(fragXY: vec2<f32>, invRes: vec2<f32>) -> Ray {
  let ndc = vec2<f32>((fragXY.x * invRes.x) * 2.0 - 1.0, 1.0 - (fragXY.y * invRes.y) * 2.0);
  var pN = r.invVP * vec4<f32>(ndc, -1.0, 1.0);
  var pF = r.invVP * vec4<f32>(ndc,  1.0, 1.0);
  pN = pN / pN.w; pF = pF / pF.w;
  let ro = (pN.xyz - r.wMap.xyz) / r.wMap.w;
  let rf = (pF.xyz - r.wMap.xyz) / r.wMap.w;
  return Ray(ro, normalize(rf - ro));
}
fn projSim(ps: vec3<f32>) -> vec4<f32> {
  let wp = r.wMap.xyz + ps * r.wMap.w;
  return r.vp * vec4<f32>(wp, 1.0);
}
fn simToScreenUv(ps: vec3<f32>) -> vec2<f32> {
  let cl = projSim(ps);
  let ndc = cl.xy / max(abs(cl.w), 1e-5);
  return vec2<f32>(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
}
fn simToClip(ps: vec3<f32>) -> vec4<f32> {
  let cl = projSim(ps);
  return vec4<f32>(cl.x, cl.y, clamp((cl.z + cl.w) * 0.5, 0.0001, cl.w * 0.9999), cl.w);
}
fn srgbToLin(c: vec3<f32>) -> vec3<f32> {
  let lo = c / 12.92;
  let hi = pow(max((c + 0.055) / 1.055, vec3<f32>(0.0)), vec3<f32>(2.4));
  return select(hi, lo, c <= vec3<f32>(0.04045));
}
fn boxHit(ro: vec3<f32>, rd: vec3<f32>) -> vec2<f32> {
  let inv = 1.0 / rd;
  let t0 = (vec3<f32>(0.0) - ro) * inv;
  let t1 = (r.dom.xyz - ro) * inv;
  let tmin = min(t0, t1); let tmax = max(t0, t1);
  return vec2<f32>(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));
}
fn raySphereHit(ro: vec3<f32>, rd: vec3<f32>, c: vec3<f32>, rad: f32) -> vec2<f32> {
  let oc = ro - c;
  let b = dot(oc, rd);
  let h = b * b - (dot(oc, oc) - rad * rad);
  if (h < 0.0) { return vec2<f32>(1.0, -1.0); }
  let sq = sqrt(h);
  return vec2<f32>(-b - sq, -b + sq);
}
fn ign(px: vec2<f32>) -> f32 { return fract(52.9829189 * fract(0.06711056 * px.x + 0.00583715 * px.y)); }
@vertex fn vsFull(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u); let y = f32(vi & 2u);
  return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}`;

const SH_ICE = RENDER_COMMON + ORB_GEO + /* wgsl */`
@group(1) @binding(0) var bgTex: texture_2d<f32>;
@group(1) @binding(1) var orbField: texture_3d<f32>;

struct IceOut { @location(0) col: vec4<f32>, @location(1) depth: vec4<f32> };

fn sampleBgLin(uv: vec2<f32>) -> vec3<f32> {
  if (r.d.x < 0.5) { return vec3<f32>(0.06, 0.09, 0.11); }
  return srgbToLin(textureSampleLevel(bgTex, linSamp, clamp(uv, vec2<f32>(0.001), vec2<f32>(0.999)), 0.0).rgb);
}

fn sdHexPrism(q: vec3<f32>, rHex: f32, halfH: f32, taper: f32) -> f32 {
  let u = clamp((q.y + halfH) / max(2.0 * halfH, 0.001), 0.0, 1.0);
  let rNow = rHex * mix(1.0, taper, u * u);
  let k = vec3<f32>(-0.8660254, 0.5, 0.57735);
  var p2 = abs(q.xz);
  p2 -= 2.0 * min(dot(k.xy, p2), 0.0) * k.xy;
  let dHex = length(p2 - vec2<f32>(clamp(p2.x, -k.z * rNow, k.z * rNow), rNow)) * sign(p2.y - rNow);
  let dY = abs(q.y) - halfH;
  return min(max(dHex, dY), 0.0) + length(max(vec2<f32>(dHex, dY), vec2<f32>(0.0)));
}

// Tapered jagged glacial crystal block (sleek, asymmetric, uneven mineral spire peaks — zero blocky cube look!)
fn sdCrystalBlock(q: vec3<f32>, rBase: f32, halfH: f32, seed: f32) -> f32 {
  let cs = cos(seed * 1.13); let sn = sin(seed * 1.13);
  let qr = vec3<f32>(q.x * cs - q.z * sn, q.y, q.x * sn + q.z * cs);
  let hFrac = clamp((qr.y + halfH) / max(2.0 * halfH, 0.001), 0.0, 1.0);
  // Sleeker taper hugging the frozen unit, slightly flared at the base and narrowing to a jagged peak!
  let rNow = rBase * (1.08 - 0.14 * hFrac - 0.34 * hFrac * hFrac);
  let p1 = abs(qr.x * 0.96 + qr.z * 0.28) - rNow * 0.88;
  let p2 = abs(qr.x * 0.42 + qr.z * 0.91) - rNow * 0.94;
  let p3 = abs(qr.x * 0.56 - qr.z * 0.83) - rNow * 0.84;
  var d = max(max(p1, p2), p3);
  // Steep asymmetric cathedral-ice spire roof cuts (sharp jagged top instead of flat dome!)
  let botCut = -qr.y - halfH;
  let roof1 = dot(qr - vec3<f32>(0.0, halfH * 0.44, 0.0), normalize(vec3<f32>(0.68, 0.68, 0.26))) - rBase * 0.46;
  let roof2 = dot(qr - vec3<f32>(0.0, halfH * 0.52, 0.0), normalize(vec3<f32>(-0.62, 0.72, 0.32))) - rBase * 0.44;
  let roof3 = dot(qr - vec3<f32>(0.0, halfH * 0.38, 0.0), normalize(vec3<f32>(0.08, 0.66, -0.74))) - rBase * 0.48;
  let topCap = qr.y - halfH * 1.14;
  d = max(d, max(botCut, topCap));
  d = max(d, max(max(roof1, roof2), roof3));
  return d;
}

fn sdIceCoffin(pos: vec3<f32>, pr: vec4<f32>, st: vec4<f32>) -> f32 {
  let grow = st.z;
  let hFull = max(st.y * 1.24, 0.11) * grow;
  let rad = pr.w * (0.94 + 0.09 * grow);
  let q = pos - vec3<f32>(pr.x, pr.y + hFull * 0.46, pr.z);
  let seed = pr.x * 11.7 + pr.z * 7.3;
  // Main sleek jagged glacial ice prison hugging the frozen-solid unit!
  var d = sdCrystalBlock(q, rad, hFull * 0.50, seed);
  // Secondary offset tall crystal spire fused into the back/shoulder for an iconic asymmetric silhouette!
  let sOff = q - vec3<f32>(cos(seed) * rad * 0.34, hFull * 0.08, sin(seed) * rad * 0.34);
  let spireMain = sdHexPrism(sOff, rad * 0.46, hFull * 0.56, 0.06);
  d = iceSmin(d, spireMain, 0.004);
  // 6 bold jagged outer ice shards bursting dramatically upward & outward from the frozen base!
  for (var j = 0u; j < 6u; j++) {
    let a = f32(j) * 1.04719755 + fract(seed) * 1.6 + select(0.0, 0.28, (j % 2u) == 1u);
    let ca = cos(a); let sa = sin(a);
    let tall = (j % 2u) == 0u;
    let lean = select(0.50, 0.30, tall);
    let spH = hFull * select(0.36, 0.54, tall);
    let spR = rad * select(0.24, 0.29, tall);
    let baseOff = vec3<f32>(ca * rad * 0.86, -hFull * select(0.30, 0.18, tall), sa * rad * 0.86);
    let v = q - baseOff;
    let rx = v.x * ca + v.z * sa;
    let rz = -v.x * sa + v.z * ca;
    let tx = rx * cos(lean) - v.y * sin(lean);
    let ty = rx * sin(lean) + v.y * cos(lean);
    let spire = sdHexPrism(vec3<f32>(tx, ty, rz), spR, spH, 0.03);
    d = iceSmin(d, spire, 0.0025);
  }
  // Subtle real glacial ice surface irregularity (breaks up sterile flat glass planes!)
  let ns = vnoise3(detailRotation(q * 30.0) + vec3<f32>(2.1, 7.3, 4.5));
  return d + ns.x * 0.0018 * fm.c.x;
}

fn sdFootCrystals(pos: vec3<f32>, pr: vec4<f32>, st: vec4<f32>) -> f32 {
  let frz = st.x;
  let rad = pr.w * 0.98;
  let h = max(st.y * 0.52, 0.055) * frz;
  let q = pos - vec3<f32>(pr.x, pr.y, pr.z);
  var d = 1e5;
  for (var j = 0u; j < 5u; j++) {
    let a = f32(j) * 1.256637 + pr.x * 9.0;
    let ca = cos(a); let sa = sin(a);
    let lean = 0.36;
    let v = q - vec3<f32>(ca * rad * 0.72, h * 0.36, sa * rad * 0.72);
    let rx = v.x * ca + v.z * sa;
    let rz = -v.x * sa + v.z * ca;
    let tx = rx * cos(lean) - v.y * sin(lean);
    let ty = rx * sin(lean) + v.y * cos(lean);
    let sp = sdHexPrism(vec3<f32>(tx, ty, rz), rad * 0.32 * frz, h * (0.50 + 0.12 * f32(j % 2u)), 0.04);
    d = min(d, sp);
  }
  return d;
}

fn shadeAnalyticIce(pos: vec3<f32>, rd: vec3<f32>, N: vec3<f32>, pathLen: f32, uv: vec2<f32>, extraCrack: f32, glowBoost: f32, rimeMul: f32, edgeFrost: f32) -> vec3<f32> {
  let ior = 1.0 + 0.28 * fm.a.y;
  let F0 = pow((ior - 1.0) / (ior + 1.0), 2.0);
  let ndv = max(dot(N, -rd), 0.0);
  let fresnel = F0 + (1.0 - F0) * pow(1.0 - ndv, 3.6);
  let refrDir = normalize(refract(rd, N, 1.0 / ior));
  let exitPt = pos + refrDir * max(pathLen, 0.022);
  let refrUv = mix(uv, simToScreenUv(exitPt + refrDir * 0.11), clamp(fm.a.y * 0.62, 0.0, 0.90));
  let through = sampleBgLin(refrUv);
  // Natural glacial thickness absorption: crystal-clear blue-tinted center (unit clearly visible inside!) -> deep cobalt sapphire edges!
  let absorption = exp(-vec3<f32>(5.6, 1.55, 0.32) * pathLen * (fm.a.x * 1.55));
  var col = through * absorption;
  let nIn = vnoise3(detailRotation(pos * 30.0) + vec3<f32>(4.1, 8.7, 2.3));
  let cloud = smoothstep(-0.04, 0.36, nIn.x + nIn.y * 0.45) * fm.a.z * clamp(pathLen * 5.2, 0.0, 1.0);
  let scatterCol = vec3<f32>(0.24, 0.66, 1.04) * (0.45 + r.b.y * 0.65);
  col = mix(col, scatterCol, (1.0 - exp(-cloud * 1.15)) * 0.65);
  // Crisp internal cleavage planes + dramatic glowing spiderweb cracks right before shatter!
  let fPat = abs(sin(pos.x * 74.0 + pos.y * 46.0 + nIn.z * 7.5)) * abs(cos(pos.z * 68.0 - pos.y * 58.0));
  let cleavage = pow(max(1.0 - fPat * 4.4, 0.0), 3.6);
  let cracks = cleavage * (fm.a.w * 0.45 + extraCrack * 3.2);
  col += vec3<f32>(0.82, 0.96, 1.15) * cracks;
  let grain = vnoise3(detailRotation(pos * 64.0) + vec3<f32>(1.7, 9.2, 3.8));
  let frostBreak = 0.42 + 0.58 * smoothstep(-0.25, 0.35, grain.x + nIn.y * 0.5);
  let rime = clamp(fm.b.y * rimeMul * smoothstep(0.02, 0.34, nIn.y + grain.x * 0.35) + edgeFrost * 0.28 * frostBreak, 0.0, 0.78);
  let rough = clamp(fm.b.x + 0.22 * rime, 0.02, 0.48);
  let refl = iceEnvironment(reflect(rd, N), rough);
  col = mix(col, refl, clamp(fresnel * 1.15, 0.0, 0.88));
  let keyDir = normalize(r.c.xyz);
  let diff = 0.38 + 0.62 * max(dot(N, keyDir), 0.0);
  // Subtle organic frosted ridge glints (zero cartoon wireframe outlines!)
  col = mix(col, vec3<f32>(0.78, 0.92, 1.06) * diff, rime * 0.40);
  col += vec3<f32>(0.78, 0.94, 1.15) * edgeFrost * frostBreak * (0.20 + 0.30 * max(dot(N, keyDir), 0.0));
  let hv = normalize(keyDir - rd);
  let spec = pow(max(dot(N, hv), 0.0), mix(340.0, 28.0, rough));
  col += vec3<f32>(1.55, 1.72, 1.98) * spec * (0.55 + 0.42 * fm.b.w);
  let rim = pow(1.0 - ndv, 2.6);
  col += vec3<f32>(0.16, 0.62, 1.25) * (rim * (0.55 + glowBoost * 0.95) + glowBoost * 0.22 + fm.b.z * 0.36);
  col = mix(col, col * vec3<f32>(0.42, 0.86, 1.38) + vec3<f32>(0.022, 0.088, 0.22), clamp(r.d.w * 0.82, 0.0, 0.68));
  return col;
}

fn evalUnitIceSDF(pos: vec3<f32>, pr: vec4<f32>, st: vec4<f32>) -> vec2<f32> {
  // Ice Coffin turns the enemy's own 3D mesh into solid carved glacial ice (gl.js iceSculpt) — NO enclosing outer crystal block!
  return vec2<f32>(1e5, 0.0);
}

fn unitIceNormal(pos: vec3<f32>, pr: vec4<f32>, st: vec4<f32>) -> vec3<f32> {
  let e = 0.0020;
  return normalize(vec3<f32>(
    evalUnitIceSDF(pos + vec3<f32>(e, 0.0, 0.0), pr, st).x - evalUnitIceSDF(pos - vec3<f32>(e, 0.0, 0.0), pr, st).x,
    evalUnitIceSDF(pos + vec3<f32>(0.0, e, 0.0), pr, st).x - evalUnitIceSDF(pos - vec3<f32>(0.0, e, 0.0), pr, st).x,
    evalUnitIceSDF(pos + vec3<f32>(0.0, 0.0, e), pr, st).x - evalUnitIceSDF(pos - vec3<f32>(0.0, 0.0, e), pr, st).x
  ) + vec3<f32>(1e-5));
}

fn marchUnitIce(ro: vec3<f32>, rd: vec3<f32>, pr: vec4<f32>, st: vec4<f32>, maxT: f32, uv: vec2<f32>) -> vec4<f32> {
  if (pr.w <= 0.002 || (st.x < 0.04 && st.z < 0.02)) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  let bc = vec3<f32>(pr.x, pr.y + st.y * 0.62, pr.z);
  let br = max(pr.w * 2.6, st.y * 1.65) + 0.08;
  let sh = raySphereHit(ro, rd, bc, br);
  let t0 = max(sh.x, 0.0); let t1 = min(sh.y, maxT);
  if (t1 <= t0) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  var t = t0;
  for (var it = 0u; it < 52u; it++) {
    if (t > t1) { break; }
    let pos = ro + rd * t;
    let res = evalUnitIceSDF(pos, pr, st);
    if (res.x < 0.0007) {
      let hitKind = res.y;
      let N = unitIceNormal(pos, pr, st);
      // Curvature edge-bevel detector -> gleaming frosted crystal ridges on EVERY sharp facet corner!
      let ce = 0.0040;
      let nX = unitIceNormal(pos + vec3<f32>(ce, 0.0, 0.0), pr, st);
      let nY = unitIceNormal(pos + vec3<f32>(0.0, ce, 0.0), pr, st);
      let nZ = unitIceNormal(pos + vec3<f32>(0.0, 0.0, ce), pr, st);
      let curv = max(length(N - nX), max(length(N - nY), length(N - nZ)));
      let edgeFrost = smoothstep(0.32, 0.85, curv);
      var path = 0.015;
      for (var k = 1u; k <= 5u; k++) {
        let tk = f32(k) * 0.018;
        if (evalUnitIceSDF(pos + rd * tk, pr, st).x < 0.0) { path = tk; }
      }
      let extraCrack = select(0.0, st.w, hitKind < 1.5);
      let glowBoost = select(0.12, 0.22 + st.w * 0.95, hitKind < 1.5);
      let effPath = select(path, path * 0.52, hitKind < 1.5);
      let rimeM = select(1.0, 0.36, hitKind < 1.5);
      return vec4<f32>(shadeAnalyticIce(pos, rd, N, effPath, uv, extraCrack, glowBoost, rimeM, edgeFrost), t);
    }
    t += max(res.x * 0.76, 0.0018);
  }
  return vec4<f32>(0.0, 0.0, 0.0, -1.0);
}

// Growing 3D faceted crystal cluster for Ice Coffin in-flight projectile (starts small & tight, swells into enemy!)
fn sdCoffinProj(q: vec3<f32>, prog: f32) -> f32 {
  // Forward axis is +x; elongated jagged glacial lance with 4 swept outer crystal fins
  let len = 1.15 + 0.35 * prog;
  let core = sdHexPrism(vec3<f32>(q.y, q.x, q.z), 0.42 + 0.16 * prog, len, 0.08);
  var d = core;
  for (var j = 0u; j < 4u; j++) {
    let a = f32(j) * 1.5707963 + 0.38;
    let ca = cos(a); let sa = sin(a);
    let rOff = 0.34 + 0.14 * prog;
    let v = q - vec3<f32>(-0.22, ca * rOff, sa * rOff);
    let fin = sdHexPrism(vec3<f32>(v.y * ca + v.z * sa, v.x, -v.y * sa + v.z * ca), 0.20 + 0.08 * prog, 0.72 + 0.22 * prog, 0.05);
    d = min(d, fin);
  }
  return d;
}

fn marchCoffinProj(ro: vec3<f32>, rd: vec3<f32>, centre: vec3<f32>, radius: f32, dirIn: vec3<f32>, prog: f32, seed: f32, maxT: f32, uv: vec2<f32>) -> vec4<f32> {
  let sh = raySphereHit(ro, rd, centre, radius * 2.1);
  if (sh.y <= max(sh.x, 0.0) || sh.x > maxT) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  let basis = orbBasis(dirIn, seed);
  let invB = transpose(basis);
  let localRo = (invB * (ro - centre)) / radius;
  let localRd = invB * rd;
  var t = max(sh.x, 0.0) / radius;
  let tEnd = min(sh.y, maxT) / radius;
  for (var j = 0u; j < 42u; j++) {
    if (t > tEnd) { break; }
    let q = localRo + localRd * t;
    let d = sdCoffinProj(q, prog);
    if (d < 0.008) {
      let e = 0.025;
      let locN = normalize(vec3<f32>(
        sdCoffinProj(q + vec3<f32>(e, 0.0, 0.0), prog) - sdCoffinProj(q - vec3<f32>(e, 0.0, 0.0), prog),
        sdCoffinProj(q + vec3<f32>(0.0, e, 0.0), prog) - sdCoffinProj(q - vec3<f32>(0.0, e, 0.0), prog),
        sdCoffinProj(q + vec3<f32>(0.0, 0.0, e), prog) - sdCoffinProj(q - vec3<f32>(0.0, 0.0, e), prog)
      ) + vec3<f32>(1e-5));
      let N = normalize(basis * locN);
      let worldP = centre + basis * (q * radius);
      let ndv = max(dot(N, -rd), 0.0);
      let edgeK = pow(1.0 - ndv, 2.0);
      let col = shadeAnalyticIce(worldP, rd, N, radius * 0.85, uv, 0.25 + prog * 0.45, 0.45 + prog * 0.45, 0.45, edgeK * 0.72);
      return vec4<f32>(col + vec3<f32>(0.35, 0.75, 1.15) * (0.28 + 0.35 * prog), t * radius);
    }
    t += max(d * 0.75, 0.015);
  }
  return vec4<f32>(0.0, 0.0, 0.0, -1.0);
}

fn orbDist(q: vec3<f32>) -> f32 { return textureSampleLevel(orbField, linSamp, iceUVW(q), 0.0).x; }
fn orbNormal(q: vec3<f32>) -> vec3<f32> {
  let e = 0.024;
  return normalize(vec3<f32>(
    orbDist(q + vec3<f32>(e, 0.0, 0.0)) - orbDist(q - vec3<f32>(e, 0.0, 0.0)),
    orbDist(q + vec3<f32>(0.0, e, 0.0)) - orbDist(q - vec3<f32>(0.0, e, 0.0)),
    orbDist(q + vec3<f32>(0.0, 0.0, e)) - orbDist(q - vec3<f32>(0.0, 0.0, e))
  ) + vec3<f32>(1e-6));
}
fn iceBoundsLocal(ro: vec3<f32>, rd: vec3<f32>) -> vec2<f32> {
  let inv = sign(rd + vec3<f32>(1e-9)) / max(abs(rd), vec3<f32>(1e-7));
  let a = (ICE_LO - ro) * inv; let b = (ICE_LO + ICE_SPAN - ro) * inv;
  let lo = min(a, b); let hi = max(a, b);
  return vec2<f32>(max(max(lo.x, lo.y), lo.z), min(min(hi.x, hi.y), hi.z));
}
fn marchFrostOrb(ro: vec3<f32>, rd: vec3<f32>, centre: vec3<f32>, radius: f32, dirIn: vec3<f32>, seed: f32, maxT: f32, tGnd: f32) -> vec4<f32> {
  let sh = raySphereHit(ro, rd, centre, radius * 2.2);
  if (sh.y <= max(sh.x, 0.0) || sh.x > maxT) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  let basis = orbBasis(dirIn, seed);
  let invB = transpose(basis);
  let localRo = (invB * (ro - centre)) / radius;
  let localRd = invB * rd;
  var bounds = iceBoundsLocal(localRo, localRd);
  bounds.y = min(bounds.y, maxT / radius);
  if (bounds.y <= max(bounds.x, 0.0)) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  var t = max(bounds.x, 0.0) + 0.0001;
  var prev = t;
  var hitEntry = -1.0;
  for (var j = 0u; j < 64u; j++) {
    if (t > bounds.y) { break; }
    let d = orbDist(localRo + localRd * t);
    if (d < 0.001) {
      var lo = prev; var hi = t;
      for (var k = 0u; k < 4u; k++) { let m = (lo + hi) * 0.5; if (orbDist(localRo + localRd * m) > 0.0) { lo = m; } else { hi = m; } }
      hitEntry = (lo + hi) * 0.5;
      break;
    }
    prev = t; t += max(d * 0.72, 0.002);
  }
  if (hitEntry < 0.0) { return vec4<f32>(0.0, 0.0, 0.0, -1.0); }
  let q = localRo + localRd * hitEntry;
  let depth = hitEntry * radius;
  let geomN = orbNormal(q);
  let broad = vnoise3(detailRotation(q) * 4.7 + vec3<f32>(11.9, 4.3, 7.1));
  let grain = vnoise3(detailRotation(q) * 58.1 + vec3<f32>(3.4, 18.9, 2.7));
  let rear = 1.0 - smoothstep(-0.7, 1.65, q.x);
  let rime = clamp(fm.b.y * smoothstep(0.02, 0.28, broad.x + broad.y * 0.45) * rear, 0.0, 0.92);
  let rough = clamp(fm.b.x + (grain.x + 0.5) * 0.045 + 0.36 * rime, 0.03, 0.65);
  let N = normalize(basis * (geomN + grain * (0.015 + 0.07 * rime) * fm.c.x));
  let ior = 1.0 + 0.31 * fm.a.y;
  let F0 = pow((ior - 1.0) / (ior + 1.0), 2.0);
  let fresnel = F0 + (1.0 - F0) * pow(1.0 - max(dot(N, -rd), 0.0), 5.0);
  let insideWorld = normalize(refract(rd, N, 1.0 / ior));
  let inside = invB * insideWorld;
  let innerStart = q - geomN * 0.004;
  var travel = 0.006;
  for (var j = 0u; j < 28u; j++) {
    if (travel > 3.2) { break; }
    let d = orbDist(innerStart + inside * travel);
    if (d > 0.001) { break; }
    travel += max(-d * 0.72, 0.012);
  }
  let exitQ = innerStart + inside * travel;
  let exitN = normalize(basis * orbNormal(exitQ));
  var outWorld = refract(insideWorld, -exitN, ior);
  let tir = dot(outWorld, outWorld) < 0.01;
  if (tir) { outWorld = reflect(insideWorld, -exitN); }
  let outDir = normalize(outWorld);
  let worldExit = centre + basis * (exitQ * radius);
  var through = select(sampleBgLin(simToScreenUv(worldExit + outDir * max(tGnd - depth, 0.14))), iceEnvironment(outDir, rough) * 0.72, tir);
  let worldPath = max(travel, 0.0) * radius;
  let absorption = exp(-vec3<f32>(5.0, 1.4, 0.50) * worldPath * fm.a.x * 1.45);
  var col = through * absorption;
  let nIn = vnoise3(detailRotation(mix(innerStart, exitQ, 0.5)) * 4.5 + vec3<f32>(6.3, 12.1, 4.7));
  let cloud = pow(smoothstep(-0.02, 0.38, nIn.x + nIn.y * 0.45), 2.0) * worldPath * 4.5 * fm.a.z;
  let scatterCol = vec3<f32>(0.58, 0.76, 0.90) * (0.40 + r.b.y * 0.65);
  col = mix(col, scatterCol, 1.0 - exp(-cloud));
  let refl = iceEnvironment(reflect(rd, N), rough);
  col = mix(col, refl, fresnel);
  let keyDir = normalize(r.c.xyz);
  let lighting = 0.38 + 0.62 * max(dot(N, keyDir), 0.0);
  col = mix(col, vec3<f32>(0.74, 0.84, 0.90) * lighting, rime * 0.62);
  let hv = normalize(keyDir - rd);
  col += vec3<f32>(1.25, 1.38, 1.52) * pow(max(dot(N, hv), 0.0), mix(380.0, 28.0, rough)) * 0.36;
  let rCore = clamp(length(q * vec3<f32>(0.85, 1.0, 1.0)) / 1.05, 0.0, 1.0);
  let ndvOrb = max(dot(N, -rd), 0.0);
  let coldCenter = pow(max(0.0, 1.0 - rCore * 0.72), 2.1) * (0.45 + 0.55 * pow(ndvOrb, 1.15));
  let rimCobalt = pow(1.0 - ndvOrb, 2.2);
  col = mix(col, col * vec3<f32>(0.32, 0.78, 1.38) + vec3<f32>(0.02, 0.08, 0.28), 0.58);
  col += vec3<f32>(0.10, 0.36, 1.15) * rimCobalt * 0.85;
  col += vec3<f32>(1.45, 1.85, 2.10) * coldCenter * (0.85 + fm.b.z * 0.9);
  return vec4<f32>(col, depth);
}

fn raySegFrost(ro: vec3<f32>, rd: vec3<f32>, a: vec3<f32>, b: vec3<f32>) -> vec3<f32> {
  let ba = b - a;
  let oa = ro - a;
  let d1 = dot(rd, rd);
  let d2 = dot(ba, ba);
  let r12 = dot(rd, ba);
  let denom = max(d1 * d2 - r12 * r12, 1e-6);
  let s = clamp((d1 * dot(ba, oa) - r12 * dot(rd, oa)) / denom, 0.0, 1.0);
  let t = max(0.0, dot(a + ba * s - ro, rd));
  return vec3<f32>(length((ro + rd * t) - (a + ba * s)), s, t);
}

@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> IceOut {
  var out: IceOut;
  let uv = fc.xy * r.full.zw;
  let ray = pixelRayRes(fc.xy, r.full.zw);
  let ro = ray.ro; let rd = ray.rd;
  let gndY = max(0.0, -r.wMap.y / r.wMap.w);
  var tGnd = 10000.0;
  if (rd.y < -1e-4) {
    let tg = (gndY - ro.y) / rd.y;
    if (tg > 0.0 && tg < 10000.0) { tGnd = tg; }
  }
  var bestCol = vec3<f32>(0.0);
  var bestAlpha = 0.0;
  var bestT = tGnd;

  if (fm.c.z > 0.5) {
    let nUnits = min(6u, u32(sc.counts.z));
    // Contained crisp crystalline ground frost rime right underneath each Ice Coffin base!
    if (tGnd < 9999.0 && nUnits > 0u) {
      let gPos = ro + rd * tGnd;
      for (var ui = 0u; ui < nUnits; ui++) {
        let pr = sc.unitPos[ui];
        let st = sc.unitSt[ui];
        if (st.z > 0.05 && pr.w > 0.002) {
          let rel = gPos.xz - pr.xz;
          let rBase = pr.w * (1.16 * st.z);
          let rG = length(rel);
          if (rG < rBase) {
            let ang = atan2(rel.y, rel.x);
            let star = 0.80 + 0.20 * sin(ang * 6.0 + pr.x * 11.0) + 0.10 * cos(ang * 12.0 - pr.z * 7.0);
            let rn = rG / max(rBase * star, 0.004);
            let ring = (1.0 - smoothstep(0.50, 1.0, rn)) * st.z;
            let nsG = vnoise3(vec3<f32>(gPos.x * 42.0, 1.3, gPos.z * 42.0));
            let frostA = clamp(ring * (0.34 + 0.28 * smoothstep(-0.2, 0.35, nsG.x)), 0.0, 0.48);
            let frostCol = mix(vec3<f32>(0.30, 0.72, 1.15), vec3<f32>(0.92, 1.08, 1.25), smoothstep(0.90, 0.25, rn));
            bestCol = mix(bestCol, frostCol, frostA);
            bestAlpha = max(bestAlpha, frostA);
          }
        }
      }
    }

    for (var ui = 0u; ui < nUnits; ui++) {
      let hu = marchUnitIce(ro, rd, sc.unitPos[ui], sc.unitSt[ui], bestT, uv);
      if (hu.a > 0.0 && hu.a < bestT) { bestT = hu.a; bestCol = hu.rgb; bestAlpha = 1.0; }
    }

    let nProj = min(6u, u32(sc.counts.x));
    for (var k = 0u; k < nProj; k++) {
      let inf = sc.projInf[k];
      let inj = sc.projVel[k].w;
      if (inj <= 0.05) { continue; }
      let pr = sc.projPos[k];
      if (inf.x > 3.5) {
        // Frost Orb: raymarched Snell-refracted crystalline sphere!
        let ho = marchFrostOrb(ro, rd, pr.xyz, max(pr.w, 0.018), sc.projVel[k].xyz, inf.y, bestT, tGnd);
        if (ho.a > 0.0 && ho.a < bestT) { bestT = ho.a; bestCol = ho.rgb; bestAlpha = 1.0; }
      } else if (inf.x > 0.5 && inf.x < 1.5) {
        // Ice Coffin: growing 3D faceted crystalline ice lance!
        let hc = marchCoffinProj(ro, rd, pr.xyz, max(pr.w, 0.011), sc.projVel[k].xyz, inf.w, inf.y, bestT, uv);
        if (hc.a > 0.0 && hc.a < bestT) { bestT = hc.a; bestCol = hc.rgb; bestAlpha = 1.0; }
      }
    }

    // Shatterbloom Channeled Cryogenic Frost Beams (up to 2 simultaneous!)
    let nBeams = min(2u, u32(sc.counts.y));
    for (var b = 0u; b < nBeams; b++) {
      let inj = sc.beamA[b].w;
      if (inj <= 0.04) { continue; }
      let aPt = sc.beamA[b].xyz;
      let bPt = sc.beamB[b].xyz;
      let ab = bPt - aPt;
      let abLen = length(ab);
      if (abLen <= 0.015) { continue; }
      let bDir = ab / abLen;
      let exitEnd = bPt + bDir * 0.145;
      let gain = clamp(inj, 0.0, 1.4);

      let seg = raySegFrost(ro, rd, aPt, bPt);
      let pClosest = ro + rd * seg.z;
      let ns = vnoise3(detailRotation(pClosest * 46.0 - bDir * p.time * 28.0) + vec3<f32>(0.0, 2.3, 5.1));
      let ripple = 0.78 + 0.22 * sin(seg.y * 34.0 - p.time * 36.0 + ns.x * 3.0);
      let dWob = max(0.0, seg.x - (ns.x * 0.5 + ns.y * 0.5) * 0.0045 * (0.4 + 0.6 * seg.y));
      let wCore = (0.0052 + 0.0022 * seg.y) * ripple;
      let wSheath = (0.0165 + 0.011 * seg.y) * (0.85 + 0.35 * abs(ns.z));
      let coreI = exp(-pow(dWob / wCore, 2.0)) * 1.65;
      let sheathI = exp(-pow(dWob / wSheath, 2.0)) * (0.65 + 0.35 * smoothstep(-0.2, 0.35, ns.y + ns.z * 0.5));

      let ex = raySegFrost(ro, rd, bPt, exitEnd);
      let pEx = ro + rd * ex.z;
      let nsE = vnoise3(detailRotation(pEx * 42.0 - bDir * p.time * 24.0) + vec3<f32>(7.1, 1.4, 3.2));
      let exFade = (1.0 - smoothstep(0.45, 1.0, ex.y)) * (0.72 + 0.28 * smoothstep(-0.2, 0.3, nsE.x + nsE.y * 0.5));
      let dEx = max(0.0, ex.x - nsE.z * 0.006 * ex.y);
      let exCore = exp(-pow(dEx / (0.0070 + 0.005 * ex.y), 2.0)) * exFade * 1.45;
      let exSheath = exp(-pow(dEx / (0.018 + 0.022 * ex.y), 2.0)) * exFade * 0.95;

      let daRay = length((ro + rd * max(0.0, dot(aPt - ro, rd))) - aPt);
      let dbRay = length((ro + rd * max(0.0, dot(bPt - ro, rd))) - bPt);
      let muzFl = exp(-pow(daRay / 0.015, 2.0)) * 0.78 + exp(-pow(daRay / 0.030, 2.0)) * 0.32;
      let impFl = exp(-pow(dbRay / (0.015 + 0.004 * sin(p.time * 32.0)), 2.0)) * 1.15 + exp(-pow(dbRay / 0.038, 2.0)) * 0.52 * (0.65 + 0.35 * smoothstep(-0.2, 0.3, ns.x));

      let whiteEnergy = (coreI + exCore + impFl * 0.85 + muzFl * 0.55) * gain;
      let cyanEnergy  = (sheathI + exSheath + impFl * 0.95 + muzFl * 0.65) * gain;
      let beamCol = vec3<f32>(1.35, 1.62, 1.88) * whiteEnergy + vec3<f32>(0.16, 0.68, 1.42) * cyanEnergy;
      let beamA = clamp(whiteEnergy * 0.82 + cyanEnergy * 0.58, 0.0, 0.98);
      if (beamA > 0.01) {
        bestCol = bestCol * (1.0 - beamA) + beamCol;
        bestAlpha = clamp(bestAlpha + beamA * (1.0 - bestAlpha), 0.0, 1.0);
        bestT = min(bestT, min(seg.z, ex.z));
      }
    }
  }

  out.col = vec4<f32>(bestCol, bestAlpha);
  out.depth = vec4<f32>(min(bestT, 10000.0), 0.0, 0.0, 0.0);
  return out;
}`;

const SH_VOLUME = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var scl: texture_3d<f32>;
@group(1) @binding(1) var iceDepthTex: texture_2d<f32>;

@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> @location(0) vec4<f32> {
  let ray = pixelRayRes(fc.xy, r.res.zw);
  let ro = ray.ro; let rd = ray.rd;
  var hit = boxHit(ro, rd);
  let enter = max(hit.x, 0.0);
  if (hit.y <= enter || fm.c.w < 0.5) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }

  let gndY = max(0.0, -r.wMap.y / r.wMap.w);
  if (rd.y < -1e-4) {
    let tGnd = (gndY - ro.y) / rd.y;
    if (tGnd > enter) { hit.y = min(hit.y, tGnd); }
  }
  let uv = fc.xy * r.res.zw;
  let iceD = textureSampleLevel(iceDepthTex, linSamp, uv, 0.0).x;
  if (iceD > enter && iceD < hit.y) { hit.y = iceD + 0.015; }

  let baseStep = r.a.z * r.dom.w;
  let jitter = 0.35 + 0.3 * ign(fc.xy);
  var t = enter; var tr = 1.0; var col = vec3<f32>(0.0);
  for (var it = 0; it < 200; it++) {
    if (t >= hit.y || tr < 0.008) { break; }
    let probe = textureSampleLevel(scl, linSamp, (ro + rd * (t + baseStep * 0.5)) / r.dom.xyz, 0.0);
    if (probe.z + probe.w < 0.0025) { t += baseStep * 3.0; continue; }
    let ds = min(baseStep, hit.y - t);
    let pos = ro + rd * (t + jitter * ds);
    let n = vnoise3(detailRotation(pos * 28.0) + vec3<f32>(0.0, -p.time * 0.85, 2.3));
    let q = clamp((pos + n * r.d.z * 0.85 * r.dom.w) / r.dom.xyz, vec3<f32>(0.001), vec3<f32>(0.999));
    let uvw = pos / r.dom.xyz;
    let eXZ = (uvw.xz - vec2<f32>(0.5)) * 2.0;
    let fade = (1.0 - smoothstep(0.72, 0.98, length(eXZ))) * smoothstep(0.0, 0.08, 1.0 - uvw.y);
    let s = textureSampleLevel(scl, linSamp, q, 0.0) * fade;
    let isTrail = s.y;
    let lace = smoothstep(-0.08, 0.30, n.z + n.x * 0.52);
    let mist = max(s.z - 0.010, 0.0) * 1.25 * mix(1.0, lace, mix(r.d.z * 0.72, 0.88, isTrail));
    let powder = max(s.w - 0.008, 0.0) * (0.28 + 0.72 * smoothstep(-0.14, 0.24, n.y + n.x * 0.45));
    let sigma = mist * r.a.y + powder * 26.0;
    if (sigma > 0.006) {
      let illum = 0.48 + r.b.y * 0.50 + r.b.z;
      let ch = clamp(s.x, 0.0, 1.2);
      let cDeep = vec3<f32>(0.05,  0.24,  0.94);
      let cMid  = vec3<f32>(0.18,  0.62,  1.18);
      let cCyan = vec3<f32>(0.58,  0.96,  1.28);
      let cCore = vec3<f32>(1.32,  1.38,  1.44);
      var frostRamp = mix(cDeep, cMid, smoothstep(0.04, 0.30, ch));
      frostRamp = mix(frostRamp, cCyan, smoothstep(0.28, 0.60, ch));
      frostRamp = mix(frostRamp, cCore, smoothstep(0.58, 0.94, ch));
      let baseMist = mix(vec3<f32>(0.48, 0.80, 1.04), vec3<f32>(0.22, 0.56, 0.98), clamp(r.d.w * 0.75, 0.0, 0.72));
      let mistTint = mix(mix(baseMist, frostRamp, 0.45), frostRamp, isTrail);
      let selfGlow = mix(0.10, 0.14 + smoothstep(0.38, 1.0, ch) * 1.15, isTrail);
      let scat = mistTint * (mist * r.a.y * r.b.x + powder * 26.0) * (illum + selfGlow);
      let att = exp(-sigma * ds);
      let seg = (1.0 - att) / max(sigma, 1e-5);
      col += tr * scat * seg;
      tr *= att;
    }
    t += ds;
  }
  return vec4<f32>(col, tr);
}`;

const SH_COMPOSE = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var volTex: texture_2d<f32>;
@group(1) @binding(1) var histTex: texture_2d<f32>;
struct COut { @location(0) hdr: vec4<f32>, @location(1) hist: vec4<f32> };
@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> COut {
  var o: COut;
  let uv = fc.xy * r.res.zw; let px = r.res.zw;
  var v = textureSampleLevel(volTex, linSamp, uv, 0.0);
  if (r.d.y > 0.0) {
    let l = textureSampleLevel(volTex, linSamp, uv - vec2<f32>(px.x, 0.0), 0.0);
    let ri = textureSampleLevel(volTex, linSamp, uv + vec2<f32>(px.x, 0.0), 0.0);
    let d = textureSampleLevel(volTex, linSamp, uv - vec2<f32>(0.0, px.y), 0.0);
    let u = textureSampleLevel(volTex, linSamp, uv + vec2<f32>(0.0, px.y), 0.0);
    let lo = min(v, min(min(l, ri), min(d, u)));
    let hi = max(v, max(max(l, ri), max(d, u)));
    let old = textureSampleLevel(histTex, linSamp, uv, 0.0);
    let change = length(v.rgb - old.rgb) / max(0.18, length(v.rgb) + length(old.rgb)) + abs(v.a - old.a) * 3.0;
    let w = r.d.y * exp(-change * 8.0);
    v = mix(v, clamp(old, lo, hi), w);
  }
  o.hdr = v; o.hist = v;
  return o;
}`;

const SH_CRYSTALS_DRAW = RENDER_COMMON + ORB_GEO + /* wgsl */`
struct Particle { pos: vec4<f32>, vel: vec4<f32>, anchor: vec4<f32>, state: vec4<f32> };
@group(1) @binding(0) var<storage, read> parts: array<Particle>;
@group(1) @binding(1) var bgTex: texture_2d<f32>;
@group(1) @binding(2) var iceDepthTex: texture_2d<f32>;

struct CrystalVertex {
  @builtin(position) pos: vec4<f32>,
  @location(0) world: vec3<f32>,
  @location(1) normal: vec3<f32>,
  @location(2) life: f32,
  @location(3) size: f32,
  @location(4) seed: f32,
  @location(5) uv: vec2<f32>,
  @location(6) style: f32,
  @location(7) age: f32,
};

fn chipVertex(vertex: u32, seed: f32) -> vec3<f32> {
  let rnd = hash3(vec3<f32>(seed * 17.0 + 3.0, f32(vertex) * 13.0 + 7.0, 101.0));
  if (vertex == 10u) { return vec3<f32>(0.14, 1.45, -0.13); }
  if (vertex == 11u) { return vec3<f32>(-0.08, -1.05, 0.13); }
  let a = f32(vertex % 5u) * 1.25663706; let upper = vertex < 5u;
  let rad = 0.62 + 0.48 * rnd.x;
  return vec3<f32>(cos(a) * rad, select(-0.46, 0.42, upper) + (rnd.y - 0.5) * 0.28, sin(a) * rad);
}

@vertex fn vsMain(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> CrystalVertex {
  let q = parts[ii]; var o: CrystalVertex;
  o.life = q.vel.w; o.size = q.pos.w; o.seed = f32(ii); o.uv = vec2<f32>(0.0); o.style = 0.0; o.age = 0.0;
  if (q.vel.w <= 0.0 || fm.d.x < 0.5) {
    o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); o.world = vec3<f32>(0.0); o.normal = vec3<f32>(0.0, 1.0, 0.0);
    return o;
  }
  if (q.state.w > 2.5 && q.state.w < 3.5) {
    o.style = 3.0; o.age = max(0.0, p.time - q.state.y);
  } else if (q.state.w > 4.5) {
    o.style = select(1.0, 3.0, q.state.x > 0.25 && q.state.x < 0.75);
    o.age = max(0.0, p.time - q.state.y);
    if (q.state.x > 1.5) {
      o.style = 2.0;
      if (vi >= 6u) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); o.world = vec3<f32>(0.0); o.normal = vec3<f32>(0.0, 1.0, 0.0); return o; }
      let corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
      let cUv = corners[vi]; o.uv = cUv;
      let c0 = simToClip(q.pos.xyz);
      let c1 = simToClip(q.pos.xyz + q.vel.xyz * 0.024);
      let ndc0 = c0.xy / max(abs(c0.w), 1e-5);
      let ndc1 = c1.xy / max(abs(c1.w), 1e-5);
      let dvPx = (ndc1 - ndc0) * r.full.xy * 0.5;
      let spdPx = length(dvPx);
      let head = select(vec2<f32>(1.0, 0.0), dvPx / spdPx, spdPx > 0.001);
      let side = vec2<f32>(-head.y, head.x);
      let wPx = max(0.85, q.pos.w * 150.0);
      let extPx = wPx + min(spdPx * 0.22, 4.2);
      let offPx = head * cUv.y * extPx + side * cUv.x * wPx;
      o.world = q.pos.xyz; o.normal = vec3<f32>(0.0, 1.0, 0.0);
      o.pos = vec4<f32>((ndc0 + offPx * 2.0 * r.full.zw) * c0.w, c0.z, c0.w);
      return o;
    }
  }
  if (o.style > 2.5) {
    if (vi >= 6u) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); o.world = vec3<f32>(0.0); o.normal = vec3<f32>(0.0, 1.0, 0.0); return o; }
    let corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
    let cUv = corners[vi]; o.uv = cUv;
    let c0 = simToClip(q.pos.xyz);
    let ndc0 = c0.xy / max(abs(c0.w), 1e-5);
    let fadeScale = 0.70 + 0.30 * smoothstep(0.0, 0.18, q.vel.w);
    let pxR = clamp(q.pos.w * 880.0 * fadeScale, 2.8, 5.8);
    o.world = q.pos.xyz; o.normal = vec3<f32>(0.0, 1.0, 0.0);
    o.pos = vec4<f32>((ndc0 + cUv * pxR * 2.0 * r.full.zw) * c0.w, c0.z, c0.w);
    return o;
  }
  let face = vi / 3u; let corner = vi % 3u; var ids = vec3<u32>(0u);
  if (face < 5u) { ids = vec3<u32>(10u, (face + 1u) % 5u, face); }
  else if (face < 10u) { let j = face - 5u; ids = vec3<u32>(11u, 5u + j, 5u + (j + 1u) % 5u); }
  else { let j = (face - 10u) / 2u; let next = (j + 1u) % 5u; if (face % 2u == 0u) { ids = vec3<u32>(j, next, 5u + j); } else { ids = vec3<u32>(next, 5u + next, 5u + j); } }
  let seed = f32(ii); let r0 = hash3(vec3<f32>(seed * 19.0, 13.0, 97.0));
  var shape = vec3<f32>(1.0);
  if (ii % 5u == 0u) { shape = vec3<f32>(0.42, 1.65, 0.34); }
  else if (ii % 5u == 1u) { shape = vec3<f32>(1.30, 0.65, 0.22); }
  let v0 = chipVertex(ids.x, seed) * shape;
  let v1 = chipVertex(ids.y, seed) * shape;
  let v2 = chipVertex(ids.z, seed) * shape;
  let local = select(select(v0, v1, corner == 1u), v2, corner == 2u);
  let normal = normalize(cross(v1 - v0, v2 - v0));
  var angle = seed * 2.39996 + p.time * 1.8;
  if (q.state.w > 4.5) { angle = (p.time - q.state.y) * (4.5 + r0.z * 11.0) * select(-1.0, 1.0, r0.y > 0.5); }
  let ax = normalize(r0 * 2.0 - 1.0 + vec3<f32>(0.001));
  let c = cos(angle); let s = sin(angle); let t = 1.0 - c; let u = ax;
  let rot = mat3x3<f32>(
    vec3<f32>(t * u.x * u.x + c, t * u.x * u.y + s * u.z, t * u.x * u.z - s * u.y),
    vec3<f32>(t * u.x * u.y - s * u.z, t * u.y * u.y + c, t * u.y * u.z + s * u.x),
    vec3<f32>(t * u.x * u.z + s * u.y, t * u.y * u.z - s * u.x, t * u.z * u.z + c)
  );
  o.world = q.pos.xyz + (rot * local) * q.pos.w;
  o.normal = rot * normal;
  o.pos = simToClip(o.world);
  return o;
}

fn sdSeg2D(pt: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
  let pa = pt - a; let ba = b - a;
  return length(pa - ba * clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0));
}
fn frostSnowflakeMask(uvIn: vec2<f32>, seed: f32, age: f32) -> vec2<f32> {
  let spinDir = select(-1.0, 1.0, fract(seed * 0.37) > 0.5);
  let ang0 = seed * 2.39996 + age * (1.15 + fract(seed * 0.19) * 1.4) * spinDir;
  let cs = cos(ang0); let sn = sin(ang0);
  let pRot = vec2<f32>(uvIn.x * cs - uvIn.y * sn, uvIn.x * sn + uvIn.y * cs);
  let rad = length(pRot);
  if (rad > 1.02) { return vec2<f32>(0.0); }
  let sector = 1.04719755;
  let a = atan2(pRot.y, pRot.x);
  let aFold = abs(a - sector * floor((a + sector * 0.5) / sector));
  let q = vec2<f32>(cos(aFold), sin(aFold)) * rad;
  var d = sdSeg2D(q, vec2<f32>(0.0, 0.0), vec2<f32>(0.84, 0.0)) - 0.035;
  let bDir = vec2<f32>(0.5, 0.8660254);
  d = min(d, sdSeg2D(q, vec2<f32>(0.34, 0.0), vec2<f32>(0.34, 0.0) + bDir * 0.28) - 0.026);
  d = min(d, sdSeg2D(q, vec2<f32>(0.58, 0.0), vec2<f32>(0.58, 0.0) + bDir * 0.18) - 0.022);
  d = min(d, max(q.x * 0.8660254 + q.y * 0.5, q.y) - 0.14);
  d = min(d, length(q - vec2<f32>(0.82, 0.0)) - 0.042);
  let crisp = 1.0 - smoothstep(-0.015, 0.042, d);
  let halo = exp(-max(d, 0.0) * 12.0) * (1.0 - smoothstep(0.48, 0.94, rad)) * 0.20;
  return vec2<f32>(crisp, halo);
}

@fragment fn fsMain(i: CrystalVertex) -> @location(0) vec4<f32> {
  if (i.life <= 0.0) { discard; }
  let uv = i.pos.xy * r.full.zw;
  let ray = pixelRayRes(i.pos.xy, r.full.zw);
  let dist = distance(i.world, ray.ro);
  let iceD = textureSampleLevel(iceDepthTex, linSamp, uv, 0.0).x;
  if (dist > iceD + i.size * 3.5) { discard; }
  if (i.style > 2.5) {
    let sf = frostSnowflakeMask(i.uv, i.seed, i.age);
    let shapeA = clamp(sf.x + sf.y, 0.0, 1.0);
    if (shapeA < 0.02) { discard; }
    let coolT = smoothstep(0.06, 0.42, i.age);
    let edgeCol = mix(vec3<f32>(0.34, 0.80, 1.30), vec3<f32>(0.12, 0.44, 1.18), coolT);
    let coreCol = mix(vec3<f32>(1.10, 1.36, 1.56), vec3<f32>(0.42, 0.90, 1.38), coolT);
    let sparkle = 0.88 + 0.24 * sin(i.age * 14.0 + i.seed * 5.7);
    let col = mix(edgeCol, coreCol, sf.x) * sparkle;
    let lifeFade = pow(smoothstep(0.0, 0.20, i.life), 1.20) * smoothstep(0.0, 0.022, i.age);
    let alpha = shapeA * lifeFade * 0.82;
    return vec4<f32>(col * alpha, alpha);
  }
  if (i.style > 1.5) {
    let alpha = smoothstep(0.0, 0.22, i.life) * exp(-i.uv.x * i.uv.x * 3.8) * pow(max(0.0, 1.0 - abs(i.uv.y)), 0.70) * 0.42;
    let col = vec3<f32>(0.62, 0.86, 1.0) * (0.75 + 0.35 * fm.b.w);
    return vec4<f32>(col * alpha, alpha);
  }
  let rd = ray.rd;
  var N = normalize(i.normal);
  if (dot(N, rd) > 0.0) { N = -N; }
  let fresnel = 0.04 + 0.96 * pow(1.0 - max(dot(N, -rd), 0.0), 4.2);
  let off = vec2<f32>(N.x, -N.y) * i.size * 1.4;
  let through = select(vec3<f32>(0.04, 0.08, 0.14), srgbToLin(textureSampleLevel(bgTex, linSamp, clamp(uv + off, vec2<f32>(0.001), vec2<f32>(0.999)), 0.0).rgb), r.d.x > 0.5);
  let refl = iceEnvironment(reflect(rd, N), 0.06);
  let keyDir = normalize(r.c.xyz);
  let hv = normalize(keyDir - rd);
  let shine = pow(max(dot(N, hv), 0.0), 120.0) * (0.65 + fm.b.w * 0.95);
  var col = mix(through * vec3<f32>(0.76, 0.92, 1.0), refl, fresnel) + vec3<f32>(1.5, 1.65, 1.85) * shine;
  col = mix(col, vec3<f32>(0.52, 0.76, 0.92), select(0.18, 0.12, i.style > 0.5));
  if (i.style > 0.5) { col += vec3<f32>(0.24, 0.52, 0.72) * 0.35 * exp(-i.age * 2.0); }
  let alpha = smoothstep(0.0, 0.24, i.life) * 0.94;
  return vec4<f32>(col * alpha, alpha);
}`;

const SH_BLOOM_DOWN = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var srcIce: texture_2d<f32>;
@group(1) @binding(1) var srcCrys: texture_2d<f32>;
@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> @location(0) vec4<f32> {
  let dim = vec2<f32>(textureDimensions(srcIce));
  let uv = fc.xy * 4.0 * r.full.zw;
  let px = 1.0 / dim;
  var c = vec3<f32>(0.0);
  let offs = array<vec2<f32>, 4>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, 1.0));
  for (var k = 0u; k < 4u; k++) {
    let q = uv + px * offs[k];
    let ic = textureSampleLevel(srcIce, linSamp, q, 0.0);
    let cr = textureSampleLevel(srcCrys, linSamp, q, 0.0);
    c += ic.rgb * ic.a + cr.rgb;
  }
  c *= 0.25 * r.a.x;
  let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let k = max(l - r.b.w, 0.0) / max(l, 1e-4);
  return vec4<f32>(c * k, 1.0);
}`;

const SH_BLUR2D = RENDER_COMMON + /* wgsl */`
override AXIS: u32 = 0u;
@group(1) @binding(0) var src: texture_2d<f32>;
@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> @location(0) vec4<f32> {
  let dim = vec2<f32>(textureDimensions(src));
  let uv = fc.xy / dim;
  let dir = select(vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), AXIS == 1u) / dim;
  var w = array<f32, 5>(0.2270, 0.1945, 0.1216, 0.0540, 0.0162);
  var c = textureSampleLevel(src, linSamp, uv, 0.0).rgb * w[0];
  for (var i = 1; i < 5; i++) {
    c += textureSampleLevel(src, linSamp, uv + dir * f32(i) * 1.5, 0.0).rgb * w[i];
    c += textureSampleLevel(src, linSamp, uv - dir * f32(i) * 1.5, 0.0).rgb * w[i];
  }
  return vec4<f32>(c, 1.0);
}`;

// Transparent premultiplied composite over live game canvas (#cv + any sibling WebGPU layers!)
const SH_FINAL = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var iceTex: texture_2d<f32>;
@group(1) @binding(1) var volHdr: texture_2d<f32>;
@group(1) @binding(2) var crysTex: texture_2d<f32>;
@group(1) @binding(3) var bloomA: texture_2d<f32>;

fn aces(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51; let b = 0.03; let c = 2.43; let d = 0.59; let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}
fn toSrgb(c: vec3<f32>) -> vec3<f32> {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3<f32>(0.0031308));
}
@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> @location(0) vec4<f32> {
  let uv = fc.xy * r.full.zw;
  let ice = textureSampleLevel(iceTex, linSamp, uv, 0.0);
  let vol = textureSampleLevel(volHdr, linSamp, uv, 0.0);
  let crys = textureSampleLevel(crysTex, linSamp, uv, 0.0);
  let bl = textureSampleLevel(bloomA, linSamp, uv, 0.0).rgb * r.a.w;

  let iceA = clamp(ice.a, 0.0, 1.0);
  let tr = clamp(vol.a, 0.0, 1.0);
  let mistA = clamp((1.0 - tr) * sc.cfg.z, 0.0, 0.90);
  let crysA = clamp(crys.a, 0.0, 1.0);
  let blSrgb = toSrgb(aces(bl)) * 0.85;
  let blA = clamp(max(blSrgb.r, max(blSrgb.g, blSrgb.b)) * 0.65, 0.0, 0.45);
  let totalA = clamp(iceA + mistA * (1.0 - iceA) + crysA * (1.0 - iceA) + blA * 0.45, 0.0, 1.0);
  if (totalA < 0.003) { return vec4<f32>(0.0); }

  // Premultiplied sRGB layer-over-layer composite matching poe2_frostweaver_webgpu_lab.html 1:1 (vivid icy-white -> cyan -> cobalt, zero grey desaturation!)
  var premul = toSrgb(aces(ice.rgb * r.a.x)) * iceA;
  var a = iceA;
  let mistSrgb = toSrgb(aces(vol.rgb * r.a.x));
  premul = premul * (1.0 - mistA) + mistSrgb;
  a = a + mistA * (1.0 - a);
  let crysSrgb = toSrgb(aces(crys.rgb * r.a.x));
  premul = premul * (1.0 - crysA) + crysSrgb;
  a = a + crysA * (1.0 - a);
  premul = clamp(premul + blSrgb * 0.85, vec3<f32>(0.0), vec3<f32>(1.0));
  a = clamp(max(a, blA), 0.0, 1.0);
  return vec4<f32>(premul, a);
}`;

// ---------- Tuned v24 Frostweaver Parameters ----------
const S = {
  timeScale: 1.0,
  iceOpacity: 0.44, refraction: 1.05, cloudiness: 0.36, cracks: 0.78,
  iceRoughness: 0.045, surfaceRime: 0.38, surfaceDetail: 1.08, bubbles: 0.68,
  iceGlow: 0.28, iceTint: 0.44, sparkle: 1.25,
  mistAmount: 0.62, mistLife: 0.20, wakeWidth: 0.66, swirl: 0.62, settling: 0.0,
  turbulence: 0.46, turbScale: 7.4, vorticity: 1.20, velDamp: 0.64,
  smokeDensity: 7.4, albedo: 0.96, smokeDetail: 0.92, mistAlphaMul: 0.56,
  shatterSpeed: 1.55, impactDust: 0.22, impactMist: 0.24, crystalRate: 1.35, shardSize: 1.0,
  showCore: 1, showMist: 1, showCrystals: 1, unitCollide: 1,
  exposure: 1.06, bloom: 0.055, bloomThreshold: 1.40, keyIntensity: 0.76, ambient: 0.12, temporal: 0.06,
};

const EMBER_COUNT = 2048;
const ORB_DIMS = [96, 64, 64];
const KEY_DIR = [-0.54, 0.73, -0.42];
const pData = new Float32Array(28);
const scData = new Float32Array(216);
const fmData = new Float32Array(16);
const rData = new Float32Array(64);

let device = null, ctx = null, format = null, sampler = null, canvasEl = null;
let pBuf = null, scBuf = null, fmBuf = null, rBuf = null, orbShapeTex = null;
let g0Sim = null, g0Render = null, g0SimLayout = null, g0RenderLayout = null;
let pipes = {}, sim = null, rt = null, volumeBG = null, iceBG = null, crysBG = null, bgReady = false;
let gridDims = [112, 52, 112], pressureIters = 10, renderScale = 0.65, maxDpr = 1.5, stepCells = 0.95, perfTier = 'balanced';
let frame = 0, simTime = 0, simAcc = 0, histFrames = 0;
let ready = false, booting = false, failed = false, initError = null;
let userEnabled = typeof navigator !== 'undefined' && !!navigator.gpu;
if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('webgpuFrost') === '0') userEnabled = false;

let wOrigin = [2.0, -0.04, 2.0], wScale = 9.0;

const PERF_PRESETS = {
  fast:     { dims: [88, 40, 88],   iters: 6,  scale: 0.55, dpr: 1.4, step: 1.10 },
  balanced: { dims: [112, 52, 112], iters: 10, scale: 0.65, dpr: 1.5, step: 0.95 },
  ultra:    { dims: [136, 64, 136], iters: 12, scale: 0.78, dpr: 1.8, step: 0.80 },
};

function setPerfTier(tier, rebuild = true) {
  const cfg = PERF_PRESETS[tier] || PERF_PRESETS.fast;
  perfTier = tier in PERF_PRESETS ? tier : 'fast';
  gridDims = cfg.dims.slice();
  pressureIters = cfg.iters; renderScale = cfg.scale; maxDpr = cfg.dpr; stepCells = cfg.step;
  if (rebuild && device) { buildSim(); resize(); histFrames = 0; }
}

function worldToSim(w) { return [(w[0] - wOrigin[0]) / wScale, (w[1] - wOrigin[1]) / wScale, (w[2] - wOrigin[2]) / wScale]; }
function domainSize() { const [X, Y, Z] = sim ? sim.dims : gridDims; return [1.0, Y / X, Z / X]; }

function shader(code, label) {
  const m = device.createShaderModule({ code, label });
  m.getCompilationInfo().then(info => {
    for (const msg of info.messages) if (msg.type === 'error') console.error('[FW_FROST]', label, msg.lineNum, msg.message);
  });
  return m;
}
function bg(pl, entries) {
  return device.createBindGroup({
    layout: pl.g1,
    entries: entries.map((e, i) => ({ binding: i, resource: e instanceof GPUBuffer ? { buffer: e } : (e.createView ? e.createView() : e) })),
  });
}

function buildPipelines() {
  const C = GPUShaderStage.COMPUTE, VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  const L = k => {
    switch (k) {
      case 't3': return { texture: { viewDimension: '3d' } };
      case 't2': return { texture: { viewDimension: '2d' } };
      case 't3u': return { texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } };
      case 's3': return { storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } };
      case 's3r': return { storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '3d' } };
      case 's3rw': return { storageTexture: { access: 'read-write', format: 'r32float', viewDimension: '3d' } };
      case 'buf': return { buffer: { type: 'storage' } };
      case 'bufr': return { buffer: { type: 'read-only-storage' } };
    }
  };
  const mkL = (kinds, vis) => device.createBindGroupLayout({ entries: kinds.map((k, i) => Object.assign({ binding: i, visibility: vis }, L(k))) });
  g0SimLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: C, buffer: { type: 'uniform' } },
    { binding: 1, visibility: C, sampler: {} },
    { binding: 2, visibility: C, buffer: { type: 'uniform' } },
    { binding: 3, visibility: C, buffer: { type: 'uniform' } },
  ]});
  g0RenderLayout = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: VF, buffer: { type: 'uniform' } },
    { binding: 1, visibility: VF, sampler: {} },
    { binding: 2, visibility: VF, buffer: { type: 'uniform' } },
    { binding: 3, visibility: VF, buffer: { type: 'uniform' } },
    { binding: 4, visibility: VF, buffer: { type: 'uniform' } },
  ]});
  g0Sim = device.createBindGroup({
    layout: g0SimLayout,
    entries: [
      { binding: 0, resource: { buffer: pBuf } },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: scBuf } },
      { binding: 3, resource: { buffer: fmBuf } },
    ],
  });
  g0Render = device.createBindGroup({
    layout: g0RenderLayout,
    entries: [
      { binding: 0, resource: { buffer: rBuf } },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: pBuf } },
      { binding: 3, resource: { buffer: scBuf } },
      { binding: 4, resource: { buffer: fmBuf } },
    ],
  });
  const cp = (code, label, kinds, constants) => {
    const g1 = mkL(kinds, C);
    const pipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [g0SimLayout, g1] }),
      compute: { module: shader(code, label), entryPoint: 'main', constants },
    });
    return { pipe, g1 };
  };
  const rp = (code, label, kinds, targets, constants, vs = 'vsFull') => {
    const g1 = mkL(kinds, VF), m = shader(code, label);
    const pipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [g0RenderLayout, g1] }),
      vertex: { module: m, entryPoint: vs },
      fragment: { module: m, entryPoint: 'fsMain', targets, constants },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    return { pipe, g1 };
  };
  const hdr = [{ format: 'rgba16float' }];
  const iceTargets = [{ format: 'rgba16float' }, { format: 'rgba16float' }];
  const compTargets = [{ format: 'rgba16float' }, { format: 'rgba16float' }];
  const crysTargets = [{
    format: 'rgba16float',
    blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } },
  }];
  pipes = {
    advFwd: cp(SH_ADVECT_FWD, 'fw_advFwd', ['t3', 't3', 's3', 's3']),
    advBwd: cp(SH_ADVECT_BWD, 'fw_advBwd', ['t3', 't3', 't3', 't3', 's3', 's3']),
    curl: cp(SH_CURL, 'fw_curl', ['t3', 's3']),
    forces: cp(SH_FROST_FORCES, 'fw_forces', ['t3', 't3', 't3', 's3', 's3']),
    applyForces: cp(SH_APPLY_FORCES, 'fw_applyForces', ['t3', 't3', 's3']),
    div: cp(SH_DIVERGENCE, 'fw_div', ['t3', 's3r']),
    pressureR: cp(SH_PRESSURE, 'fw_prsR', ['s3rw', 't3u'], { PARITY: 0 }),
    pressureB: cp(SH_PRESSURE, 'fw_prsB', ['s3rw', 't3u'], { PARITY: 1 }),
    project: cp(SH_PROJECT, 'fw_project', ['t3', 't3u', 's3']),
    orbShape: cp(SH_ORB_SHAPE, 'fw_orbShape', ['s3']),
    crystals: cp(SH_CRYSTALS, 'fw_crystals', ['t3', 'buf']),
    ice: rp(SH_ICE, 'fw_ice', ['t2', 't3'], iceTargets),
    volume: rp(SH_VOLUME, 'fw_volume', ['t3', 't2'], hdr),
    compose: rp(SH_COMPOSE, 'fw_compose', ['t2', 't2'], compTargets),
    crystalsDraw: rp(SH_CRYSTALS_DRAW, 'fw_crysDraw', ['bufr', 't2', 't2'], crysTargets, undefined, 'vsMain'),
    bloomDown: rp(SH_BLOOM_DOWN, 'fw_bloomDown', ['t2', 't2'], hdr),
    blurH: rp(SH_BLUR2D, 'fw_blurH', ['t2'], hdr, { AXIS: 0 }),
    blurV: rp(SH_BLUR2D, 'fw_blurV', ['t2'], hdr, { AXIS: 1 }),
    final: rp(SH_FINAL, 'fw_final', ['t2', 't2', 't2', 't2'], [{ format }]),
  };
}

function buildOrbShape() {
  if (orbShapeTex) orbShapeTex.destroy();
  orbShapeTex = device.createTexture({
    size: ORB_DIMS, dimension: '3d', format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipes.orbShape.pipe);
  pass.setBindGroup(0, g0Sim);
  pass.setBindGroup(1, bg(pipes.orbShape, [orbShapeTex]));
  pass.dispatchWorkgroups(Math.ceil(ORB_DIMS[0] / 8), Math.ceil(ORB_DIMS[1] / 8), Math.ceil(ORB_DIMS[2] / 4));
  pass.end();
  device.queue.submit([enc.finish()]);
}

function buildSim() {
  if (!device) return;
  if (sim) { for (const t of sim.all) t.destroy(); sim.parts.destroy(); }
  const [X, Y, Z] = gridDims, velDims = [X + 1, Y + 1, Z + 1];
  const s = { dims: [X, Y, Z], velDims, all: [] };
  const add = (sz, f) => {
    const t = device.createTexture({ size: sz, dimension: '3d', format: f, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
    s.all.push(t); return t;
  };
  s.vel0 = add(velDims, 'rgba16float'); s.vel1 = add(velDims, 'rgba16float'); s.velT = add(velDims, 'rgba16float');
  s.scl0 = add([X, Y, Z], 'rgba16float'); s.scl1 = add([X, Y, Z], 'rgba16float'); s.sclT = add([X, Y, Z], 'rgba16float');
  s.forceV = add([X, Y, Z], 'rgba16float'); s.curl = add([X, Y, Z], 'rgba16float');
  s.div = add([X, Y, Z], 'r32float'); s.p0 = add([X, Y, Z], 'r32float');
  s.parts = device.createBuffer({ size: EMBER_COUNT * 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  s.bg = {
    advFwd: bg(pipes.advFwd, [s.vel0, s.scl0, s.velT, s.sclT]),
    advBwd: bg(pipes.advBwd, [s.vel0, s.scl0, s.velT, s.sclT, s.vel1, s.scl1]),
    curl: bg(pipes.curl, [s.vel1, s.curl]),
    forces: bg(pipes.forces, [s.vel1, s.scl1, s.curl, s.forceV, s.scl0]),
    applyForces: bg(pipes.applyForces, [s.vel1, s.forceV, s.vel0]),
    div: bg(pipes.div, [s.vel0, s.div]),
    pressureR: bg(pipes.pressureR, [s.p0, s.div]),
    pressureB: bg(pipes.pressureB, [s.p0, s.div]),
    project: bg(pipes.project, [s.vel0, s.p0, s.vel1]),
    crystals: bg(pipes.crystals, [s.vel0, s.parts]),
  };
  s.wg = [Math.ceil(X / 8), Math.ceil(Y / 8), Math.ceil(Z / 4)];
  s.wgVel = [Math.ceil((X + 1) / 8), Math.ceil((Y + 1) / 8), Math.ceil((Z + 1) / 4)];
  sim = s; frame = 0; simTime = 0; simAcc = 0; histFrames = 0;
  linkBindGroups();
}

function resize() {
  if (!device || !canvasEl) return;
  const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
  const cw = Math.max(64, Math.floor(canvasEl.clientWidth * dpr));
  const ch = Math.max(64, Math.floor(canvasEl.clientHeight * dpr));
  const w = Math.max(64, Math.floor(cw * renderScale));
  const h = Math.max(64, Math.floor(ch * renderScale));
  if (rt && rt.w === w && rt.h === h && rt.cw === cw && rt.ch === ch) return;
  if (rt) for (const t of rt.all) t.destroy();
  canvasEl.width = cw; canvasEl.height = ch;
  const r = { w, h, cw, ch, all: [] };
  const mk = (ww, hh, f, extra = 0) => {
    const t = device.createTexture({ size: [ww, hh], format: f, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | extra });
    r.all.push(t); return t;
  };
  r.iceCol = mk(cw, ch, 'rgba16float');
  r.iceDepth = mk(cw, ch, 'rgba16float');
  r.crysCol = mk(cw, ch, 'rgba16float');
  r.vol = mk(w, h, 'rgba16float');
  r.hdr = mk(w, h, 'rgba16float');
  r.histA = mk(w, h, 'rgba16float');
  r.histB = mk(w, h, 'rgba16float');
  r.bgTex = mk(cw, ch, 'rgba8unorm', GPUTextureUsage.COPY_DST);
  const w4 = Math.max(1, cw >> 2), h4 = Math.max(1, ch >> 2);
  r.bA = mk(w4, h4, 'rgba16float');
  r.bB = mk(w4, h4, 'rgba16float');
  bgReady = false; histFrames = 0;
  r.bg = {
    composeA: bg(pipes.compose, [r.vol, r.histA]),
    composeB: bg(pipes.compose, [r.vol, r.histB]),
    bloomDown: bg(pipes.bloomDown, [r.iceCol, r.crysCol]),
    blurH: bg(pipes.blurH, [r.bA]),
    blurV: bg(pipes.blurV, [r.bB]),
    final: bg(pipes.final, [r.iceCol, r.hdr, r.crysCol, r.bA]),
  };
  rt = r; linkBindGroups();
}

function linkBindGroups() {
  if (!sim || !rt || !orbShapeTex) return;
  iceBG = bg(pipes.ice, [rt.bgTex, orbShapeTex]);
  volumeBG = bg(pipes.volume, [sim.scl0, rt.iceDepth]);
  crysBG = bg(pipes.crystalsDraw, [sim.parts, rt.bgTex, rt.iceDepth]);
}

function captureBackground(glCanvas) {
  if (!device || !rt || !glCanvas || glCanvas.width < 16 || glCanvas.height < 16) return;
  try {
    if (rt.bgTex.width !== glCanvas.width || rt.bgTex.height !== glCanvas.height) {
      rt.bgTex.destroy();
      const idx = rt.all.indexOf(rt.bgTex);
      rt.bgTex = device.createTexture({ size: [glCanvas.width, glCanvas.height], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST });
      if (idx >= 0) rt.all[idx] = rt.bgTex; else rt.all.push(rt.bgTex);
      linkBindGroups();
    }
    device.queue.copyExternalImageToTexture({ source: glCanvas, flipY: false }, { texture: rt.bgTex }, [glCanvas.width, glCanvas.height]);
    bgReady = true;
  } catch (e) { bgReady = false; }
}

function ensureOverlayCanvas() {
  if (canvasEl && canvasEl.isConnected) return canvasEl;
  const glCv = document.getElementById('cv');
  if (!glCv || !glCv.parentElement) return null;
  let el = document.getElementById('fwFrostCv');
  if (!el) {
    el = document.createElement('canvas');
    el.id = 'fwFrostCv';
    el.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none;z-index:2';
    const shCv = document.getElementById('sh2FireCv');
    (shCv || glCv).insertAdjacentElement('afterend', el);
  }
  canvasEl = el;
  return el;
}

async function init(customCanvas) {
  if (ready) return true;
  if (booting) return false;
  const el = customCanvas || ensureOverlayCanvas();
  if (!el) return false;
  canvasEl = el;
  if (!navigator.gpu) { failed = true; initError = 'WebGPU not available'; return false; }
  booting = true;
  try {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }) || await navigator.gpu.requestAdapter();
    if (!adapter) { failed = true; initError = 'No WebGPU adapter'; booting = false; return false; }
    const ai = adapter.info || {};
    const gs = ((ai.vendor || '') + ' ' + (ai.architecture || '') + ' ' + (ai.description || '') + ' ' + (ai.device || '')).toLowerCase();
    const isMac = /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '') || gs.includes('apple');
    const isFlagship = /5090|4090|5080|4080|7900\s*xtx/i.test(gs);
    const lowGfx = typeof GFX !== 'undefined' && GFX === 'low';
    if (lowGfx || isMac) setPerfTier('fast', false);
    else if (isFlagship) setPerfTier('ultra', false);
    else setPerfTier('balanced', false);

    device = await adapter.requestDevice();
    device.onuncapturederror = ev => console.error('[FW_FROST]', ev.error && ev.error.message ? ev.error.message : ev.error);
    ctx = canvasEl.getContext('webgpu');
    format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: 'premultiplied' });
    sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' });

    pBuf = device.createBuffer({ size: pData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    scBuf = device.createBuffer({ size: scData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    fmBuf = device.createBuffer({ size: fmData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    rBuf = device.createBuffer({ size: rData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    buildPipelines();
    buildOrbShape();
    buildSim();
    resize();
    ready = true; booting = false;
    return true;
  } catch (err) {
    failed = true; booting = false; initError = err && err.message ? err.message : String(err);
    console.warn('[FW_FROST] init failed, using WebGL2 frost fallback:', initError);
    return false;
  }
}

/* ---- Live game state tracking ---- */
const activeBursts = [];  // { posW, dirW, reachW, kind, power, age, maxAge, seed, id }
const coffinShots = [];   // { fromW, prevW, c, toW, age, dur, seed }
const projPrevMap = new WeakMap();
let nextBurstId = 1, activeCooldown = 0;

if (typeof HF_RESETS !== 'undefined') {
  HF_RESETS.push(() => { activeBursts.length = 0; coffinShots.length = 0; activeCooldown = 0; });
}

function registerTower(t) {
  if (!hooked) hookRender();
  if (!userEnabled || failed) return;
  if (!ready && !booting) init();
}

function pushBurst(posW, dirW, reachW, kind, power, maxAge) {
  if (!userEnabled || failed) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeBursts.length >= 4) activeBursts.shift();
  activeBursts.push({
    posW: [posW[0], Math.max(0.05, posW[1] || 0.25), posW[2]],
    dirW: dirW ? [dirW[0], dirW[1] || 0, dirW[2]] : [1, 0, 0],
    reachW: reachW || 0.9,
    kind, power: power || 1.0, age: 0, maxAge: maxAge || 0.85,
    seed: Math.random() * 100 + 1, id: nextBurstId++,
  });
  activeCooldown = Math.max(activeCooldown, maxAge + 0.35);
}

function onBreathImpact(posW, dirW, reachW, power) {
  pushBurst(posW, dirW, reachW || 0.75, 0, power || 1.0, 0.58);
}
function onOrbImpact(posW, reachW, power) {
  pushBurst(posW, [1, 0, 0], reachW || 1.10, 4, power || 1.15, 0.68);
}
function onCoffinCast(t, c, fromW, durOverride) {
  if (!userEnabled || failed || !c) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  const org = fromW || (t && t.tipW ? t.tipW.slice() : [t.x, 1.0, t.y]);
  const toW = [c.x, Math.max(0.35, (typeof hitH === 'function' ? hitH(c) : 0.65) * 0.75), c.y];
  const dist = Math.hypot(toW[0] - org[0], toW[2] - org[2]);
  const dur = durOverride || Math.max(0.28, Math.min(0.46, dist / 6.2));
  coffinShots.push({ fromW: org, prevW: org.slice(), c, toW, age: 0, dur, seed: Math.random() * 100 + 1 });
  activeCooldown = Math.max(activeCooldown, 1.4);
}
function onCoffinShatter(posW, power) {
  pushBurst(posW, [0, 1, 0], 0.70, 1, power || 1.05, 0.80);
}

function collectLiveState(dtM) {
  const projs = [], beams = [], units = [], pts = [];
  const gLive = typeof G !== 'undefined' && G && G.state !== 'title';
  if (!gLive) return { projs, beams, units, bursts: [], any: false };

  // 1. Live ice projectiles from G.ccP (Frost Breath = 0, Frost Orb = 4)
  if (G.ccP && G.ccP.length) {
    for (const pr of G.ccP) {
      if (!pr || pr.done || pr.k !== 'ice') continue;
      if (projs.length >= 6) break;
      const isOrb = pr._fwKind === 'orb' || (pr.spd || 0) >= 12;
      const tx = pr.tg && !pr.tg.dead ? pr.tg.x : (pr.tx != null ? pr.tx : pr.x + 1);
      const tz = pr.tg && !pr.tg.dead ? pr.tg.y : (pr.tz != null ? pr.tz : pr.z);
      const ty = pr.tg && !pr.tg.dead ? (typeof hitH === 'function' ? hitH(pr.tg) : 0.6) : (pr.h || 0.6);
      const dx = tx - pr.x, dy = ty - (pr.h || 0.6), dz = tz - pr.z;
      const dl = Math.hypot(dx, dy, dz) || 1;
      const spd = pr.spd || (isOrb ? 7.4 : 5.8);
      const posW = [pr.x, Math.max(0.18, pr.h || 0.6), pr.z];
      const velW = [(dx / dl) * spd, (dy / dl) * spd, (dz / dl) * spd];
      const prevW = projPrevMap.get(pr) || (pr._ff ? [pr._ff.x0, pr._ff.h0, pr._ff.z0] : posW);
      projPrevMap.set(pr, posW.slice());
      const rW = isOrb ? 0.24 * Math.sqrt(pr.sz || 1.4) : 0.165 * Math.sqrt(pr.sz || 1.0);
      projs.push({ posW, velW, orgW: prevW, rW, kind: isOrb ? 4 : 0, inject: isOrb ? 1.15 : 1.24, seed: (pr._ff && pr._ff.seed) || 1.7, age: 0.1, prog: 0.5 });
      pts.push(posW);
    }
  }

  // 2. Active Ice Coffin flying growing projectiles (kind = 1)
  for (let i = coffinShots.length - 1; i >= 0; i--) {
    const cs = coffinShots[i];
    cs.age += dtM;
    if (cs.age >= cs.dur) { coffinShots.splice(i, 1); continue; }
    if (cs.c && !cs.c.dead) {
      cs.toW = [cs.c.x, Math.max(0.35, (typeof hitH === 'function' ? hitH(cs.c) : 0.65) * 0.75), cs.c.y];
    }
    const u = Math.min(1, cs.age / cs.dur);
    const e = u * u * (3 - 2 * u);
    const posW = [
      cs.fromW[0] + (cs.toW[0] - cs.fromW[0]) * e,
      cs.fromW[1] + (cs.toW[1] - cs.fromW[1]) * e,
      cs.fromW[2] + (cs.toW[2] - cs.fromW[2]) * e,
    ];
    const velW = [
      (cs.toW[0] - cs.fromW[0]) / cs.dur,
      (cs.toW[1] - cs.fromW[1]) / cs.dur,
      (cs.toW[2] - cs.fromW[2]) / cs.dur,
    ];
    const prevW = cs.prevW || cs.fromW;
    cs.prevW = posW.slice();
    // Starts small & contained at staff, visibly grows into a bristling crystal lance as it reaches the enemy!
    const rW = 0.095 + 0.195 * Math.pow(u, 1.15);
    if (projs.length < 6) {
      projs.push({ posW, velW, orgW: prevW, rW, kind: 1, inject: 1.05, seed: cs.seed, age: cs.age, prog: u });
      pts.push(posW);
    }
  }

  // 3. Active Shatterbloom Channeled Cryogenic Frost Beams (from G.towers t.ccBeam)
  if (G.towers && G.towers.length) {
    for (const t of G.towers) {
      if (!t || t.wrecked || !t.ccBeam || t.ccBeam.until <= G.time) continue;
      if (beams.length >= 2) break;
      const b = t.ccBeam;
      const aW = (t.tipW && isFinite(t.tipW[0])) ? t.tipW.slice() : [t.x, (typeof towerTop === 'function' ? towerTop(t) * 0.95 : 1.05), t.y];
      let bW = b.lastW || [t.x + Math.sin(t.ang || 0) * 2.5, 0.55, t.y + Math.cos(t.ang || 0) * 2.5];
      if (b.c && !b.c.dead) {
        const cy = (typeof creepBaseY === 'function' ? creepBaseY(b.c) : 0) + (typeof hitH === 'function' ? hitH(b.c) : 0.65) * 0.72;
        bW = [b.c.x, Math.max(0.28, cy), b.c.y];
        b.lastW = bW;
      }
      const el = Math.max(0, G.time - b.at);
      const rem = Math.max(0, b.until - G.time);
      const rampIn = Math.min(1, el / 0.14);
      const rampOut = Math.min(1, rem / 0.22);
      beams.push({ aW, bW, inject: 1.18 * rampIn * rampOut, seed: (t.id || 1) * 3.1 });
      pts.push(aW, bW);
    }
  }

  // 4. Active Ice Coffin Statues & Chilled Enemies (enveloping blue chill haze from Frost Breath!)
  if (G.creeps && G.creeps.length) {
    const cands = [];
    for (const c of G.creeps) {
      if (!c || c.dead) continue;
      const hasCoffin = !!(c.ccCoffin && c.ccCoffin.until > G.time);
      const isFrz = !!(c.stunT > 0 && c.stunEl === 'frost');
      const chillRem = Math.max(c.frostT > 0 ? c.frostT : 0, (c._fwChillVisUntil || 0) - G.time);
      const hasChill = chillRem > 0.02;
      if (!hasCoffin && !isFrz && !hasChill) continue;
      cands.push({ c, hasCoffin, isFrz, chillRem, prio: hasCoffin ? 3 : (isFrz ? 2 : 1) });
    }
    cands.sort((a, b) => b.prio - a.prio || b.chillRem - a.chillRem);
    for (let i = 0; i < Math.min(6, cands.length); i++) {
      const { c, hasCoffin, isFrz, chillRem } = cands[i];
      const y0 = typeof creepBaseY === 'function' ? creepBaseY(c) : (c.fly ? 0.9 : 0);
      const hW = typeof creepH === 'function' ? Math.max(0.55, creepH(c)) : 0.92;
      const rW = Math.max(0.24, ((c.def && c.def.r) || 0.34) * (typeof cscale === 'function' ? Math.min(1.5, cscale(c.type)) : 1));
      let coffinAmt = 0, coffinCrack = 0, chillHaze = 0;
      if (hasCoffin) {
        const startAt = c.ccCoffin.visAt != null ? c.ccCoffin.visAt : (c.ccCoffin.at || (G.time - 0.5));
        if (G.time >= startAt) {
          const el = Math.max(0, G.time - startAt);
          const rem = Math.max(0, c.ccCoffin.until - G.time);
          coffinAmt = Math.min(1, el / 0.20);
          coffinCrack = rem < 0.55 ? Math.min(1, (0.55 - rem) / 0.55) : 0;
        }
      } else if (isFrz || chillRem > 0.02) {
        const elC = c._fwChillVisAt != null ? Math.max(0, G.time - c._fwChillVisAt) : 0.3;
        const rampIn = Math.min(1, elC / 0.14);
        const rampOut = Math.min(1, Math.max(chillRem, isFrz ? 0.5 : 0) / 0.50);
        chillHaze = Math.max(0, Math.min(1, rampIn * rampOut));
      }
      if (chillHaze <= 0.01 && coffinAmt <= 0.01) continue;
      const posW = [c.x + (c.ox || 0) + (c.kbx || 0), y0, c.y + (c.oy || 0) + (c.kbz || 0)];
      units.push({ posW, rW, hW, freezeAmt: chillHaze, coffinAmt, coffinCrack });
      pts.push(posW);
    }
  }

  // 5. Active Impact / Shatter Bursts
  const bursts = [];
  for (let i = activeBursts.length - 1; i >= 0; i--) {
    const b = activeBursts[i];
    b.age += dtM;
    if (b.age >= b.maxAge) { activeBursts.splice(i, 1); continue; }
    bursts.push(b);
    pts.push(b.posW);
  }

  const any = projs.length > 0 || beams.length > 0 || units.length > 0 || bursts.length > 0;
  if (any) activeCooldown = Math.max(activeCooldown, 0.75);
  else activeCooldown = Math.max(0, activeCooldown - dtM);

  // Smoothly frame domain around active Frostweaver effects (without jittering on small motion!)
  if (pts.length) {
    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (const pt of pts) {
      if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
      if (pt[2] < minZ) minZ = pt[2]; if (pt[2] > maxZ) maxZ = pt[2];
    }
    const cx = (minX + maxX) * 0.5, cz = (minZ + maxZ) * 0.5;
    const span = Math.max(maxX - minX, maxZ - minZ) + 4.4;
    const wantScale = Math.max(7.2, Math.min(14.5, span));
    const curCx = wOrigin[0] + wScale * 0.5, curCz = wOrigin[2] + wScale * 0.5;
    const outside = minX < wOrigin[0] + 0.9 || maxX > wOrigin[0] + wScale - 0.9 || minZ < wOrigin[2] + 0.9 || maxZ > wOrigin[2] + wScale - 0.9;
    if (frame < 2 || outside || Math.abs(wantScale - wScale) > 1.8 || Math.hypot(cx - curCx, cz - curCz) > 1.4) {
      wScale = wantScale;
      wOrigin = [cx - wScale * 0.5, -0.04, cz - wScale * 0.5];
    }
  }

  return { projs, beams, units, bursts, any: any || activeCooldown > 0 };
}

function uploadScene(st) {
  scData.fill(0);
  const nP = Math.min(6, st.projs.length);
  const nB = Math.min(2, st.beams.length);
  const nU = Math.min(6, st.units.length);
  const nBr = Math.min(4, st.bursts.length);
  scData[0] = nP; scData[1] = nB; scData[2] = nU; scData[3] = nBr;
  scData[4] = S.unitCollide; scData[5] = S.iceTint; scData[6] = S.mistAlphaMul; scData[7] = S.crystalRate;

  for (let i = 0; i < nP; i++) {
    const pr = st.projs[i], sp = worldToSim(pr.posW), so = worldToSim(pr.orgW), o = i * 4;
    scData[8 + o] = sp[0]; scData[9 + o] = sp[1]; scData[10 + o] = sp[2]; scData[11 + o] = pr.rW / wScale;
    scData[32 + o] = pr.velW[0] / wScale; scData[33 + o] = pr.velW[1] / wScale; scData[34 + o] = pr.velW[2] / wScale; scData[35 + o] = pr.inject;
    scData[56 + o] = pr.kind; scData[57 + o] = pr.seed; scData[58 + o] = pr.age; scData[59 + o] = pr.prog;
    scData[80 + o] = so[0]; scData[81 + o] = so[1]; scData[82 + o] = so[2]; scData[83 + o] = 0;
  }
  for (let i = 0; i < nB; i++) {
    const bm = st.beams[i], sa = worldToSim(bm.aW), sb = worldToSim(bm.bW), o = i * 4;
    scData[104 + o] = sa[0]; scData[105 + o] = sa[1]; scData[106 + o] = sa[2]; scData[107 + o] = bm.inject;
    scData[112 + o] = sb[0]; scData[113 + o] = sb[1]; scData[114 + o] = sb[2]; scData[115 + o] = bm.seed;
  }
  for (let i = 0; i < nU; i++) {
    const u = st.units[i], sp = worldToSim(u.posW), o = i * 4;
    scData[120 + o] = sp[0]; scData[121 + o] = sp[1]; scData[122 + o] = sp[2]; scData[123 + o] = u.rW / wScale;
    scData[144 + o] = u.freezeAmt; scData[145 + o] = u.hW / wScale; scData[146 + o] = u.coffinAmt; scData[147 + o] = u.coffinCrack;
  }
  for (let i = 0; i < nBr; i++) {
    const b = st.bursts[i], sp = worldToSim(b.posW), o = i * 4;
    scData[168 + o] = sp[0]; scData[169 + o] = sp[1]; scData[170 + o] = sp[2]; scData[171 + o] = b.age;
    scData[184 + o] = b.dirW[0]; scData[185 + o] = b.dirW[1]; scData[186 + o] = b.dirW[2]; scData[187 + o] = b.reachW / wScale;
    scData[200 + o] = b.kind; scData[201 + o] = b.power; scData[202 + o] = b.seed; scData[203 + o] = b.id;
  }
  device.queue.writeBuffer(scBuf, 0, scData);
  fmData.set([
    S.iceOpacity, S.refraction, S.cloudiness, S.cracks,
    S.iceRoughness, S.surfaceRime, S.iceGlow, S.sparkle,
    S.surfaceDetail, S.bubbles, S.showCore, S.showMist,
    S.showCrystals, 0, 0, 0,
  ]);
  device.queue.writeBuffer(fmBuf, 0, fmData);
}

function tick(dtReal, invVP, vp, glCanvas, st) {
  if (!ready || !sim || !rt) return;
  resize();
  if (glCanvas && (st.units.length > 0 || st.projs.some(pr => pr.kind === 4 || pr.kind === 1) || st.bursts.some(b => b.kind === 1))) {
    captureBackground(glCanvas);
  }
  const enc = device.createCommandEncoder();
  const [X, Y, Z] = sim.dims, cell = 1 / X;
  let stepped = false;
  if (dtReal > 0) {
    const step = 1 / 60;
    simAcc = Math.min(simAcc + dtReal * S.timeScale, step * 1.5);
    if (simAcc >= step) {
      uploadScene(st);
      pData.set([
        X, Y, Z, step,
        simTime, S.turbulence, S.turbScale, S.vorticity,
        S.velDamp, 0, 0, frame,
        cell, EMBER_COUNT, S.smokeDensity, KEY_DIR[0],
        KEY_DIR[1], KEY_DIR[2], S.mistAmount, S.mistLife,
        S.wakeWidth, S.swirl, S.settling, S.impactMist,
        S.impactDust, S.shatterSpeed, S.shardSize, 0,
      ]);
      device.queue.writeBuffer(pBuf, 0, pData);
      const s = sim, b = s.bg, [gx, gy, gz] = s.wg;
      const pass = enc.beginComputePass();
      const run = (pl, g, x, y, z) => { pass.setPipeline(pl.pipe); pass.setBindGroup(0, g0Sim); pass.setBindGroup(1, g); pass.dispatchWorkgroups(x, y, z); };
      run(pipes.advFwd, b.advFwd, ...s.wgVel);
      run(pipes.advBwd, b.advBwd, ...s.wgVel);
      run(pipes.curl, b.curl, gx, gy, gz);
      run(pipes.forces, b.forces, gx, gy, gz);
      run(pipes.applyForces, b.applyForces, ...s.wgVel);
      run(pipes.div, b.div, gx, gy, gz);
      for (let i = 0; i < pressureIters; i++) {
        run(pipes.pressureR, b.pressureR, gx, gy, gz);
        run(pipes.pressureB, b.pressureB, gx, gy, gz);
      }
      run(pipes.project, b.project, ...s.wgVel);
      pass.end();
      enc.copyTextureToTexture({ texture: s.vel1 }, { texture: s.vel0 }, s.velDims);
      const pc = enc.beginComputePass();
      pc.setPipeline(pipes.crystals.pipe); pc.setBindGroup(0, g0Sim); pc.setBindGroup(1, b.crystals);
      pc.dispatchWorkgroups(Math.ceil(EMBER_COUNT / 64));
      pc.end();
      simTime += step; simAcc -= step; frame++; stepped = true;
    }
  }
  if (!stepped) uploadScene(st);
  const temporal = histFrames > 0 ? S.temporal : 0; histFrames++;
  rData.set(invVP, 0); rData.set(vp, 16);
  rData.set([
    wOrigin[0], wOrigin[1], wOrigin[2], wScale,
    X * cell, Y * cell, Z * cell, cell,
    rt.w, rt.h, 1 / rt.w, 1 / rt.h,
    rt.cw, rt.ch, 1 / rt.cw, 1 / rt.ch,
    S.exposure, S.smokeDensity, stepCells, S.bloom,
    S.albedo, S.keyIntensity, S.ambient, S.bloomThreshold,
    KEY_DIR[0], KEY_DIR[1], KEY_DIR[2], frame,
    bgReady ? 1 : 0, temporal, S.smokeDetail, S.iceTint,
  ], 32);
  device.queue.writeBuffer(rBuf, 0, rData);

  const r = rt;
  const draw = (pl, g1, views, count = 3, inst = 1, clear = true) => {
    const pass = enc.beginRenderPass({ colorAttachments: views.map(v => ({ view: v, loadOp: clear ? 'clear' : 'load', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } })) });
    pass.setPipeline(pl.pipe); pass.setBindGroup(0, g0Render); pass.setBindGroup(1, g1); pass.draw(count, inst); pass.end();
  };
  draw(pipes.ice, iceBG, [r.iceCol.createView(), r.iceDepth.createView()]);
  draw(pipes.volume, volumeBG, [r.vol.createView()]);
  const odd = (histFrames & 1) === 1;
  draw(pipes.compose, odd ? r.bg.composeA : r.bg.composeB, [r.hdr.createView(), (odd ? r.histB : r.histA).createView()]);
  draw(pipes.crystalsDraw, crysBG, [r.crysCol.createView()], 60, EMBER_COUNT, true);
  draw(pipes.bloomDown, r.bg.bloomDown, [r.bA.createView()]);
  draw(pipes.blurH, r.bg.blurH, [r.bB.createView()]);
  draw(pipes.blurV, r.bg.blurV, [r.bA.createView()]);
  draw(pipes.final, r.bg.final, [ctx.getCurrentTexture().createView()]);
  device.queue.submit([enc.finish()]);
}

function setCanvasVis(vis) {
  if (!canvasEl) return;
  canvasEl.style.setProperty('display', vis ? 'block' : 'none', 'important');
}

/* ---- Automatic renderView() hook (zero GPU work when no Frostweaver spells are active!) ---- */
let hooked = false, lastNow = performance.now(), emptyFrames = 0, visState = false;
function hookRender() {
  if (hooked || typeof renderView !== 'function') return;
  hooked = true;
  const _origRV = renderView;
  renderView = function () {
    const res = _origRV.apply(this, arguments);
    if (!userEnabled || failed) {
      if (visState) { setCanvasVis(false); visState = false; }
      return res;
    }
    const now = performance.now();
    const dtReal = Math.min(Math.max((now - lastNow) / 1000, 1 / 240), 0.05);
    lastNow = now;
    const gPaused = typeof G !== 'undefined' && G && (G.paused || G.hold);
    const dtM = gPaused ? 0 : dtReal * (typeof G !== 'undefined' && G && G.spd ? G.spd : 1);
    const st = collectLiveState(dtM);
    if (!st.any) {
      emptyFrames++;
      if (emptyFrames > 4 && visState) { setCanvasVis(false); visState = false; }
      return res;
    }
    emptyFrames = 0;
    if (!ready) { if (!booting) init(); return res; }
    if (!visState) { setCanvasVis(true); visState = true; histFrames = 0; }
    if (typeof RD !== 'undefined' && RD && RD.inv && RD.vp) {
      tick(gPaused ? 0 : dtReal, RD.inv, RD.vp, document.getElementById('cv'), st);
    }
    return res;
  };
}
if (typeof renderView === 'function') hookRender();
else if (typeof setInterval === 'function') {
  const _hk = setInterval(() => { if (typeof renderView === 'function') { hookRender(); clearInterval(_hk); } }, 40);
}

return {
  S, init, buildSim, setPerfTier, PERF_PRESETS,
  registerTower, onBreathImpact, onOrbImpact, onCoffinCast, onCoffinShatter,
  enabled: () => userEnabled && !failed,
  active: () => userEnabled && ready && !failed,
  setEnabled: v => {
    userEnabled = !!v && !!navigator.gpu && !failed;
    if (!userEnabled) { setCanvasVis(false); visState = false; }
    if (userEnabled && !ready && !booting) init();
  },
  isReady: () => ready, getError: () => initError, getFrame: () => frame,
};
})();
if (typeof window !== 'undefined') window.FW_FROST = FW_FROST;
