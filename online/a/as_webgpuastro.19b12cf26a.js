/* ============================================================================
   ASTROLOGER LIVE WEBGPU 3D CELESTIAL STARLIGHT ENGINE (AS_ASTRO)
   Merged from poe2_astronomer_webgpu_lab (v=15) for live Ravenswood Keep gameplay:
     - Multi-caster, multi-spell battlefield support (up to 6 Star-Bolts,
       4 Falling Stars, 4 Omens, 2 Grand Orreries, 6 Orrery Comets, 4 Starbursts)
     - 1. Star-Bolt (Basic Attack, cc_star): sleek white-gold star-bolt with
          sparkling stardust stream & crisp starlight pop
     - 2. Falling Star (Spell 1, cc_fallingstar): electric cyan sky ignition +
          diagonal tumbling starstone meteor & cyan streak + cyan->gold starburst +
          in-place turbulent golden dissipating trail (never goes back up!)
     - 3. Omen (Spell 2, cc_omen): 3 spiraling Astral-Violet & Molten-Gold
          Fate-Stars orbiting over marked foes -> brief gravitational pinch ->
          unique 3D Star-Nova Shockwave + 6 radial star-rays (no falling meteor!)
     - 4. Grand Orrery (Spell 3, cc_orrery): 3 unified Celestial Starlight
          Silver-Sapphire & Pale-Gold orbiting stars with glittering star-spark
          ribbons firing seeking star-comets
     - Transparent premultiplied WebGPU overlay stacked above #cv (z-index: 3),
       zero GPU cost when idle, graceful automatic fallback when WebGPU is off.
   ============================================================================ */
const AS_ASTRO = (() => {
'use strict';
if (typeof window === 'undefined' || typeof navigator === 'undefined') {
  return {
    enabled: () => false, active: () => false, setEnabled() {},
    registerTower() {}, onStarBoltImpact() {}, onFallingStar() {},
    onOmenTrigger() {}, onOrreryLance() {}, isReady: () => false,
  };
}

const P_STRUCT = /* wgsl */`
struct P {
  dimX: f32, dimY: f32, dimZ: f32, cellSize: f32,
  dt: f32, time: f32, velDamp: f32, nebLife: f32,
  vorticity: f32, turbAmp: f32, nebAmount: f32, impactMist: f32,
  starCount: f32, sparkRate: f32, sparkSize: f32, gravY: f32,
};
`;

const AS_SCENE_STRUCT = /* wgsl */`
struct AsScene {
  counts:  vec4<f32>,             // nBolts (0..6), nMeteors (0..4), nOmens (0..4), nOrreries (0..2)
  counts2: vec4<f32>,             // nLances (0..6), nBursts (0..4), starWarmth, pad
  boltPos: array<vec4<f32>, 6>,   // xyz sim pos, w = sim radius
  boltVel: array<vec4<f32>, 6>,   // xyz sim vel, w = inject (0..1.2)
  metPos:  array<vec4<f32>, 4>,   // xyz meteor head (or impact pt), w = sim radius
  metSky:  array<vec4<f32>, 4>,   // xyz skyTop, w = prog (0..1 during fall, -1 after impact)
  metInf:  array<vec4<f32>, 4>,   // x = fallAmt, y = afterAge (>=0 after impact), z = seed, w = ignAmt
  metVel:  array<vec4<f32>, 4>,   // xyz sim vel, w = pad
  omenPos: array<vec4<f32>, 4>,   // xyz center above marked foe, w = amt (0..1)
  omenInf: array<vec4<f32>, 4>,   // x = spin, y = pulse (0..1), z = novaAge (>=0 during nova), w = novaMaxR
  orrPos:  array<vec4<f32>, 2>,   // xyz caster sim pos, w = orreryAmt (0..1)
  orrPl:   array<vec4<f32>, 6>,   // 2 * 3 orbiting stars: xyz sim pos, w = sim radius
  lncPos:  array<vec4<f32>, 6>,   // xyz seeking star-comet pos, w = sim radius
  lncVel:  array<vec4<f32>, 6>,   // xyz seeking star-comet vel/dir, w = age
  bstPos:  array<vec4<f32>, 4>,   // xyz burst pos, w = age (>=0 active)
  bstInf:  array<vec4<f32>, 4>,   // x = kind (0=Bolt, 1=FallingStar, 2=OmenNova, 3=Orrery), y = power, z = maxR, w = burstId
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
fn detailRot(q: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(q, vec3<f32>(0.36, 0.48, -0.8)), dot(q, vec3<f32>(-0.8, 0.60, 0.0)), dot(q, vec3<f32>(0.48, 0.64, 0.60)));
}
`;

const SIM_COMMON = P_STRUCT + AS_SCENE_STRUCT + /* wgsl */`
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var linSamp: sampler;
@group(0) @binding(2) var<uniform> sc: AsScene;

fn dims() -> vec3<i32> { return vec3<i32>(i32(p.dimX), i32(p.dimY), i32(p.dimZ)); }
fn domain() -> vec3<f32> { return vec3<f32>(p.dimX, p.dimY, p.dimZ) * p.cellSize; }
fn cellPos(id: vec3<i32>) -> vec3<f32> { return (vec3<f32>(id) + 0.5) * p.cellSize; }
fn toUVW(pos: vec3<f32>) -> vec3<f32> { return pos / domain(); }
fn inBounds(id: vec3<i32>) -> bool { let d = dims(); return all(id >= vec3<i32>(0)) && all(id < d); }
fn clampId(id: vec3<i32>) -> vec3<i32> { return clamp(id, vec3<i32>(0), dims() - vec3<i32>(1)); }
fn velAtPos(t: texture_3d<f32>, pos: vec3<f32>) -> vec3<f32> {
  return textureSampleLevel(t, linSamp, clamp(toUVW(pos), vec3<f32>(0.002), vec3<f32>(0.998)), 0.0).xyz;
}
fn trace(t: texture_3d<f32>, pos: vec3<f32>, dt: f32) -> vec3<f32> {
  return pos - dt * velAtPos(t, pos - 0.5 * dt * velAtPos(t, pos));
}
` + COMMON_MATH;

const SH_ADVECT = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var sclIn: texture_3d<f32>;
@group(1) @binding(2) var velOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(3) var sclOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let pos = cellPos(id);
  let back = trace(velIn, pos, p.dt);
  let uvw = clamp(toUVW(back), vec3<f32>(0.002), vec3<f32>(0.998));
  var v = textureSampleLevel(velIn, linSamp, uvw, 0.0).xyz * exp(-p.velDamp * p.dt);
  if (id.y == 0 && v.y < 0.0) { v.y = 0.0; }
  let s = max(vec4<f32>(0.0), textureSampleLevel(sclIn, linSamp, uvw, 0.0));
  textureStore(velOut, id, vec4<f32>(v, 0.0));
  textureStore(sclOut, id, s);
}`;

const SH_CURL = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var curlOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let inv2h = 0.5 / p.cellSize;
  let vx1 = textureLoad(velIn, clampId(id + vec3<i32>(1, 0, 0)), 0).xyz;
  let vx0 = textureLoad(velIn, clampId(id - vec3<i32>(1, 0, 0)), 0).xyz;
  let vy1 = textureLoad(velIn, clampId(id + vec3<i32>(0, 1, 0)), 0).xyz;
  let vy0 = textureLoad(velIn, clampId(id - vec3<i32>(0, 1, 0)), 0).xyz;
  let vz1 = textureLoad(velIn, clampId(id + vec3<i32>(0, 0, 1)), 0).xyz;
  let vz0 = textureLoad(velIn, clampId(id - vec3<i32>(0, 0, 1)), 0).xyz;
  let w = vec3<f32>((vy1.z - vy0.z) - (vz1.y - vz0.y), (vz1.x - vz0.x) - (vx1.z - vx0.z), (vx1.y - vx0.y) - (vy1.x - vy0.x)) * inv2h;
  textureStore(curlOut, id, vec4<f32>(w, length(w)));
}`;

const SH_ASTRO_FORCES = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var sclIn: texture_3d<f32>;
@group(1) @binding(2) var curlIn: texture_3d<f32>;
@group(1) @binding(3) var velOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(4) var sclOut: texture_storage_3d<rgba16float, write>;

fn injectCometFluid(pos: vec3<f32>, head: vec3<f32>, vel: vec3<f32>, rHead: f32, inj: f32, colW: vec4<f32>, sIn: vec4<f32>) -> vec4<f32> {
  let d = pos - head;
  let rMax = rHead * 5.2;
  if (dot(d, d) > rMax * rMax) { return sIn; }
  let spd = length(vel);
  let dir = select(vec3<f32>(1.0, 0.0, 0.0), vel / spd, spd > 0.01);
  let ax = dot(d, dir);
  let radV = d - dir * ax;
  let rr = length(radV);
  let headM = exp(-pow(ax / (rHead * 1.15), 2.0) - pow(rr / (rHead * 0.90), 2.0));
  let tailLen = max(rHead * 3.8, min(0.11, spd * 0.08));
  let tailM = smoothstep(rHead * 0.45, -rHead * 0.20, ax) * exp(-pow(max(-ax, 0.0) / tailLen, 2.0)) *
              exp(-pow(rr / max(rHead * (0.62 + clamp(-ax / tailLen, 0.0, 1.0) * 0.48), 0.009), 2.0));
  let mask = max(headM * 1.15, tailM * 0.88);
  if (mask < 0.005) { return sIn; }
  let ns = vnoise3(detailRot(d / max(rHead, 0.012)) * 4.2 + vec3<f32>(p.time * 2.2, -p.time * 1.1, 3.1));
  let fil = 0.45 + 0.55 * smoothstep(-0.18, 0.28, ns.x + ns.y * 0.45);
  let w = mask * fil * inj * p.dt;
  return vec4<f32>(
    min(2.4, sIn.x + w * 26.0 * colW.x),
    min(2.2, sIn.y + w * 22.0 * colW.y * p.nebAmount),
    min(2.2, sIn.z + w * 22.0 * colW.z * p.nebAmount),
    min(2.2, sIn.w + w * 20.0 * colW.w)
  );
}

@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let pos = cellPos(id);
  var v = textureLoad(velIn, id, 0).xyz;
  var s = textureLoad(sclIn, id, 0);
  // s.x = fiery gold/solar plasma, s.y = royal violet/indigo nebula, s.z = electric cyan/sapphire, s.w = warm starlight dust
  s.x *= exp(-p.dt * 5.2);
  s.y *= exp(-p.dt / max(p.nebLife, 0.14));
  s.z *= exp(-p.dt / max(p.nebLife * 0.85, 0.12));
  s.w *= exp(-p.dt * 4.2);

  let nBolts = min(6u, u32(sc.counts.x));
  let nMets  = min(4u, u32(sc.counts.y));
  let nOmens = min(4u, u32(sc.counts.z));
  let nOrrs  = min(2u, u32(sc.counts.w));
  let nLncs  = min(6u, u32(sc.counts2.x));
  let nBsts  = min(4u, u32(sc.counts2.y));

  // 1. Star-Bolts (original sleek smooth silver-gold starlight comet tails!)
  for (var k = 0u; k < nBolts; k++) {
    let bp = sc.boltPos[k];
    let bv = sc.boltVel[k];
    if (bv.w <= 0.04) { continue; }
    let prevS = s;
    s = injectCometFluid(pos, bp.xyz, bv.xyz, max(bp.w, 0.012), bv.w * 1.45, vec4<f32>(0.25, 0.45, 0.95, 1.35), s);
    let wM = clamp(length(s - prevS) * 2.5, 0.0, 1.0);
    if (wM > 0.005) { v += (-bv.xyz * 0.30 + vec3<f32>(0.0, 0.08, 0.0)) * wM * p.dt * 5.5; }
  }

  // 2. Falling Stars (sky ignition cyan swirl + meteor plunge wake)
  for (var k = 0u; k < nMets; k++) {
    let inf = sc.metInf[k];
    let sky = sc.metSky[k];
    if (inf.w > 0.04 && inf.x < 0.05) {
      let relSky = pos - sky.xyz;
      let rSky = length(relSky);
      if (rSky < 0.09) {
        let g = exp(-rSky * rSky / (0.026 * 0.026)) * inf.w;
        s.z = min(2.2, s.z + p.dt * g * 24.0);
        let tang = normalize(vec3<f32>(-relSky.z, 0.15, relSky.x) + vec3<f32>(1e-4, 0.0, 0.0));
        v += (tang * 0.85 - normalize(relSky + vec3<f32>(1e-4)) * 0.40) * g * p.dt * 7.0;
      }
    }
    if (inf.x > 0.04) {
      let mp = sc.metPos[k];
      let mv = sc.metVel[k].xyz;
      let gShift = smoothstep(0.65, 1.0, max(sky.w, 0.0));
      let colW = mix(vec4<f32>(0.06, 0.04, 1.45, 0.18), vec4<f32>(1.55, 0.04, 0.45, 0.55), gShift);
      let prevS = s;
      s = injectCometFluid(pos, mp.xyz, mv, max(mp.w * 1.10, 0.016), inf.x, colW, s);
      let wM = clamp(length(s - prevS) * 2.5, 0.0, 1.0);
      if (wM > 0.005) {
        let spd = length(mv);
        let dir = select(vec3<f32>(0.0, -1.0, 0.0), mv / spd, spd > 0.01);
        v += (dir * (0.30 + spd * 0.16)) * wM * p.dt * 6.5;
      }
    }
  }

  // 3. Omens (subtle royal-violet -> astral-gold fluid swirl around marked foes)
  for (var k = 0u; k < nOmens; k++) {
    let op = sc.omenPos[k];
    if (op.w <= 0.05) { continue; }
    let rel = pos - op.xyz;
    let rr = length(rel);
    if (rr < 0.11) {
      let rXZ = length(rel.xz);
      let pulse = sc.omenInf[k].y;
      let rDisk = mix(0.052, 0.022, pulse);
      let ring = exp(-pow((rXZ - rDisk) / 0.015, 2.0)) * exp(-pow(rel.y / 0.012, 2.0)) * op.w;
      s.y = min(1.5, s.y + p.dt * ring * 8.0 * (1.0 - pulse * 0.45));
      s.x = min(1.5, s.x + p.dt * ring * 10.5 * pulse);
      let tang = vec3<f32>(-rel.z, 0.0, rel.x) / max(rXZ, 0.002);
      let inDir = -vec3<f32>(rel.x, rel.y * 1.5, rel.z) / max(rr, 0.002);
      v += (tang * (1.25 + 1.45 * pulse) + inDir * (0.32 + 0.60 * pulse)) * ring * p.dt * 6.5;
    }
  }

  // 4. Grand Orreries (UNIFIED Celestial Starlight Silver-Sapphire & Pale-Gold star wakes + seeking star-comets!)
  for (var oi = 0u; oi < nOrrs; oi++) {
    let oc = sc.orrPos[oi];
    if (oc.w <= 0.05) { continue; }
    let cPos = oc.xyz + vec3<f32>(0.0, 0.11, 0.0);
    for (var k = 0u; k < 3u; k++) {
      let pl = sc.orrPl[oi * 3u + k];
      let rel = pos - pl.xyz;
      let rr = length(rel);
      if (rr < 0.068) {
        let g = exp(-rr * rr / pow(max(pl.w * 1.30, 0.016), 2.0)) * oc.w;
        let ns = vnoise3(detailRot(rel * 44.0) + vec3<f32>(f32(k) * 3.7, -p.time * 2.6, 1.9));
        let fil = 0.42 + 0.58 * smoothstep(-0.15, 0.30, ns.x + ns.y * 0.45);
        let mP = g * fil;
        s.z = min(2.0, s.z + p.dt * mP * 26.0 * p.nebAmount);
        s.y = min(1.8, s.y + p.dt * mP * 14.0 * p.nebAmount);
        s.w = min(1.6, s.w + p.dt * mP * 10.0);
        let off = pl.xyz - cPos;
        let tang = normalize(vec3<f32>(-off.z, 0.0, off.x) + vec3<f32>(1e-4, 0.0, 0.0));
        v += (-tang * 1.45 + normalize(rel + vec3<f32>(1e-4)) * 0.30 + ns * 0.40 + vec3<f32>(0.0, 0.12, 0.0)) * mP * p.dt * 8.5;
      }
    }
  }
  let cometColW = vec4<f32>(0.18, 0.72, 1.45, 0.55);
  for (var k = 0u; k < nLncs; k++) {
    let lp = sc.lncPos[k];
    if (lp.w <= 0.004) { continue; }
    let lv = sc.lncVel[k].xyz;
    let prevS = s;
    s = injectCometFluid(pos, lp.xyz, lv * 1.85, max(lp.w * 1.25, 0.014), 1.35, cometColW, s);
    let wM = clamp(length(s - prevS) * 2.5, 0.0, 1.0);
    if (wM > 0.005) { v += (-lv * 0.45 + vec3<f32>(0.0, 0.16, 0.0)) * wM * p.dt * 7.5; }
  }

  // 5. Starburst Impact Fluid Rings (distinct per spell!)
  for (var bi = 0u; bi < nBsts; bi++) {
    let bp = sc.bstPos[bi];
    let age = bp.w;
    if (age < 0.0 || age >= 0.48) { continue; }
    let kind = sc.bstInf[bi].x;
    let powVal = sc.bstInf[bi].y;
    let maxR = max(sc.bstInf[bi].z, 0.07);
    let isFS = (kind > 0.5 && kind < 1.5);
    let isOmen = (kind > 1.5 && kind < 2.5);
    let bOrg = vec3<f32>(bp.x, select(bp.y, 0.022, isFS), bp.z);
    let dd = pos - bOrg;
    let rXZ = length(dd.xz);
    if (rXZ > maxR * 1.6 || abs(dd.y) > 0.16) { continue; }
    let dirXZ = vec3<f32>(dd.x, 0.0, dd.z) / max(rXZ, 0.001);
    let front = 0.024 + age * select(0.42, 0.62, isFS || isOmen);
    let ringW = select(0.018, 0.022, isFS || isOmen);
    let ring = exp(-pow((rXZ - front) / ringW, 2.0)) * (1.0 - smoothstep(maxR * 0.65, maxR * 1.25, front));
    let band = exp(-pow((dd.y - select(0.0, 0.018, isFS)) / select(0.028, 0.042, isFS || isOmen), 2.0));
    let env = exp(-age / select(0.13, 0.22, isFS || isOmen)) * powVal;
    let ns = vnoise3(detailRot(pos * 38.0) + vec3<f32>(0.0, -p.time * 2.6, 4.3));
    let fil = 0.30 + 0.70 * smoothstep(-0.16, 0.28, ns.x + ns.y * 0.48);
    let mGain = max(p.impactMist, 0.42);
    let swirl = vec3<f32>(-dirXZ.z, 0.0, dirXZ.x);
    if (isFS) {
      let cyanCrest = exp(-pow((rXZ - front) / 0.016, 2.0)) * band * fil * env;
      let goldCore  = exp(-pow((rXZ - front * 0.62) / 0.020, 2.0)) * exp(-pow((dd.y - 0.022) / 0.032, 2.0)) * fil * env;
      s.z = min(2.2, s.z + p.dt * cyanCrest * 34.0 * mGain);
      s.x = min(2.4, s.x + p.dt * goldCore * 42.0 * mGain);
      v += (dirXZ * 2.25 + swirl * 1.15 + vec3<f32>(0.0, 0.65, 0.0) + ns * 0.50) * (cyanCrest + goldCore) * p.dt * 14.5;
    } else if (isOmen) {
      let violCrest = exp(-pow((rXZ - front) / 0.017, 2.0)) * band * fil * env;
      let goldWave  = exp(-pow((rXZ - front * 0.72) / 0.018, 2.0)) * band * fil * env;
      s.y = min(2.2, s.y + p.dt * violCrest * 36.0 * mGain);
      s.x = min(2.2, s.x + p.dt * goldWave * 36.0 * mGain);
      v += (dirXZ * 2.45 + swirl * 1.35 + vec3<f32>(0.0, 0.18, 0.0) + ns * 0.48) * (violCrest + goldWave) * p.dt * 15.0;
    } else {
      let wMask = ring * band * fil * env;
      s.z = min(2.0, s.z + p.dt * wMask * 24.0 * mGain);
      s.y = min(2.0, s.y + p.dt * wMask * 20.0 * mGain);
      v += (dirXZ * 1.15 + swirl * 0.72 + vec3<f32>(0.0, 0.22, 0.0) + ns * 0.35) * wMask * p.dt * 9.5;
    }
  }

  // 6. Vorticity confinement + cosmic turbulence
  if (s.x + s.y + s.z + s.w > 0.002) {
    let vis = smoothstep(0.004, 0.05, s.x + s.y + s.z + s.w);
    let cL = textureLoad(curlIn, clampId(id - vec3<i32>(1, 0, 0)), 0).w;
    let cR = textureLoad(curlIn, clampId(id + vec3<i32>(1, 0, 0)), 0).w;
    let cD = textureLoad(curlIn, clampId(id - vec3<i32>(0, 1, 0)), 0).w;
    let cU = textureLoad(curlIn, clampId(id + vec3<i32>(0, 1, 0)), 0).w;
    let cB = textureLoad(curlIn, clampId(id - vec3<i32>(0, 0, 1)), 0).w;
    let cF = textureLoad(curlIn, clampId(id + vec3<i32>(0, 0, 1)), 0).w;
    let grad = vec3<f32>(cR - cL, cU - cD, cF - cB);
    let nG = grad / max(length(grad), 1e-5);
    let w = textureLoad(curlIn, id, 0).xyz;
    v += cross(nG, w) * p.vorticity * p.cellSize * p.dt * vis;
    let eddy = vnoise3(pos * 15.0 + vec3<f32>(0.0, -p.time * 0.85, 3.1));
    v += eddy * p.turbAmp * 0.42 * p.dt * vis;
    v.y += (p.gravY + s.x * 0.32) * p.dt * vis;
  }

  textureStore(velOut, id, vec4<f32>(v, 0.0));
  textureStore(sclOut, id, s);
}`;

const SH_DIVERGENCE = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var divOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let vx1 = textureLoad(velIn, clampId(id + vec3<i32>(1, 0, 0)), 0).x;
  let vx0 = textureLoad(velIn, clampId(id - vec3<i32>(1, 0, 0)), 0).x;
  let vy1 = textureLoad(velIn, clampId(id + vec3<i32>(0, 1, 0)), 0).y;
  let vy0 = textureLoad(velIn, clampId(id - vec3<i32>(0, 1, 0)), 0).y;
  let vz1 = textureLoad(velIn, clampId(id + vec3<i32>(0, 0, 1)), 0).z;
  let vz0 = textureLoad(velIn, clampId(id - vec3<i32>(0, 0, 1)), 0).z;
  textureStore(divOut, id, vec4<f32>(0.5 * ((vx1 - vx0) + (vy1 - vy0) + (vz1 - vz0)) / p.cellSize, 0.0, 0.0, 0.0));
}`;

const SH_PRESSURE = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var prsIn: texture_3d<f32>;
@group(1) @binding(1) var divIn: texture_3d<f32>;
@group(1) @binding(2) var prsOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let pL = textureLoad(prsIn, clampId(id - vec3<i32>(1, 0, 0)), 0).x;
  let pR = textureLoad(prsIn, clampId(id + vec3<i32>(1, 0, 0)), 0).x;
  let pD = textureLoad(prsIn, clampId(id - vec3<i32>(0, 1, 0)), 0).x;
  let pU = textureLoad(prsIn, clampId(id + vec3<i32>(0, 1, 0)), 0).x;
  let pB = textureLoad(prsIn, clampId(id - vec3<i32>(0, 0, 1)), 0).x;
  let pF = textureLoad(prsIn, clampId(id + vec3<i32>(0, 0, 1)), 0).x;
  let div = textureLoad(divIn, id, 0).x;
  textureStore(prsOut, id, vec4<f32>((pL + pR + pD + pU + pB + pF - div * p.cellSize * p.cellSize) / 6.0, 0.0, 0.0, 0.0));
}`;

const SH_PROJECT = SIM_COMMON + /* wgsl */`
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var prsIn: texture_3d<f32>;
@group(1) @binding(2) var velOut: texture_storage_3d<rgba16float, write>;
@compute @workgroup_size(8, 8, 4)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let id = vec3<i32>(gid); if (!inBounds(id)) { return; }
  let pL = textureLoad(prsIn, clampId(id - vec3<i32>(1, 0, 0)), 0).x;
  let pR = textureLoad(prsIn, clampId(id + vec3<i32>(1, 0, 0)), 0).x;
  let pD = textureLoad(prsIn, clampId(id - vec3<i32>(0, 1, 0)), 0).x;
  let pU = textureLoad(prsIn, clampId(id + vec3<i32>(0, 1, 0)), 0).x;
  let pB = textureLoad(prsIn, clampId(id - vec3<i32>(0, 0, 1)), 0).x;
  let pF = textureLoad(prsIn, clampId(id + vec3<i32>(0, 0, 1)), 0).x;
  var v = textureLoad(velIn, id, 0).xyz - 0.5 * vec3<f32>(pR - pL, pU - pD, pF - pB) / p.cellSize;
  textureStore(velOut, id, vec4<f32>(v, 0.0));
}`;

const SH_STARS = SIM_COMMON + /* wgsl */`
struct StarP { pos: vec4<f32>, vel: vec4<f32>, state: vec4<f32> };
@group(1) @binding(0) var velIn: texture_3d<f32>;
@group(1) @binding(1) var<storage, read_write> parts: array<StarP>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= u32(p.starCount)) { return; }
  var q = parts[i];

  let nBolts = min(6u, u32(sc.counts.x));
  let nMets  = min(4u, u32(sc.counts.y));
  let nOmens = min(4u, u32(sc.counts.z));
  let nOrrs  = min(2u, u32(sc.counts.w));
  let nLncs  = min(6u, u32(sc.counts2.x));
  let nBsts  = min(4u, u32(sc.counts2.y));

  // ---- SLOT 0..511: Impact Starbursts (4 bursts x 128 stars!) ----
  if (i < 512u) {
    let bIdx = i / 128u;
    let lIdx = i % 128u;
    if (bIdx < nBsts) {
      let bp = sc.bstPos[bIdx];
      let bi = sc.bstInf[bIdx];
      let isFS = (bi.x > 0.5 && bi.x < 1.5);
      let isOmen = (bi.x > 1.5 && bi.x < 2.5);
      let maxB = select(select(42u, 118u, isFS), 128u, isOmen);
      if (bp.w >= 0.0 && bp.w < 0.09 && lIdx < maxB && q.state.z != bi.w) {
        let rnd = hash3(vec3<f32>(f32(lIdx) * 17.0 + 3.0, bi.w * 19.0, 41.0));
        let r2  = hash3(vec3<f32>(f32(lIdx) * 31.0 + 9.0, bi.w * 11.0, 83.0));
        let ang = rnd.x * 6.2831853;
        let elev = select(select(0.14 + rnd.y * 0.85, 0.12 + rnd.y * 1.15, isFS), -0.10 + rnd.y * 0.42, isOmen);
        let dir = normalize(vec3<f32>(cos(ang), elev, sin(ang)));
        let stMod = lIdx % 5u;
        let style = select(select(0.0, 1.0, stMod == 1u || stMod == 2u), 2.0, stMod >= 3u);
        let spd = (select(0.20, select(0.34, 0.46, isOmen), isFS || isOmen) + r2.x * select(0.36, 0.68, isFS || isOmen)) * sqrt(max(bi.y, 0.35));
        let pos = vec3<f32>(bp.x, max(bp.y, 0.025), bp.z) + dir * (0.012 + r2.y * 0.024);
        let sz = select(select(0.0020 + r2.z * 0.0032, 0.0011 + r2.z * 0.0016, style > 0.5), 0.0009 + r2.z * 0.0014, style > 1.5) * p.sparkSize;
        let life = select(select(0.42 + rnd.z * 0.42, 0.28 + rnd.z * 0.30, style > 0.5), 0.44 + rnd.z * 0.40, style > 1.5);
        let tint = select(
          select(select(0.0, 0.5, r2.y > 0.68), select(0.0, 0.5, r2.y > 0.34), isFS),
          select(0.5, 1.0, r2.y > 0.46),
          isOmen
        );
        parts[i] = StarP(vec4<f32>(pos, sz), vec4<f32>(dir * spd, life), vec4<f32>(style, p.time, bi.w, tint));
        return;
      }
    }
    if (q.vel.w > 0.0) {
      let style = q.state.x;
      var v = q.vel.xyz;
      let drag = select(select(1.4, 2.0, style > 0.5), 1.15, style > 1.5);
      v = mix(v, velAtPos(velIn, q.pos.xyz), min(1.0, p.dt * 2.6)) * exp(-p.dt * drag);
      v.y -= p.dt * select(0.18, 0.72, style > 0.5 && style < 1.5);
      var pos = q.pos.xyz + v * p.dt;
      if (pos.y < 0.008) { pos.y = 0.008; v.y = abs(v.y) * 0.32; v.x *= 0.68; v.z *= 0.68; }
      q.pos = vec4<f32>(pos, q.pos.w);
      q.vel = vec4<f32>(v, q.vel.w - p.dt);
      parts[i] = q;
    }
    return;
  }

  // Update living non-burst particles
  if (q.vel.w > 0.0) {
    let style = q.state.x;
    var v = q.vel.xyz;
    let drag = select(select(1.4, 2.0, style > 0.5), 1.15, style > 1.5);
    v = mix(v, velAtPos(velIn, q.pos.xyz), min(1.0, p.dt * 2.4)) * exp(-p.dt * drag);
    v.y -= p.dt * select(0.16, 0.65, style > 0.5 && style < 1.5);
    var pos = q.pos.xyz + v * p.dt;
    if (pos.y < 0.008) { pos.y = 0.008; v.y = abs(v.y) * 0.25; v.x *= 0.7; v.z *= 0.7; }
    q.pos = vec4<f32>(pos, q.pos.w);
    q.vel = vec4<f32>(v, q.vel.w - p.dt);
    parts[i] = q;
    return;
  }

  let rnd = hash3(vec3<f32>(f32(i), floor(p.time * 90.0), 7.0));
  let r2 = hash3(vec3<f32>(f32(i) * 13.0 + 7.0, floor(p.time * 60.0), 53.0));

  // ---- SLOT 512..1023: Star-Bolt Glints + Falling Star Meteor Sparks + In-Place Dissolving Embers ----
  if (i < 1024u) {
    if (i < 720u && nBolts > 0u) {
      let bk = (i - 512u) % nBolts;
      let bp = sc.boltPos[bk];
      let bv = sc.boltVel[bk];
      if (bv.w > 0.05 && rnd.x < p.dt * 1.45 * p.sparkRate) {
        let spd = length(bv.xyz);
        let dir = select(vec3<f32>(1.0, 0.0, 0.0), bv.xyz / spd, spd > 0.01);
        let n = normalize(r2 * 2.0 - 1.0 + vec3<f32>(0.001));
        let pos = bp.xyz + n * max(bp.w * 0.55, 0.008) - dir * rnd.y * 0.03;
        let v = -dir * 0.08 + n * 0.05;
        let sz = (0.0007 + rnd.y * 0.0010) * p.sparkSize;
        let life = 0.22 + rnd.z * 0.18;
        let tint = select(0.0, select(0.5, 1.0, r2.x > 0.70), r2.x > 0.45);
        parts[i] = StarP(vec4<f32>(pos, sz), vec4<f32>(v, life), vec4<f32>(2.0, p.time, life, tint));
      }
      return;
    }
    if (nMets > 0u) {
      let mk = (i - 720u) % nMets;
      let mp = sc.metPos[mk];
      let ms = sc.metSky[mk];
      let mi = sc.metInf[mk];
      if (mi.x > 0.05) {
        // Active Falling Star meteor plunge embers
        let mv = sc.metVel[mk].xyz;
        let spd = length(mv);
        if (rnd.x < p.dt * (2.6 + spd * 1.35) * p.sparkRate * 0.34) {
          let dir = select(vec3<f32>(0.0, -1.0, 0.0), mv / spd, spd > 0.01);
          let n = normalize(r2 * 2.0 - 1.0 + vec3<f32>(0.001));
          let pos = mp.xyz + n * max(mp.w * 0.52, 0.010) - dir * rnd.y * 0.14;
          let v = -dir * (0.24 + rnd.z * 0.36) + n * 0.14;
          let stMod = i % 5u;
          let style = select(select(0.0, 1.0, stMod == 1u || stMod == 2u), 2.0, stMod >= 3u);
          let sz = select(select(0.0014 + rnd.y * 0.0020, 0.0010 + rnd.y * 0.0014, style > 0.5), 0.0008 + rnd.y * 0.0012, style > 1.5) * p.sparkSize;
          let life = 0.30 + rnd.z * 0.34;
          let goldShift = smoothstep(0.48, 0.92, max(ms.w, 0.0));
          let tint = select(0.0, 0.5, r2.x < 0.25 + goldShift * 0.72);
          parts[i] = StarP(vec4<f32>(pos, sz), vec4<f32>(v, life), vec4<f32>(style, p.time, life, tint));
        }
      } else if (mi.y > 0.02 && mi.y < 0.34) {
        // v15 In-place dissolving Falling Star embers (does NOT travel back up!)
        let stripFade = smoothstep(0.36, 0.06, mi.y);
        if (rnd.x < p.dt * 2.4 * stripFade * p.sparkRate) {
          let sPos = mix(vec3<f32>(mp.x, max(mp.y, 0.025), mp.z), ms.xyz, mix(0.08, 0.94, rnd.y));
          let n = normalize(r2 * 2.0 - 1.0 + vec3<f32>(0.001));
          let style = select(2.0, 0.0, (i % 4u) == 0u);
          let sz = select(0.0008 + r2.z * 0.0011, 0.0013 + r2.z * 0.0016, style < 0.5) * p.sparkSize;
          let life = 0.18 + rnd.z * 0.20;
          parts[i] = StarP(vec4<f32>(sPos + n * 0.014, sz), vec4<f32>(n * 0.065, life), vec4<f32>(style, p.time, life, select(0.0, 0.5, mi.y > 0.10)));
        }
      }
    }
    return;
  }

  // ---- SLOT 1024..1535: Omen Astral-Violet -> Gold Fate-Star Trails ----
  if (i < 1536u) {
    if (nOmens == 0u) { return; }
    let ok = (i - 1024u) % nOmens;
    let op = sc.omenPos[ok];
    if (op.w <= 0.1) { return; }
    let oi = sc.omenInf[ok];
    let pulse = oi.y;
    if (rnd.x < p.dt * (2.6 + 2.4 * pulse) * p.sparkRate) {
      let k = f32(i % 3u);
      let a = oi.x * 1.45 + k * 2.0943951;
      let rad = mix(0.056, 0.016, pulse) * op.w;
      let csT = cos(0.32); let snT = sin(0.32);
      let px = cos(a) * rad; let pz = sin(a) * rad;
      let pos = op.xyz + vec3<f32>(px, -pz * snT, pz * csT) + (r2 - 0.5) * 0.008;
      let tx = -sin(a); let tz = cos(a);
      let tang = vec3<f32>(tx, -tz * snT, tz * csT) * -(0.20 + 0.24 * pulse) + vec3<f32>(0.0, 0.015, 0.0);
      let stMod = i % 4u;
      let style = select(2.0, select(0.0, 1.0, stMod == 1u), stMod <= 1u);
      let sz = select(0.0008 + r2.z * 0.0012, 0.0014 + r2.z * 0.0018, style < 0.5) * p.sparkSize;
      let life = 0.28 + rnd.z * 0.28;
      let tint = select(1.0, 0.5, r2.x < 0.25 + pulse * 0.72);
      parts[i] = StarP(vec4<f32>(pos, sz), vec4<f32>(tang, life), vec4<f32>(style, p.time, life, tint));
    }
    return;
  }

  // ---- SLOT 1536..3071: Grand Orrery Unified Celestial Starlight Ribbons & Comets ----
  if (i < 2600u && nOrrs > 0u) {
    let oi = (i - 1536u) % nOrrs;
    let oc = sc.orrPos[oi];
    if (oc.w > 0.1 && rnd.x < p.dt * 3.4 * p.sparkRate) {
      let k = ((i - 1536u) / nOrrs) % 3u;
      let pl = sc.orrPl[oi * 3u + k];
      let n = normalize(r2 * 2.0 - 1.0 + vec3<f32>(0.001));
      let pos = pl.xyz + n * max(pl.w * 0.78, 0.010);
      let cPos = oc.xyz + vec3<f32>(0.0, 0.11, 0.0);
      let off = pl.xyz - cPos;
      let tang = normalize(vec3<f32>(-off.z, 0.0, off.x) + vec3<f32>(1e-4, 0.0, 0.0));
      let v = -tang * 0.24 + n * 0.065 + vec3<f32>(0.0, 0.035, 0.0);
      let stMod = i % 5u;
      let style = select(select(0.0, 1.0, stMod == 1u), 2.0, stMod >= 2u);
      let sz = select(select(0.0016 + r2.z * 0.0022, 0.0009 + r2.z * 0.0014, style > 0.5), 0.0008 + r2.z * 0.0012, style > 1.5) * p.sparkSize;
      let life = 0.40 + rnd.z * 0.44;
      let tint = select(0.0, 0.5, r2.y > 0.72);
      parts[i] = StarP(vec4<f32>(pos, sz), vec4<f32>(v, life), vec4<f32>(style, p.time, life, tint));
    }
    return;
  }
  if (nLncs > 0u) {
    let lk = (i - 2600u) % nLncs;
    let lp = sc.lncPos[lk];
    let lv = sc.lncVel[lk].xyz;
    if (lp.w > 0.004 && rnd.x < p.dt * 10.0 * p.sparkRate) {
      let n = normalize(r2 * 2.0 - 1.0 + vec3<f32>(0.001));
      let pos = lp.xyz + n * 0.009 - lv * rnd.y * 0.042;
      let v = -lv * 0.34 + n * 0.08;
      let style = select(0.0, select(1.0, 2.0, (i % 3u) == 2u), (i % 3u) >= 1u);
      let sz = select(0.0014 + r2.z * 0.0019, 0.0008 + r2.z * 0.0012, style > 0.5) * p.sparkSize;
      let life = 0.24 + rnd.z * 0.22;
      let tint = select(0.0, 0.5, r2.y > 0.68);
      parts[i] = StarP(vec4<f32>(pos, sz), vec4<f32>(v, life), vec4<f32>(style, p.time, life, tint));
    }
  }
}`;

// ---------- RENDER SHADERS ----------
const RENDER_COMMON = P_STRUCT + AS_SCENE_STRUCT + /* wgsl */`
struct R {
  invVP: mat4x4<f32>,
  vp: mat4x4<f32>,
  wMap: vec4<f32>,     // xyz: world origin, w: world units per 1.0 sim unit
  dom: vec4<f32>,      // domain xyz in sim units, w: cellSize
  res: vec4<f32>,      // volW, volH, 1/volW, 1/volH
  full: vec4<f32>,     // fullW, fullH, 1/fullW, 1/fullH
  a: vec4<f32>,        // exposure, nebDensity, stepCells, bloom
  b: vec4<f32>,        // bloomThreshold, temporalWeight, pad, pad
  c: vec4<f32>,        // keyDir.xyz, frame
};
@group(0) @binding(0) var<uniform> r: R;
@group(0) @binding(1) var linSamp: sampler;
@group(0) @binding(2) var<uniform> p: P;
@group(0) @binding(3) var<uniform> sc: AsScene;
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
fn simToClip(ps: vec3<f32>) -> vec4<f32> {
  let wp = r.wMap.xyz + ps * r.wMap.w;
  let cl = r.vp * vec4<f32>(wp, 1.0);
  return vec4<f32>(cl.x, cl.y, clamp((cl.z + cl.w) * 0.5, 0.0001, cl.w * 0.9999), cl.w);
}
fn boxHit(ro: vec3<f32>, rd: vec3<f32>) -> vec2<f32> {
  let inv = 1.0 / rd;
  let t0 = (vec3<f32>(0.0) - ro) * inv;
  let t1 = (r.dom.xyz - ro) * inv;
  let tmin = min(t0, t1); let tmax = max(t0, t1);
  return vec2<f32>(max(max(tmin.x, tmin.y), tmin.z), min(min(tmax.x, tmax.y), tmax.z));
}
fn ign(px: vec2<f32>) -> f32 { return fract(52.9829189 * fract(0.06711056 * px.x + 0.00583715 * px.y)); }
fn rotX(v: vec3<f32>, a: f32) -> vec3<f32> { let c = cos(a); let s = sin(a); return vec3<f32>(v.x, v.y * c - v.z * s, v.y * s + v.z * c); }
fn rotY(v: vec3<f32>, a: f32) -> vec3<f32> { let c = cos(a); let s = sin(a); return vec3<f32>(v.x * c + v.z * s, v.y, -v.x * s + v.z * c); }
fn sdOcta(q: vec3<f32>, s: f32) -> f32 { let a = abs(q); return (a.x + a.y + a.z - s) * 0.57735027; }
fn segDist(ro: vec3<f32>, rd: vec3<f32>, a: vec3<f32>, b: vec3<f32>) -> vec2<f32> {
  let ba = b - a; let oa = ro - a;
  let d1 = dot(rd, rd); let d2 = dot(ba, ba); let r12 = dot(rd, ba);
  let denom = max(d1 * d2 - r12 * r12, 1e-6);
  let s = clamp((d1 * dot(ba, oa) - r12 * dot(rd, oa)) / denom, 0.0, 1.0);
  let t = max(0.0, dot(a + ba * s - ro, rd));
  return vec2<f32>(length((ro + rd * t) - (a + ba * s)), s);
}
@vertex fn vsQuad(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi & 1u) * 2u) * 2.0 - 1.0;
  let y = f32(((vi >> 1u) & 1u) * 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}`;

const SH_ASTRO = RENDER_COMMON + /* wgsl */`
struct AstroOut { @location(0) col: vec4<f32>, @location(1) depth: vec4<f32> };

fn starCoronaFlare(ro: vec3<f32>, rd: vec3<f32>, center: vec3<f32>, rad: f32, colCore: vec3<f32>, colTint: vec3<f32>, intensity: f32) -> vec3<f32> {
  let oc = center - ro;
  let t = dot(oc, rd);
  if (t <= 0.0) { return vec3<f32>(0.0); }
  let dv = (ro + rd * t) - center;
  let d = length(dv);
  if (d > rad * 6.0) { return vec3<f32>(0.0); }
  let right = normalize(cross(rd, vec3<f32>(0.0, 1.0, 0.0)) + vec3<f32>(1e-4, 0.0, 0.0));
  let up = cross(right, rd);
  let x = dot(dv, right) / rad;
  let y = dot(dv, up) / rad;
  let core = exp(-(x * x + y * y) * 3.0);
  let halo = exp(-d / (rad * 1.35)) * 0.38;
  let spikeH = exp(-abs(y) * 9.0) * exp(-abs(x) * 0.90);
  let spikeV = exp(-abs(x) * 9.0) * exp(-abs(y) * 0.90);
  let dx = (x + y) * 0.7071; let dy = (x - y) * 0.7071;
  let spikeD = (exp(-abs(dy) * 11.5) * exp(-abs(dx) * 1.55) + exp(-abs(dx) * 11.5) * exp(-abs(dy) * 1.55)) * 0.28;
  let crossVal = (spikeH + spikeV + spikeD) * 0.80;
  return (colCore * (core * 1.55 + crossVal * 0.90) + colTint * (halo + crossVal * 0.50)) * intensity;
}

fn evalMeteorSDF(pos: vec3<f32>, center: vec3<f32>, rad: f32, seed: f32) -> f32 {
  let rM = max(rad * 0.58, 0.015);
  var q = pos - center;
  let ang = p.time * 7.5 + seed;
  q = rotY(rotX(q, ang * 0.85), ang * 1.25);
  let dOct = sdOcta(q, rM * 1.32);
  let dSph = length(q) - rM * 0.96;
  let ridge = (sin(q.x * 145.0) * sin(q.y * 135.0) * sin(q.z * 140.0)) * rM * 0.16;
  return mix(dSph, dOct, 0.58) + ridge;
}

fn evalPlasmaStar(ro: vec3<f32>, rd: vec3<f32>, center: vec3<f32>, rad: f32, colInner: vec3<f32>, colOuter: vec3<f32>, spinSign: f32) -> vec4<f32> {
  let oc = ro - center;
  let b = dot(oc, rd);
  let h = b * b - (dot(oc, oc) - rad * rad);
  if (h <= 0.0) { return vec4<f32>(0.0); }
  let sq = sqrt(h);
  let t0 = max(-b - sq, 0.0);
  let t1 = -b + sq;
  let ds = (t1 - t0) / 8.0;
  var acc = vec3<f32>(0.0); var alpha = 0.0;
  for (var s = 0u; s < 8u; s++) {
    let pt = ro + rd * (t0 + (f32(s) + 0.5) * ds);
    let q = (pt - center) / max(rad, 0.002);
    let rr = length(q);
    if (rr < 1.0) {
      let qr = rotY(q, p.time * 2.4 * spinSign);
      let n1 = vnoise3(detailRot(qr * 3.8) + vec3<f32>(p.time * 1.4, -p.time * 1.1, 2.3));
      let n2 = vnoise3(detailRot(qr * 8.5 + n1 * 0.6) - vec3<f32>(0.0, p.time * 2.2, 5.1));
      let turb = 0.45 + 0.55 * smoothstep(-0.25, 0.42, n1.x + n2.y * 0.5);
      let coreW = pow(max(0.0, 1.0 - rr), 1.35);
      let rimW = smoothstep(0.45, 0.96, rr) * (1.0 - rr) * 2.8;
      let c = mix(colOuter, colInner, clamp(coreW * 1.25 * turb, 0.0, 1.0));
      let dens = (coreW * 0.95 + rimW * 0.55) * turb * 0.36;
      acc += (1.0 - alpha) * c * dens;
      alpha = min(0.96, alpha + (1.0 - alpha) * dens);
    }
  }
  return vec4<f32>(acc, alpha);
}

fn evalYourNameMeteorStreak(ro: vec3<f32>, rd: vec3<f32>, head: vec3<f32>, skyOrigin: vec3<f32>, prog: f32, gain: f32) -> vec3<f32> {
  let sd = segDist(ro, rd, head, skyOrigin);
  let s = sd.y;
  let noseWarm = smoothstep(0.76, 1.0, prog) * (1.0 - smoothstep(0.0, 0.28, s));
  let cCyanCore = vec3<f32>(1.15, 2.08, 2.38);
  let cCyanGlow = vec3<f32>(0.02, 0.94, 1.78);
  let cGoldCore = vec3<f32>(2.15, 1.42, 0.46);
  let cGoldGlow = vec3<f32>(1.78, 0.62, 0.08);
  let coreCol = mix(cCyanCore, cGoldCore, noseWarm);
  let glowCol = mix(cCyanGlow, cGoldGlow, noseWarm);
  let taper = pow(max(0.0, 1.0 - s * 0.82), 0.70);
  let wCore = 0.0048 * (0.48 + 0.52 * taper);
  let wGlow = 0.0205 * (0.42 + 0.58 * taper);
  let coreI = exp(-pow(sd.x / wCore, 2.0)) * 1.60;
  let glowI = exp(-pow(sd.x / wGlow, 2.0)) * 0.85;
  var col = (coreCol * coreI + glowCol * glowI) * smoothstep(1.0, 0.04, s) * gain;
  let oc = head - ro;
  let tH = dot(oc, rd);
  if (tH > 0.0) {
    let dH = length((ro + rd * tH) - head);
    let headGold = smoothstep(0.76, 1.0, prog);
    let hCoreC = mix(cCyanCore, cGoldCore, headGold);
    let hGlowC = mix(cCyanGlow, cGoldGlow, headGold);
    col += (hCoreC * (exp(-pow(dH / 0.018, 2.0)) * 1.65) + hGlowC * (exp(-dH / 0.052) * 0.72 + exp(-dH / 0.145) * 0.24)) * gain;
    let vs = segDist(ro, rd, head, vec3<f32>(head.x, max(0.005, head.y - 0.26), head.z));
    let shaft = exp(-pow(vs.x / (0.016 + 0.014 * vs.y), 2.0)) * (1.0 - vs.y) * 0.30 * (1.0 - headGold * 0.55);
    col += cCyanGlow * shaft * gain;
  }
  return col;
}

fn evalOmenConstellation(ro: vec3<f32>, rd: vec3<f32>, center: vec3<f32>, scV: f32, spin: f32, pulse: f32) -> vec3<f32> {
  let cCore = mix(vec3<f32>(1.45, 0.88, 2.25), vec3<f32>(2.25, 1.52, 0.44), pulse);
  let cGlow = mix(vec3<f32>(0.68, 0.16, 1.65), vec3<f32>(1.82, 0.64, 0.08), pulse);
  var col = starCoronaFlare(ro, rd, center, (0.010 + 0.014 * pulse) * scV, cCore, cGlow, 0.50 + 1.05 * pulse);
  let rOrb = mix(0.058, 0.006, pulse) * scV;
  for (var k = 0u; k < 3u; k++) {
    let a0 = spin * 1.45 + f32(k) * 2.0943951;
    let pHead = center + rotX(vec3<f32>(cos(a0) * rOrb, 0.0, sin(a0) * rOrb), 0.32);
    let tw = 0.85 + 0.22 * sin(p.time * 10.0 + f32(k) * 2.1);
    col += starCoronaFlare(ro, rd, pHead, 0.0115 * scV, cCore, cGlow, 0.92 * tw);
    var prevP = pHead;
    for (var seg = 1u; seg <= 4u; seg++) {
      let f = f32(seg) / 4.0;
      let aS = a0 - f * 0.95;
      let curP = center + rotX(vec3<f32>(cos(aS) * rOrb, 0.0, sin(aS) * rOrb), 0.32);
      let sdArc = segDist(ro, rd, prevP, curP);
      let fade = (1.0 - f * 0.88) * (1.0 - sdArc.y * 0.25);
      let wA = mix(0.0042, 0.0016, f);
      col += mix(cGlow, cCore, (1.0 - f) * 0.65) * exp(-pow(sdArc.x / wA, 2.0)) * fade * 0.72 * scV;
      prevP = curP;
    }
  }
  return col;
}

fn evalOmenNovaShock(ro: vec3<f32>, rd: vec3<f32>, center: vec3<f32>, age: f32, maxR: f32, powVal: f32) -> vec3<f32> {
  if (age < 0.0 || age > 0.56) { return vec3<f32>(0.0); }
  let prog = clamp(age / 0.48, 0.0, 1.0);
  let rNow = 0.014 + maxR * 1.15 * (1.0 - pow(1.0 - prog, 2.2));
  let env = (1.0 - smoothstep(0.18, 0.54, age)) * powVal;
  let cGold = vec3<f32>(2.15, 1.38, 0.38);
  let cViol = vec3<f32>(0.95, 0.26, 1.85);
  var col = vec3<f32>(0.0);
  for (var k = 0u; k < 12u; k++) {
    let a0 = f32(k) * 0.5235988 + age * 1.4;
    let a1 = a0 + 0.5235988;
    let p0 = center + rotX(vec3<f32>(cos(a0) * rNow, 0.0, sin(a0) * rNow), 0.28);
    let p1 = center + rotX(vec3<f32>(cos(a1) * rNow, 0.0, sin(a1) * rNow), 0.28);
    let sd = segDist(ro, rd, p0, p1);
    let ringI = exp(-pow(sd.x / (0.0042 + 0.004 * prog), 2.0)) * 0.85;
    let haloI = exp(-pow(sd.x / (0.014 + 0.010 * prog), 2.0)) * 0.42;
    col += (cGold * ringI + cViol * haloI) * env;
  }
  if (age < 0.30) {
    let rayEnv = exp(-age / 0.11) * powVal;
    for (var j = 0u; j < 6u; j++) {
      let a = f32(j) * 1.0471975 + 0.25;
      let rayEnd = center + rotX(vec3<f32>(cos(a) * rNow * 1.18, 0.0, sin(a) * rNow * 1.18), 0.28);
      let sdR = segDist(ro, rd, center, rayEnd);
      let rI = exp(-pow(sdR.x / (0.0042 * (1.0 - sdR.y * 0.6)), 2.0)) * (1.0 - sdR.y) * rayEnv;
      col += mix(cGold, cViol, sdR.y * 0.75) * rI * 0.95;
    }
  }
  return col;
}

@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> AstroOut {
  var out: AstroOut;
  let ray = pixelRayRes(fc.xy, r.full.zw);
  let ro = ray.ro; let rd = ray.rd;
  var bestCol = vec3<f32>(0.0);
  var bestA = 0.0;
  var bestT = 10000.0;
  var addGlow = vec3<f32>(0.0);

  let keyDir = normalize(r.c.xyz);
  let nBolts = min(6u, u32(sc.counts.x));
  let nMets  = min(4u, u32(sc.counts.y));
  let nOmens = min(4u, u32(sc.counts.z));
  let nOrrs  = min(2u, u32(sc.counts.w));
  let nLncs  = min(6u, u32(sc.counts2.x));
  let nBsts  = min(4u, u32(sc.counts2.y));

  // 1. Star-Bolts (original sleek white-gold corona flare!)
  let warm = sc.counts2.z;
  let starCoreCol = mix(vec3<f32>(1.05, 1.18, 1.50), vec3<f32>(1.38, 1.05, 0.48), warm);
  let starHaloCol = mix(vec3<f32>(0.36, 0.48, 1.24), vec3<f32>(1.05, 0.68, 0.22), warm);
  for (var k = 0u; k < nBolts; k++) {
    let bp = sc.boltPos[k];
    if (sc.boltVel[k].w > 0.02) {
      addGlow += starCoronaFlare(ro, rd, bp.xyz, max(bp.w * 0.82, 0.010), starCoreCol, starHaloCol, min(sc.boltVel[k].w, 1.15));
    }
  }

  // 2. Falling Stars (sky ignition + tumbling starstone meteor + cyan streak + v15 in-place golden dissipation!)
  for (var k = 0u; k < nMets; k++) {
    let mp = sc.metPos[k];
    let ms = sc.metSky[k];
    let mi = sc.metInf[k];
    if (mi.w > 0.02 && mi.x < 0.05) {
      addGlow += starCoronaFlare(ro, rd, ms.xyz, 0.016 + 0.014 * mi.w, vec3<f32>(1.05, 2.05, 2.35), vec3<f32>(0.02, 0.92, 1.75), mi.w * 1.15);
    }
    if (mi.x > 0.04) {
      let mVel = sc.metVel[k].xyz;
      let spd = length(mVel);
      let mDir = select(vec3<f32>(0.0, -1.0, 0.0), mVel / spd, spd > 0.01);
      let prog = clamp(ms.w, 0.0, 1.0);
      // Raymarched tumbling starstone head
      let oc = ro - mp.xyz;
      let b = dot(oc, rd);
      let br = max(mp.w * 1.15, 0.028);
      let h = b * b - (dot(oc, oc) - br * br);
      if (h > 0.0) {
        let sq = sqrt(h);
        var t = max(-b - sq, 0.0);
        let tEnd = min(-b + sq, bestT);
        for (var it = 0u; it < 28u; it++) {
          if (t > tEnd) { break; }
          let pos = ro + rd * t;
          let dM = evalMeteorSDF(pos, mp.xyz, mp.w, mi.z);
          if (dM < 0.0006) {
            let e = 0.0016;
            let N = normalize(vec3<f32>(
              evalMeteorSDF(pos + vec3<f32>(e, 0.0, 0.0), mp.xyz, mp.w, mi.z) - evalMeteorSDF(pos - vec3<f32>(e, 0.0, 0.0), mp.xyz, mp.w, mi.z),
              evalMeteorSDF(pos + vec3<f32>(0.0, e, 0.0), mp.xyz, mp.w, mi.z) - evalMeteorSDF(pos - vec3<f32>(0.0, e, 0.0), mp.xyz, mp.w, mi.z),
              evalMeteorSDF(pos + vec3<f32>(0.0, 0.0, e), mp.xyz, mp.w, mi.z) - evalMeteorSDF(pos - vec3<f32>(0.0, 0.0, e), mp.xyz, mp.w, mi.z)
            ) + vec3<f32>(1e-5));
            let ndl = 0.25 + 0.75 * max(dot(N, keyDir), 0.0);
            let rim = pow(1.0 - max(dot(N, -rd), 0.0), 2.0);
            let bow = smoothstep(-0.05, 0.78, dot(N, mDir));
            let crack = smoothstep(0.32, 0.78, sin(pos.x * 190.0 + pos.z * 160.0) * sin(pos.y * 175.0));
            let gShift = smoothstep(0.56, 0.96, prog);
            let cGlowA = mix(vec3<f32>(0.04, 0.95, 1.75), vec3<f32>(1.45, 0.52, 0.06), gShift);
            let cGlowB = mix(vec3<f32>(1.05, 2.05, 2.35), vec3<f32>(2.05, 1.28, 0.36), gShift);
            bestCol = vec3<f32>(0.04, 0.14, 0.30) * (0.35 + 0.65 * ndl) + cGlowA * (bow * 1.15 + crack * 0.65) + cGlowB * (pow(bow, 2.0) * 0.85 + rim * 0.55);
            bestA = 0.98; bestT = t;
            break;
          }
          t += max(dM * 0.82, 0.0016);
        }
      }
      addGlow += evalYourNameMeteorStreak(ro, rd, mp.xyz, ms.xyz, prog, min(mi.x, 1.25));
      let gShift = smoothstep(0.76, 1.0, prog);
      addGlow += starCoronaFlare(ro, rd, mp.xyz, max(mp.w * 0.65, 0.018),
        mix(vec3<f32>(1.10, 2.08, 2.38), vec3<f32>(2.15, 1.38, 0.44), gShift),
        mix(vec3<f32>(0.02, 0.94, 1.78), vec3<f32>(1.72, 0.58, 0.06), gShift), 0.95);
    } else if (mi.y >= 0.0 && mi.y < 0.44) {
      // v15 Falling Star afterglow: stays cleanly in place, shifts cyan -> gold, breaks up & dissipates!
      let impactPt = vec3<f32>(mp.x, max(mp.y, 0.025), mp.z);
      let sdAfter = segDist(ro, rd, impactPt, ms.xyz);
      let sA = sdAfter.y;
      let segPt = mix(impactPt, ms.xyz, sA);
      let ns = vnoise3(detailRot(segPt * 42.0) + vec3<f32>(0.0, -p.time * 1.6, 3.7));
      let goldWave = smoothstep(0.05, 0.24, mi.y);
      let dissT = smoothstep(0.06, 0.42, mi.y);
      let breakup = smoothstep(dissT * 0.96 - 0.16, dissT * 0.96 + 0.26, 0.50 + 0.50 * (ns.x + ns.y * 0.48));
      let env = (1.0 - smoothstep(0.08, 0.44, mi.y)) * mix(1.0, breakup, dissT);
      let dWob = max(0.0, sdAfter.x - abs(ns.z) * 0.011 * dissT);
      let coreA = exp(-pow(dWob / (0.0044 + 0.0065 * dissT), 2.0)) * 1.10;
      let glowA = exp(-pow(dWob / (0.0175 + 0.0135 * dissT), 2.0)) * 0.54;
      let cStripCore = mix(vec3<f32>(1.08, 2.05, 2.35), vec3<f32>(2.15, 1.38, 0.36), goldWave);
      let cStripGlow = mix(vec3<f32>(0.02, 0.92, 1.75), vec3<f32>(1.78, 0.58, 0.06), goldWave);
      let endFade = smoothstep(0.0, 0.14, sA) * smoothstep(1.0, 0.08, sA);
      addGlow += (cStripCore * coreA + cStripGlow * glowA) * endFade * env * 0.85;
    }
  }

  // 3. Omens (3 Spiraling Astral-Violet -> Gold Fate-Stars + Unique 3D Star-Nova Shockwave!)
  for (var k = 0u; k < nOmens; k++) {
    let op = sc.omenPos[k];
    let oi = sc.omenInf[k];
    if (op.w > 0.04) {
      addGlow += evalOmenConstellation(ro, rd, op.xyz, op.w, oi.x, oi.y);
    }
    if (oi.z >= 0.0 && oi.z < 0.56) {
      addGlow += evalOmenNovaShock(ro, rd, vec3<f32>(op.x, max(op.y, 0.055), op.z), oi.z, max(oi.w, 0.12), 1.30);
    }
  }

  // 4. Grand Orreries (UNIFIED Celestial Starlight Silver-Sapphire & Pale-Gold Stars + Star-Comets!)
  let cInner = vec3<f32>(1.18, 1.48, 1.88);
  let cOuter = vec3<f32>(0.18, 0.56, 1.48);
  let cRayCore = vec3<f32>(1.38, 1.62, 1.98);
  let cRayHalo = vec3<f32>(0.26, 0.64, 1.52);
  for (var oi = 0u; oi < nOrrs; oi++) {
    let scV = sc.orrPos[oi].w;
    if (scV <= 0.04) { continue; }
    for (var k = 0u; k < 3u; k++) {
      let pl = sc.orrPl[oi * 3u + k];
      let sgn = select(1.0, -1.2, k == 1u);
      addGlow += evalPlasmaStar(ro, rd, pl.xyz, pl.w * 0.96 * scV, cInner, cOuter, sgn).rgb;
      addGlow += starCoronaFlare(ro, rd, pl.xyz, pl.w * 0.90 * scV, cRayCore, cRayHalo, 0.88);
    }
  }
  for (var k = 0u; k < nLncs; k++) {
    if (sc.lncPos[k].w > 0.004) {
      addGlow += starCoronaFlare(ro, rd, sc.lncPos[k].xyz, 0.013, cRayCore, cRayHalo, 1.05);
    }
  }

  // 5. Brief Touchdown Corona Flash on Impacts
  for (var bi = 0u; bi < nBsts; bi++) {
    let bp = sc.bstPos[bi];
    let age = bp.w;
    if (age < 0.0 || age >= 0.24) { continue; }
    let kind = sc.bstInf[bi].x;
    let powVal = sc.bstInf[bi].y;
    let isFS = (kind > 0.5 && kind < 1.5);
    let isOmen = (kind > 1.5 && kind < 2.5);
    let kEnv = exp(-age / 0.070) * powVal;
    let rFl = (select(0.014, 0.026, isFS || isOmen) + age * select(0.06, 0.12, isFS || isOmen)) * sqrt(max(powVal, 0.4));
    let cA = select(select(vec3<f32>(1.25, 1.48, 1.88), vec3<f32>(2.15, 1.38, 0.46), isFS), vec3<f32>(2.22, 1.45, 0.42), isOmen);
    let cB = select(select(vec3<f32>(0.30, 0.62, 1.45), vec3<f32>(0.06, 0.92, 1.72), isFS), vec3<f32>(0.88, 0.22, 1.78), isOmen);
    addGlow += starCoronaFlare(ro, rd, vec3<f32>(bp.x, max(bp.y, 0.025), bp.z), rFl, cA, cB, kEnv * select(0.85, 1.10, isFS || isOmen));
  }

  let addA = clamp(max(addGlow.r, max(addGlow.g, addGlow.b)) * 0.72, 0.0, 0.96);
  out.col = vec4<f32>(bestCol * bestA + addGlow, clamp(bestA + addA * (1.0 - bestA), 0.0, 1.0));
  out.depth = vec4<f32>(bestT, 0.0, 0.0, 0.0);
  return out;
}`;

const SH_VOLUME = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var scl: texture_3d<f32>;
@group(1) @binding(1) var astroDepthTex: texture_2d<f32>;

@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> @location(0) vec4<f32> {
  let ray = pixelRayRes(fc.xy, r.res.zw);
  let ro = ray.ro; let rd = ray.rd;
  var hit = boxHit(ro, rd);
  let enter = max(hit.x, 0.0);
  if (hit.y <= enter) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let gndY = max(0.0, -r.wMap.y / r.wMap.w);
  if (rd.y < -1e-4) { let tGnd = (gndY - ro.y) / rd.y; if (tGnd > enter) { hit.y = min(hit.y, tGnd); } }
  let uv = fc.xy * r.res.zw;
  let aDepth = textureSampleLevel(astroDepthTex, linSamp, uv, 0.0).x;
  if (aDepth > enter && aDepth < hit.y) { hit.y = aDepth + 0.008; }

  let baseStep = r.a.z * r.dom.w;
  let jitter = 0.35 + 0.3 * ign(fc.xy);
  var t = enter; var tr = 1.0; var col = vec3<f32>(0.0);
  for (var it = 0; it < 180; it++) {
    if (t >= hit.y || tr < 0.01) { break; }
    let probe = textureSampleLevel(scl, linSamp, (ro + rd * (t + baseStep * 0.5)) / r.dom.xyz, 0.0);
    if (probe.x + probe.y + probe.z + probe.w < 0.003) { t += baseStep * 3.0; continue; }
    let ds = min(baseStep, hit.y - t);
    let pos = ro + rd * (t + jitter * ds);
    let n1 = vnoise3(detailRot(pos * 24.0) + vec3<f32>(0.0, -p.time * 1.15, 2.3));
    let n2 = vnoise3(detailRot(pos * 54.0 + n1 * 1.1) + vec3<f32>(p.time * 0.9, 1.7, -p.time * 1.3));
    let uvw = clamp((pos + n1 * (r.dom.w * 0.95)) / r.dom.xyz, vec3<f32>(0.001), vec3<f32>(0.999));
    let eXZ = (uvw.xz - vec2<f32>(0.5)) * 2.0;
    let edgeFade = (1.0 - smoothstep(0.72, 0.98, length(eXZ))) * smoothstep(0.0, 0.08, 1.0 - uvw.y);
    let fil = 0.42 + 0.58 * smoothstep(-0.24, 0.38, n1.x * 0.65 + n2.y * 0.55);
    let s = textureSampleLevel(scl, linSamp, uvw, 0.0) * edgeFade * fil;
    let solarE = max(s.x - 0.010, 0.0);
    let nebD   = max(s.y - 0.010, 0.0);
    let cyanD  = max(s.z - 0.010, 0.0);
    let dustD  = max(s.w - 0.010, 0.0);
    // Keep star-bolt dust trails sleek while keeping other fluid wakes gossamer & non-smoky!
    let dens = (nebD * r.a.y + cyanD * (r.a.y * 0.95) + solarE * 7.5) * 0.46 + dustD * 5.2;
    if (dens > 0.004) {
      let violCol = mix(vec3<f32>(0.04, 0.02, 0.36), vec3<f32>(0.48, 0.12, 1.20), smoothstep(0.03, 0.42, nebD));
      let coolSum = max(nebD + cyanD, 1e-4);
      let coolCol = (violCol * nebD + vec3<f32>(0.02, 0.88, 1.65) * cyanD) / coolSum;
      var fireCol = mix(vec3<f32>(1.32, 0.30, 0.02), vec3<f32>(1.58, 0.72, 0.10), smoothstep(0.14, 0.65, solarE + dustD * 0.4));
      fireCol = mix(fireCol, vec3<f32>(1.72, 1.18, 0.44), smoothstep(0.62, 1.25, solarE));
      let hotMix = clamp((solarE * 1.85 + dustD * 0.65) / max(solarE * 1.85 + dustD * 0.65 + coolSum * 0.85, 1e-4), 0.0, 1.0);
      let finalCol = mix(coolCol, fireCol, smoothstep(0.10, 0.68, hotMix));
      let emit = finalCol * dens * mix(1.05, 1.48, hotMix);
      let att = exp(-dens * ds);
      let seg = (1.0 - att) / max(dens, 1e-5);
      col += tr * emit * seg;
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
  if (r.b.y > 0.0) {
    let l = textureSampleLevel(volTex, linSamp, uv - vec2<f32>(px.x, 0.0), 0.0);
    let ri = textureSampleLevel(volTex, linSamp, uv + vec2<f32>(px.x, 0.0), 0.0);
    let d = textureSampleLevel(volTex, linSamp, uv - vec2<f32>(0.0, px.y), 0.0);
    let u = textureSampleLevel(volTex, linSamp, uv + vec2<f32>(0.0, px.y), 0.0);
    let lo = min(v, min(min(l, ri), min(d, u)));
    let hi = max(v, max(max(l, ri), max(d, u)));
    let old = textureSampleLevel(histTex, linSamp, uv, 0.0);
    let change = length(v.rgb - old.rgb) / max(0.18, length(v.rgb) + length(old.rgb)) + abs(v.a - old.a) * 3.0;
    v = mix(v, clamp(old, lo, hi), r.b.y * exp(-change * 8.0));
  }
  o.hdr = v; o.hist = v;
  return o;
}`;

const SH_STARS_DRAW = RENDER_COMMON + /* wgsl */`
struct StarP { pos: vec4<f32>, vel: vec4<f32>, state: vec4<f32> };
@group(1) @binding(0) var<storage, read> parts: array<StarP>;
struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) life: f32,
  @location(2) age: f32,
  @location(3) style: f32,
  @location(4) tint: f32,
  @location(5) seed: f32,
};

@vertex fn vsMain(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let q = parts[ii]; var o: VOut;
  o.life = q.vel.w; o.age = max(0.0, p.time - q.state.y);
  o.style = q.state.x; o.tint = q.state.w; o.seed = f32(ii); o.uv = vec2<f32>(0.0);
  if (q.vel.w <= 0.0) { o.pos = vec4<f32>(2.0, 2.0, 2.0, 1.0); return o; }
  let corners = array<vec2<f32>, 6>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
  let cUv = corners[vi]; o.uv = cUv;
  let c0 = simToClip(q.pos.xyz);
  let ndc0 = c0.xy / max(abs(c0.w), 1e-5);
  let fadeScale = 0.55 + 0.45 * smoothstep(0.0, 0.14, q.vel.w);
  if (o.style > 0.5 && o.style < 1.5) {
    let c1 = simToClip(q.pos.xyz + q.vel.xyz * 0.045);
    let ndc1 = c1.xy / max(abs(c1.w), 1e-5);
    let dvPx = (ndc1 - ndc0) * r.full.xy * 0.5;
    let spdPx = length(dvPx);
    let head = select(vec2<f32>(1.0, 0.0), dvPx / spdPx, spdPx > 0.001);
    let side = vec2<f32>(-head.y, head.x);
    let wPx = clamp(q.pos.w * 1250.0 * fadeScale, 1.6, 4.4);
    let extPx = wPx + min(spdPx * 0.85, 22.0);
    let offPx = head * cUv.y * extPx + side * cUv.x * wPx;
    o.pos = vec4<f32>((ndc0 + offPx * 2.0 * r.full.zw) * c0.w, c0.z, c0.w);
    return o;
  }
  let pxMul = select(3100.0, 1450.0, o.style > 1.5);
  let pxR = clamp(q.pos.w * pxMul * fadeScale, select(4.0, 1.8, o.style > 1.5), select(12.5, 4.6, o.style > 1.5));
  o.pos = vec4<f32>((ndc0 + cUv * pxR * 2.0 * r.full.zw) * c0.w, c0.z, c0.w);
  return o;
}

@fragment fn fsMain(i: VOut) -> @location(0) vec4<f32> {
  if (i.life <= 0.0) { discard; }
  var baseCol = mix(vec3<f32>(0.08, 1.18, 2.10), vec3<f32>(2.05, 1.02, 0.18), smoothstep(0.15, 0.55, i.tint));
  baseCol = mix(baseCol, vec3<f32>(0.88, 0.26, 1.95), smoothstep(0.60, 0.95, i.tint));
  if (i.style > 0.5 && i.style < 1.5) {
    let a = exp(-i.uv.x * i.uv.x * 6.5) * pow(max(0.0, 1.0 - abs(i.uv.y)), 0.72) * smoothstep(0.0, 0.14, i.life) * 0.92;
    if (a < 0.02) { discard; }
    let col = mix(baseCol, vec3<f32>(1.75, 1.65, 1.45), smoothstep(0.15, 0.90, i.uv.y) * 0.32);
    return vec4<f32>(col * a * 1.25, a);
  }
  if (i.style > 1.5) {
    let r2 = dot(i.uv, i.uv);
    if (r2 > 1.0) { discard; }
    let shape = exp(-(abs(i.uv.x) + abs(i.uv.y)) * 4.8) * 1.25 + exp(-r2 * 12.0) * 0.65;
    let twinkle = 0.65 + 0.55 * sin(i.age * 28.0 + i.seed * 7.1);
    let fade = smoothstep(0.0, 0.18, i.life) * smoothstep(0.0, 0.02, i.age);
    let alpha = clamp(shape * fade * 0.88, 0.0, 0.94);
    if (alpha < 0.02) { discard; }
    let col = mix(baseCol, vec3<f32>(1.65, 1.68, 1.85), exp(-r2 * 16.0) * 0.35) * twinkle;
    return vec4<f32>(col * alpha, alpha);
  }
  let spin = i.seed * 1.7 + i.age * 0.9;
  let cs = cos(spin * 0.35); let sn = sin(spin * 0.35);
  let q = vec2<f32>(i.uv.x * cs - i.uv.y * sn, i.uv.x * sn + i.uv.y * cs);
  let r2 = dot(q, q);
  if (r2 > 1.05) { discard; }
  let ax = abs(q.x); let ay = abs(q.y);
  let core = exp(-r2 * 18.0);
  let spike = exp(-ay * 13.0) * exp(-ax * 2.2) + exp(-ax * 13.0) * exp(-ay * 2.2);
  let twinkle = 0.72 + 0.42 * sin(i.age * 22.0 + i.seed * 6.3);
  let shape = clamp(core * 1.25 + spike * 1.05 + exp(-sqrt(r2) * 5.0) * 0.18, 0.0, 1.0);
  let fade = smoothstep(0.0, 0.18, i.life) * smoothstep(0.0, 0.025, i.age);
  let alpha = shape * fade * 0.92;
  if (alpha < 0.02) { discard; }
  let col = mix(baseCol, vec3<f32>(1.72, 1.74, 1.92), core * 0.42) * twinkle;
  return vec4<f32>(col * alpha, alpha);
}`;

const SH_BLOOM_DOWN = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var srcAstro: texture_2d<f32>;
@group(1) @binding(1) var srcStars: texture_2d<f32>;
@fragment fn fsMain(@builtin(position) fc: vec4<f32>) -> @location(0) vec4<f32> {
  let dim = vec2<f32>(textureDimensions(srcAstro));
  let uv = fc.xy * 4.0 * r.full.zw;
  let px = 1.0 / dim;
  var c = vec3<f32>(0.0);
  let offs = array<vec2<f32>, 4>(vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, 1.0));
  for (var k = 0u; k < 4u; k++) {
    let q = uv + px * offs[k];
    c += textureSampleLevel(srcAstro, linSamp, q, 0.0).rgb + textureSampleLevel(srcStars, linSamp, q, 0.0).rgb;
  }
  c *= 0.25 * r.a.x;
  let l = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  let k = max(l - r.b.x, 0.0) / max(l, 1e-4);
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

const SH_FINAL = RENDER_COMMON + /* wgsl */`
@group(1) @binding(0) var astroTex: texture_2d<f32>;
@group(1) @binding(1) var volHdr: texture_2d<f32>;
@group(1) @binding(2) var starsTex: texture_2d<f32>;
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
  let ast = textureSampleLevel(astroTex, linSamp, uv, 0.0);
  let vol = textureSampleLevel(volHdr, linSamp, uv, 0.0);
  let st  = textureSampleLevel(starsTex, linSamp, uv, 0.0);
  let bl  = textureSampleLevel(bloomA, linSamp, uv, 0.0).rgb * r.a.w;

  let tr = clamp(vol.a, 0.0, 1.0);
  let volA = 1.0 - tr;
  let effCol = ast.rgb * tr + vol.rgb + st.rgb + bl;
  let bloomAVal = clamp(max(bl.r, max(bl.g, bl.b)) * 0.90, 0.0, 0.50);
  let outA = clamp(ast.a + volA * (1.0 - ast.a) + st.a * (1.0 - ast.a) + bloomAVal * 0.50, 0.0, 1.0);
  if (outA < 0.002) { return vec4<f32>(0.0); }
  let unpremulDenom = max(outA, 0.24);
  var mapped = aces((effCol / unpremulDenom) * r.a.x);
  let lum = dot(mapped, vec3<f32>(0.2126, 0.7152, 0.0722));
  mapped = clamp(mix(vec3<f32>(lum), mapped, 1.22), vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(toSrgb(mapped) * outA, outA);
}`;

// ---------- Tuned v15 Astrologer Parameters ----------
const S = {
  timeScale: 1.0,
  starWarmth: 0.45,
  nebAmount: 0.52,
  nebDensity: 5.8,
  nebLife: 0.28,
  impactMist: 0.46,
  sparkRate: 1.85,
  sparkSize: 1.15,
  exposure: 1.14,
  bloom: 0.12,
  bloomThreshold: 1.12,
  temporal: 0.16,
};

const STAR_COUNT = 3072;
const KEY_DIR = [-0.54, 0.73, -0.42];
const pData = new Float32Array(16);
const scData = new Float32Array(264);
const rData = new Float32Array(60);

let device = null, ctx = null, format = null, sampler = null, canvasEl = null;
let pBuf = null, scBuf = null, rBuf = null;
let g0Sim = null, g0Render = null;
let pipes = {}, sim = null, rt = null, volumeBG = null, starsDrawBG = null;
let gridDims = [96, 52, 96], pressureIters = 6, renderScale = 0.65, maxDpr = 1.5, stepCells = 0.95, perfTier = 'balanced';
let frame = 0, simTime = 0, simAcc = 0, histFrames = 0;
let ready = false, booting = false, failed = false, initError = null;
let userEnabled = typeof navigator !== 'undefined' && !!navigator.gpu;
if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('webgpuAstro') === '0') userEnabled = false;

let wOrigin = [2.0, -0.04, 2.0], wScale = 9.5;

const PERF_PRESETS = {
  fast:     { dims: [76, 40, 76],   iters: 4, scale: 0.55, dpr: 1.4, step: 1.10 },
  balanced: { dims: [96, 52, 96],   iters: 6, scale: 0.65, dpr: 1.5, step: 0.95 },
  ultra:    { dims: [120, 64, 120], iters: 8, scale: 0.78, dpr: 1.8, step: 0.80 },
};

function setPerfTier(tier, rebuild = true) {
  const cfg = PERF_PRESETS[tier] || PERF_PRESETS.fast;
  perfTier = tier in PERF_PRESETS ? tier : 'fast';
  gridDims = cfg.dims.slice();
  pressureIters = cfg.iters; renderScale = cfg.scale; maxDpr = cfg.dpr; stepCells = cfg.step;
  if (rebuild && device) { buildSim(); resize(); histFrames = 0; }
}

function worldToSim(w) { return [(w[0] - wOrigin[0]) / wScale, (w[1] - wOrigin[1]) / wScale, (w[2] - wOrigin[2]) / wScale]; }

function shader(code, label) {
  const m = device.createShaderModule({ code, label });
  m.getCompilationInfo().then(info => {
    for (const msg of info.messages) if (msg.type === 'error') console.error('[AS_ASTRO]', label, msg.lineNum, msg.message);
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
      case 's3': return { storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } };
      case 'buf': return { buffer: { type: 'storage' } };
      case 'bufr': return { buffer: { type: 'read-only-storage' } };
    }
  };
  const mkL = (kinds, vis) => device.createBindGroupLayout({ entries: kinds.map((k, i) => Object.assign({ binding: i, visibility: vis }, L(k))) });
  const simG0 = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: C, buffer: { type: 'uniform' } },
    { binding: 1, visibility: C, sampler: {} },
    { binding: 2, visibility: C, buffer: { type: 'uniform' } },
  ]});
  const renG0 = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: VF, buffer: { type: 'uniform' } },
    { binding: 1, visibility: VF, sampler: {} },
    { binding: 2, visibility: VF, buffer: { type: 'uniform' } },
    { binding: 3, visibility: VF, buffer: { type: 'uniform' } },
  ]});
  g0Sim = device.createBindGroup({
    layout: simG0,
    entries: [
      { binding: 0, resource: { buffer: pBuf } },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: scBuf } },
    ],
  });
  g0Render = device.createBindGroup({
    layout: renG0,
    entries: [
      { binding: 0, resource: { buffer: rBuf } },
      { binding: 1, resource: sampler },
      { binding: 2, resource: { buffer: pBuf } },
      { binding: 3, resource: { buffer: scBuf } },
    ],
  });
  const cp = (code, label, kinds) => {
    const g1 = mkL(kinds, C);
    const pipe = device.createComputePipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [simG0, g1] }),
      compute: { module: shader(code, label), entryPoint: 'main' },
    });
    return { pipe, g1 };
  };
  const rp = (code, label, kinds, targets, constants, vs = 'vsQuad') => {
    const g1 = kinds.length ? mkL(kinds, VF) : null, m = shader(code, label);
    const pipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: g1 ? [renG0, g1] : [renG0] }),
      vertex: { module: m, entryPoint: vs },
      fragment: { module: m, entryPoint: 'fsMain', targets, constants },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    return { pipe, g1 };
  };
  const hdr = [{ format: 'rgba16float' }];
  const astroTargets = [{ format: 'rgba16float' }, { format: 'rgba16float' }];
  const compTargets = [{ format: 'rgba16float' }, { format: 'rgba16float' }];
  const starsTargets = [{
    format: 'rgba16float',
    blend: { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } },
  }];
  pipes = {
    advect: cp(SH_ADVECT, 'as_advect', ['t3', 't3', 's3', 's3']),
    curl: cp(SH_CURL, 'as_curl', ['t3', 's3']),
    forces: cp(SH_ASTRO_FORCES, 'as_forces', ['t3', 't3', 't3', 's3', 's3']),
    div: cp(SH_DIVERGENCE, 'as_div', ['t3', 's3']),
    pressure: cp(SH_PRESSURE, 'as_prs', ['t3', 't3', 's3']),
    project: cp(SH_PROJECT, 'as_proj', ['t3', 't3', 's3']),
    stars: cp(SH_STARS, 'as_stars', ['t3', 'buf']),
    astro: rp(SH_ASTRO, 'as_astro', [], astroTargets),
    volume: rp(SH_VOLUME, 'as_volume', ['t3', 't2'], hdr),
    compose: rp(SH_COMPOSE, 'as_compose', ['t2', 't2'], compTargets),
    starsDraw: rp(SH_STARS_DRAW, 'as_starsDraw', ['bufr'], starsTargets, undefined, 'vsMain'),
    bloomDown: rp(SH_BLOOM_DOWN, 'as_bloomDown', ['t2', 't2'], hdr),
    blurH: rp(SH_BLUR2D, 'as_blurH', ['t2'], hdr, { AXIS: 0 }),
    blurV: rp(SH_BLUR2D, 'as_blurV', ['t2'], hdr, { AXIS: 1 }),
    final: rp(SH_FINAL, 'as_final', ['t2', 't2', 't2', 't2'], [{ format }]),
  };
}

function buildSim() {
  if (!device) return;
  if (sim) { for (const t of sim.all) t.destroy(); sim.parts.destroy(); }
  const [X, Y, Z] = gridDims;
  const s = { dims: [X, Y, Z], all: [] };
  const add = () => {
    const t = device.createTexture({ size: [X, Y, Z], dimension: '3d', format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
    s.all.push(t); return t;
  };
  s.vel0 = add(); s.vel1 = add(); s.scl0 = add(); s.scl1 = add();
  s.curl = add(); s.div = add(); s.prs0 = add(); s.prs1 = add();
  s.parts = device.createBuffer({ size: STAR_COUNT * 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  s.bg = {
    advect: bg(pipes.advect, [s.vel0, s.scl0, s.vel1, s.scl1]),
    curl: bg(pipes.curl, [s.vel1, s.curl]),
    forces: bg(pipes.forces, [s.vel1, s.scl1, s.curl, s.vel0, s.scl0]),
    div: bg(pipes.div, [s.vel0, s.div]),
    prs01: bg(pipes.pressure, [s.prs0, s.div, s.prs1]),
    prs10: bg(pipes.pressure, [s.prs1, s.div, s.prs0]),
    project: bg(pipes.project, [s.vel0, s.prs0, s.vel1]),
    stars: bg(pipes.stars, [s.vel0, s.parts]),
  };
  s.wg = [Math.ceil(X / 8), Math.ceil(Y / 8), Math.ceil(Z / 4)];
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
  const mk = (ww, hh) => {
    const t = device.createTexture({ size: [ww, hh], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    r.all.push(t); return t;
  };
  r.astroCol = mk(cw, ch); r.astroDepth = mk(cw, ch); r.starsCol = mk(cw, ch);
  r.vol = mk(w, h); r.hdr = mk(w, h); r.histA = mk(w, h); r.histB = mk(w, h);
  const w4 = Math.max(1, cw >> 2), h4 = Math.max(1, ch >> 2);
  r.bA = mk(w4, h4); r.bB = mk(w4, h4);
  histFrames = 0;
  r.bg = {
    composeA: bg(pipes.compose, [r.vol, r.histA]),
    composeB: bg(pipes.compose, [r.vol, r.histB]),
    bloomDown: bg(pipes.bloomDown, [r.astroCol, r.starsCol]),
    blurH: bg(pipes.blurH, [r.bA]),
    blurV: bg(pipes.blurV, [r.bB]),
    final: bg(pipes.final, [r.astroCol, r.hdr, r.starsCol, r.bA]),
  };
  rt = r; linkBindGroups();
}

function linkBindGroups() {
  if (!sim || !rt) return;
  volumeBG = bg(pipes.volume, [sim.scl0, rt.astroDepth]);
  starsDrawBG = bg(pipes.starsDraw, [sim.parts]);
}

function ensureOverlayCanvas() {
  if (canvasEl && canvasEl.isConnected) return canvasEl;
  const glCv = document.getElementById('cv');
  if (!glCv || !glCv.parentElement) return null;
  let el = document.getElementById('asAstroCv');
  if (!el) {
    el = document.createElement('canvas');
    el.id = 'asAstroCv';
    el.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none;z-index:3';
    const prev = document.getElementById('fwFrostCv') || document.getElementById('sh2FireCv') || glCv;
    prev.insertAdjacentElement('afterend', el);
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
    device.onuncapturederror = ev => console.error('[AS_ASTRO]', ev.error && ev.error.message ? ev.error.message : ev.error);
    ctx = canvasEl.getContext('webgpu');
    format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: 'premultiplied' });
    sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', addressModeW: 'clamp-to-edge' });

    pBuf = device.createBuffer({ size: pData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    scBuf = device.createBuffer({ size: scData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    rBuf = device.createBuffer({ size: rData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    buildPipelines();
    buildSim();
    resize();
    ready = true; booting = false;
    return true;
  } catch (err) {
    failed = true; booting = false; initError = err && err.message ? err.message : String(err);
    console.warn('[AS_ASTRO] init failed, using WebGL2 fallback:', initError);
    return false;
  }
}

/* ---- Live game state tracking ---- */
const activeMeteors = []; // { c, toW, skyW, age, fallDur, landed, afterAge, seed }
const activeOmenZones = []; // { x, z, y, age, dur, spin }
const activeOrrZones = [];  // { zRef, x, z, at, until }
const activeNovas = [];   // { posW, phase ('implode'|'nova'), age, maxRW, seed, spin }
const activeLances = [];  // { fromW, posW, c, toW, dirW, age, dur, rW }
const activeBursts = [];  // { posW, kind, power, maxRW, age, maxAge, id }
const omenSpins = new WeakMap();
let nextBurstId = 1, activeCooldown = 0;

if (typeof HF_RESETS !== 'undefined') {
  HF_RESETS.push(() => {
    activeMeteors.length = 0; activeOmenZones.length = 0; activeOrrZones.length = 0;
    activeNovas.length = 0; activeLances.length = 0; activeBursts.length = 0; activeCooldown = 0;
  });
}

function registerTower() {
  if (!hooked) hookRender();
  if (!userEnabled || failed) return;
  if (!ready && !booting) init();
}

function pushBurst(posW, kind, power, maxRW, maxAge) {
  if (!userEnabled || failed) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeBursts.length >= 4) activeBursts.shift();
  activeBursts.push({
    posW: [posW[0], Math.max(0.12, posW[1] || 0.35), posW[2]],
    kind, power: power || 1.0, maxRW: maxRW || 1.0, age: 0, maxAge: maxAge || 0.65, id: nextBurstId++,
  });
  activeCooldown = Math.max(activeCooldown, maxAge + 0.35);
}

function onStarBoltImpact(posW) {
  pushBurst(posW, 0, 0.72, 0.72, 0.45);
}

function onFallingStar(t, c, fallDur) {
  if (!userEnabled || failed || !c) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeMeteors.length >= 4) activeMeteors.shift();
  const h = typeof hitH === 'function' ? hitH(c) : (c.fly ? 1.1 : 0.45);
  const toW = [c.x, Math.max(0.22, h * 0.65), c.y];
  const skyW = [c.x + 1.95, 4.35, c.y - 1.35];
  activeMeteors.push({ c, toW, skyW, age: 0, fallDur: fallDur || 0.30, landed: false, afterAge: -1, seed: Math.random() * 100 + 1 });
  activeCooldown = Math.max(activeCooldown, 1.35);
}

function onOmenZone(x, z, dur) {
  if (!userEnabled || failed) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeOmenZones.length >= 4) activeOmenZones.shift();
  activeOmenZones.push({ x, z, y: 1.38, age: 0, dur: dur || 2.2, spin: Math.random() * 6 });
  activeCooldown = Math.max(activeCooldown, (dur || 2.2) + 0.8);
}

function onOrreryZone(zObj) {
  if (!userEnabled || failed || !zObj) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeOrrZones.length >= 2) activeOrrZones.shift();
  activeOrrZones.push(zObj);
  activeCooldown = Math.max(activeCooldown, 1.5);
}

function onOrrerySyzygy(zObj, ux, uz) {
  if (!userEnabled || failed || !zObj) return;
  // Launch twin unified Star-Comets sweeping outward along the syzygy line!
  for (const sgn of [-1, 1]) {
    if (activeLances.length >= 6) activeLances.shift();
    const fromW = [zObj.x, 0.72, zObj.z];
    const toW = [zObj.x + ux * 1.55 * sgn, 0.65, zObj.z + uz * 1.55 * sgn];
    activeLances.push({ fromW, posW: fromW.slice(), c: null, toW, dirW: [ux * sgn, 0, uz * sgn], age: 0, dur: 0.22, rW: 0.16 });
  }
  pushBurst([zObj.x, 0.70, zObj.z], 3, 0.95, 1.15, 0.50);
}

function onOmenTrigger(x, z, y, maxRW) {
  if (!userEnabled || failed) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeNovas.length >= 4) activeNovas.shift();
  activeNovas.push({ posW: [x, Math.max(0.45, y || 0.55), z], phase: 'implode', age: 0, maxRW: maxRW || 1.25, seed: Math.random() * 100 + 1, spin: Math.random() * 6 });
  activeCooldown = Math.max(activeCooldown, 1.2);
}

function onOrreryLance(fromW, c, dur) {
  if (!userEnabled || failed || !c) return;
  if (!hooked) hookRender();
  if (!ready && !booting) init();
  if (activeLances.length >= 6) activeLances.shift();
  const h = typeof hitH === 'function' ? hitH(c) : 0.6;
  const toW = [c.x, Math.max(0.30, h), c.y];
  const dx = toW[0] - fromW[0], dy = toW[1] - fromW[1], dz = toW[2] - fromW[2];
  const dl = Math.hypot(dx, dy, dz) || 1;
  activeLances.push({ fromW: fromW.slice(), posW: fromW.slice(), c, toW, dirW: [dx / dl, dy / dl, dz / dl], age: 0, dur: dur || 0.16, rW: 0.14 });
  activeCooldown = Math.max(activeCooldown, 0.8);
}

function collectLiveState(dtM) {
  const bolts = [], meteors = [], omens = [], orreries = [], lances = [], bursts = [], pts = [];
  const gLive = typeof G !== 'undefined' && G && G.state !== 'title';
  if (!gLive) return { bolts, meteors, omens, orreries, lances, bursts, any: false };

  // 1. Live Star-Bolts from G.ccP (k === 'star')
  if (G.ccP && G.ccP.length) {
    for (const pr of G.ccP) {
      if (!pr || pr.done || pr.k !== 'star') continue;
      if (bolts.length >= 6) break;
      const tx = pr.tg && !pr.tg.dead ? pr.tg.x : (pr.tx != null ? pr.tx : pr.x + 1);
      const tz = pr.tg && !pr.tg.dead ? pr.tg.y : (pr.tz != null ? pr.tz : pr.z);
      const ty = pr.tg && !pr.tg.dead ? (typeof hitH === 'function' ? hitH(pr.tg) : 0.6) : (pr.h || 0.6);
      const dx = tx - pr.x, dy = ty - (pr.h || 0.6), dz = tz - pr.z;
      const dl = Math.hypot(dx, dy, dz) || 1;
      const spd = pr.spd || 11;
      const posW = [pr.x, Math.max(0.20, pr.h || 0.6), pr.z];
      bolts.push({ posW, velW: [(dx / dl) * spd, (dy / dl) * spd, (dz / dl) * spd], rW: 0.16 * (pr.sz || 1), inject: 0.95 });
      pts.push(posW);
    }
  }

  // 2. Active Falling Stars (plunge + v15 in-place cyan->gold dissipation!)
  for (let i = activeMeteors.length - 1; i >= 0; i--) {
    const m = activeMeteors[i];
    if (!m.landed) {
      m.age += dtM;
      if (m.c && !m.c.dead) {
        const h = typeof hitH === 'function' ? hitH(m.c) : (m.c.fly ? 1.1 : 0.45);
        m.toW = [m.c.x, Math.max(0.22, h * 0.65), m.c.y];
      }
      const prog = Math.min(1, m.age / m.fallDur);
      const posW = [
        m.skyW[0] + (m.toW[0] - m.skyW[0]) * prog,
        m.skyW[1] + (m.toW[1] - m.skyW[1]) * prog,
        m.skyW[2] + (m.toW[2] - m.skyW[2]) * prog,
      ];
      const velW = [
        (m.toW[0] - m.skyW[0]) / m.fallDur,
        (m.toW[1] - m.skyW[1]) / m.fallDur,
        (m.toW[2] - m.skyW[2]) / m.fallDur,
      ];
      if (prog >= 1) {
        m.landed = true; m.afterAge = 0;
        pushBurst(m.toW, 1, 1.30, 1.45, 0.72);
      }
      meteors.push({ posW, skyW: m.skyW, velW, rW: 0.24 + 0.14 * prog, prog, fallAmt: 1.05 + 0.40 * prog, afterAge: -1, seed: m.seed, ignAmt: Math.max(0, 1 - prog * 1.4) });
      pts.push(posW, m.toW);
    } else {
      m.afterAge += dtM;
      if (m.afterAge >= 0.46) { activeMeteors.splice(i, 1); continue; }
      meteors.push({ posW: m.toW, skyW: m.skyW, velW: [0, 0, 0], rW: 0.2, prog: -1, fallAmt: 0, afterAge: m.afterAge, seed: m.seed, ignAmt: 0 });
      pts.push(m.toW);
    }
  }

  // 3. Active Omens (Lodestar zones + marked creeps + detonating 3D Star-Novas!)
  for (let i = activeOmenZones.length - 1; i >= 0; i--) {
    const oz = activeOmenZones[i];
    oz.age += dtM;
    if (oz.age >= oz.dur) { activeOmenZones.splice(i, 1); continue; }
    const u = Math.min(1, oz.age / Math.max(0.4, oz.dur));
    oz.spin += dtM * (1.4 + 4.8 * u * u);
    const pulse = u > 0.55 ? Math.pow((u - 0.55) / 0.45, 1.35) * (0.74 + 0.26 * Math.sin(oz.age * 30)) : 0;
    const grow = Math.min(1, oz.age / 0.28);
    const amt = 1 - Math.pow(1 - grow, 3);
    if (omens.length < 4) {
      const posW = [oz.x, oz.y, oz.z];
      omens.push({ posW, amt, spin: oz.spin, pulse, novaAge: -1, maxRW: 1.35 });
      pts.push(posW);
    }
  }
  if (G.ccOmens && G.ccOmens.length) {
    for (const c of G.ccOmens) {
      if (!c || c.dead || !c.ccOmen || c.ccOmen.until <= G.time) continue;
      if (omens.length >= 4) break;
      const o = c.ccOmen;
      const rem = Math.max(0, o.until - G.time);
      const u = Math.min(1, Math.max(0, 1 - rem / 6.0));
      let sp = (omenSpins.get(c) || 0) + dtM * (1.4 + 4.4 * u * u);
      omenSpins.set(c, sp);
      const pulse = rem < 1.35 ? Math.pow((1.35 - rem) / 1.35, 1.3) * (0.75 + 0.25 * Math.sin(G.time * 28)) : 0;
      const yBase = (typeof creepBaseY === 'function' ? creepBaseY(c) : 0) + (typeof creepH === 'function' ? creepH(c) : 0.95) + 0.55;
      const posW = [c.x + (c.ox || 0), yBase, c.y + (c.oy || 0)];
      omens.push({ posW, amt: 1.0, spin: sp, pulse, novaAge: -1, maxRW: 1.25 });
      pts.push(posW);
    }
  }
  for (let i = activeNovas.length - 1; i >= 0; i--) {
    const nv = activeNovas[i];
    nv.age += dtM;
    if (nv.phase === 'implode') {
      nv.spin += dtM * 12.0;
      const k = Math.min(1, nv.age / 0.14);
      if (omens.length < 4) {
        omens.push({ posW: [nv.posW[0], nv.posW[1] + 0.35 * (1 - k * 0.6), nv.posW[2]], amt: Math.max(0.25, 1 - k * 0.7), spin: nv.spin, pulse: 1.0, novaAge: -1, maxRW: nv.maxRW });
        pts.push(nv.posW);
      }
      if (k >= 1) {
        nv.phase = 'nova'; nv.age = 0;
        pushBurst(nv.posW, 2, 1.40, nv.maxRW * 1.15, 0.72);
      }
    } else {
      if (nv.age >= 0.58) { activeNovas.splice(i, 1); continue; }
      if (omens.length < 4) {
        omens.push({ posW: nv.posW, amt: 0, spin: nv.spin, pulse: 0, novaAge: nv.age, maxRW: nv.maxRW });
        pts.push(nv.posW);
      }
    }
  }

  // 4. Active Grand Orreries (from activeOrrZones using real ccxOrrPos + fallback t.ccOrrT > G.time!)
  for (let i = activeOrrZones.length - 1; i >= 0; i--) {
    const zObj = activeOrrZones[i];
    if (!zObj || zObj.until <= G.time) { activeOrrZones.splice(i, 1); continue; }
    if (orreries.length >= 2) continue;
    const rem = Math.max(0, zObj.until - G.time);
    const amt = Math.min(1, (G.time - zObj.at) / 0.28) * (rem < 0.45 ? rem / 0.45 : 1.0);
    const pls = [];
    const rs = typeof CCX !== 'undefined' && CCX.ORR_R ? CCX.ORR_R : [0.35, 0.80, 1.25];
    const ws = typeof CCX !== 'undefined' && CCX.ORR_W ? CCX.ORR_W : [9.578, 5.389, 1.2];
    const el = G.time - zObj.at;
    for (let k = 0; k < 3; k++) {
      const a = (zObj.a0 || 0) + ws[k] * el;
      const rad = rs[k];
      pls.push([zObj.x + Math.cos(a) * rad, 0.72 + Math.sin(a + k) * 0.14, zObj.z + Math.sin(a) * rad, 0.13 + k * 0.015]);
    }
    orreries.push({ posW: [zObj.x, 0.05, zObj.z], amt, pls });
    pts.push([zObj.x, 0.75, zObj.z]);
  }
  if (G.towers && G.towers.length) {
    for (const t of G.towers) {
      if (!t || t.wrecked || !(t.ccOrrT > G.time)) continue;
      if (orreries.length >= 2) break;
      const rem = Math.max(0, t.ccOrrT - G.time);
      const amt = rem < 0.45 ? rem / 0.45 : 1.0;
      const ph = (typeof vt !== 'undefined' ? vt : G.time) * 2.2 + (t.id || 0);
      const cy = (typeof towerTop === 'function' ? towerTop(t) : 1.1) + 0.08;
      const pls = [
        [t.x + Math.cos(ph * 1.15) * 0.85, cy + Math.sin(ph * 1.15) * 0.12, t.y + Math.sin(ph * 1.15) * 0.85, 0.13],
        [t.x + Math.cos(ph * 0.88 + 2.094) * 1.18, cy - Math.cos(ph * 0.88 + 2.094) * 0.24, t.y + Math.sin(ph * 0.88 + 2.094) * 1.18, 0.15],
        [t.x + Math.cos(ph * 0.88 + 4.188) * 1.18, cy - Math.cos(ph * 0.88 + 4.188) * 0.24, t.y + Math.sin(ph * 0.88 + 4.188) * 1.18, 0.14],
      ];
      t._asOrrPl = pls;
      orreries.push({ posW: [t.x, 0.05, t.y], amt, pls });
      pts.push([t.x, cy, t.y]);
    }
  }

  // 5. Seeking Orrery Star-Comets
  for (let i = activeLances.length - 1; i >= 0; i--) {
    const lc = activeLances[i];
    lc.age += dtM;
    if (lc.c && !lc.c.dead) {
      lc.toW = [lc.c.x, Math.max(0.30, typeof hitH === 'function' ? hitH(lc.c) : 0.6), lc.c.y];
    }
    const u = Math.min(1, lc.age / lc.dur);
    lc.posW = [
      lc.fromW[0] + (lc.toW[0] - lc.fromW[0]) * u,
      lc.fromW[1] + (lc.toW[1] - lc.fromW[1]) * u,
      lc.fromW[2] + (lc.toW[2] - lc.fromW[2]) * u,
    ];
    const dx = lc.toW[0] - lc.fromW[0], dy = lc.toW[1] - lc.fromW[1], dz = lc.toW[2] - lc.fromW[2];
    const dl = Math.hypot(dx, dy, dz) || 1;
    lc.dirW = [dx / dl, dy / dl, dz / dl];
    if (u >= 1) {
      pushBurst(lc.toW, 3, 0.55, 0.68, 0.45);
      activeLances.splice(i, 1);
      continue;
    }
    lances.push(lc);
    pts.push(lc.posW);
  }

  // 6. Active Impact Starbursts
  for (let i = activeBursts.length - 1; i >= 0; i--) {
    const b = activeBursts[i];
    b.age += dtM;
    if (b.age >= b.maxAge) { activeBursts.splice(i, 1); continue; }
    bursts.push(b);
    pts.push(b.posW);
  }

  const any = bolts.length > 0 || meteors.length > 0 || omens.length > 0 || orreries.length > 0 || lances.length > 0 || bursts.length > 0;
  if (any) activeCooldown = Math.max(activeCooldown, 0.85);
  else activeCooldown = Math.max(0, activeCooldown - dtM);

  // Smoothly frame domain around active Astrologer effects (with extra sky headroom for Falling Star!)
  if (pts.length) {
    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (const pt of pts) {
      if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
      if (pt[2] < minZ) minZ = pt[2]; if (pt[2] > maxZ) maxZ = pt[2];
    }
    const cx = (minX + maxX) * 0.5, cz = (minZ + maxZ) * 0.5;
    const span = Math.max(maxX - minX, maxZ - minZ) + 5.2;
    const wantScale = Math.max(8.8, Math.min(15.5, span));
    const curCx = wOrigin[0] + wScale * 0.5, curCz = wOrigin[2] + wScale * 0.5;
    const outside = minX < wOrigin[0] + 1.0 || maxX > wOrigin[0] + wScale - 1.0 || minZ < wOrigin[2] + 1.0 || maxZ > wOrigin[2] + wScale - 1.0;
    if (frame < 2 || outside || Math.abs(wantScale - wScale) > 2.0 || Math.hypot(cx - curCx, cz - curCz) > 1.6) {
      wScale = wantScale;
      wOrigin = [cx - wScale * 0.5, -0.04, cz - wScale * 0.5];
    }
  }

  return { bolts, meteors, omens, orreries, lances, bursts, any: any || activeCooldown > 0 };
}

function uploadScene(st) {
  scData.fill(0);
  const nBo = Math.min(6, st.bolts.length);
  const nMe = Math.min(4, st.meteors.length);
  const nOm = Math.min(4, st.omens.length);
  const nOr = Math.min(2, st.orreries.length);
  const nLn = Math.min(6, st.lances.length);
  const nBr = Math.min(4, st.bursts.length);
  scData[0] = nBo; scData[1] = nMe; scData[2] = nOm; scData[3] = nOr;
  scData[4] = nLn; scData[5] = nBr; scData[6] = S.starWarmth; scData[7] = 0;

  for (let i = 0; i < nBo; i++) {
    const b = st.bolts[i], sp = worldToSim(b.posW), o = i * 4;
    scData[8 + o] = sp[0]; scData[9 + o] = sp[1]; scData[10 + o] = sp[2]; scData[11 + o] = b.rW / wScale;
    scData[32 + o] = b.velW[0] / wScale; scData[33 + o] = b.velW[1] / wScale; scData[34 + o] = b.velW[2] / wScale; scData[35 + o] = b.inject;
  }
  for (let i = 0; i < nMe; i++) {
    const m = st.meteors[i], sp = worldToSim(m.posW), sk = worldToSim(m.skyW), o = i * 4;
    scData[56 + o] = sp[0]; scData[57 + o] = sp[1]; scData[58 + o] = sp[2]; scData[59 + o] = m.rW / wScale;
    scData[72 + o] = sk[0]; scData[73 + o] = sk[1]; scData[74 + o] = sk[2]; scData[75 + o] = m.prog;
    scData[88 + o] = m.fallAmt; scData[89 + o] = m.afterAge; scData[90 + o] = m.seed; scData[91 + o] = m.ignAmt;
    scData[104 + o] = m.velW[0] / wScale; scData[105 + o] = m.velW[1] / wScale; scData[106 + o] = m.velW[2] / wScale; scData[107 + o] = 0;
  }
  for (let i = 0; i < nOm; i++) {
    const om = st.omens[i], sp = worldToSim(om.posW), o = i * 4;
    scData[120 + o] = sp[0]; scData[121 + o] = sp[1]; scData[122 + o] = sp[2]; scData[123 + o] = om.amt;
    scData[136 + o] = om.spin; scData[137 + o] = om.pulse; scData[138 + o] = om.novaAge; scData[139 + o] = om.maxRW / wScale;
  }
  for (let i = 0; i < nOr; i++) {
    const orr = st.orreries[i], sp = worldToSim(orr.posW), o = i * 4;
    scData[152 + o] = sp[0]; scData[153 + o] = sp[1]; scData[154 + o] = sp[2]; scData[155 + o] = orr.amt;
    for (let k = 0; k < 3; k++) {
      const pl = orr.pls[k], pp = worldToSim(pl), po = (i * 3 + k) * 4;
      scData[160 + po] = pp[0]; scData[161 + po] = pp[1]; scData[162 + po] = pp[2]; scData[163 + po] = pl[3] / wScale;
    }
  }
  for (let i = 0; i < nLn; i++) {
    const lc = st.lances[i], sp = worldToSim(lc.posW), o = i * 4;
    scData[184 + o] = sp[0]; scData[185 + o] = sp[1]; scData[186 + o] = sp[2]; scData[187 + o] = lc.rW / wScale;
    scData[208 + o] = lc.dirW[0]; scData[209 + o] = lc.dirW[1]; scData[210 + o] = lc.dirW[2]; scData[211 + o] = lc.age;
  }
  for (let i = 0; i < nBr; i++) {
    const b = st.bursts[i], sp = worldToSim(b.posW), o = i * 4;
    scData[232 + o] = sp[0]; scData[233 + o] = sp[1]; scData[234 + o] = sp[2]; scData[235 + o] = b.age;
    scData[248 + o] = b.kind; scData[249 + o] = b.power; scData[250 + o] = b.maxRW / wScale; scData[251 + o] = b.id;
  }
  device.queue.writeBuffer(scBuf, 0, scData);
}

function tick(dtReal, invVP, vp, st) {
  if (!ready || !sim || !rt) return;
  resize();
  const enc = device.createCommandEncoder();
  const [X, Y, Z] = sim.dims, cell = 1 / X;
  let stepped = false;
  if (dtReal > 0) {
    const step = 1 / 60;
    simAcc = Math.min(simAcc + dtReal * S.timeScale, step * 1.5);
    if (simAcc >= step) {
      uploadScene(st);
      pData.set([
        X, Y, Z, cell,
        step, simTime, 0.16, S.nebLife,
        2.65, 1.15, S.nebAmount, S.impactMist,
        STAR_COUNT, S.sparkRate, S.sparkSize, 0.06,
      ]);
      device.queue.writeBuffer(pBuf, 0, pData);
      const s = sim, b = s.bg, [gx, gy, gz] = s.wg;
      const pass = enc.beginComputePass();
      const run = (pl, g, x, y, z) => { pass.setPipeline(pl.pipe); pass.setBindGroup(0, g0Sim); pass.setBindGroup(1, g); pass.dispatchWorkgroups(x, y, z); };
      run(pipes.advect, b.advect, gx, gy, gz);
      run(pipes.curl, b.curl, gx, gy, gz);
      run(pipes.forces, b.forces, gx, gy, gz);
      run(pipes.div, b.div, gx, gy, gz);
      for (let i = 0; i < pressureIters; i++) {
        run(pipes.pressure, b.prs01, gx, gy, gz);
        run(pipes.pressure, b.prs10, gx, gy, gz);
      }
      run(pipes.project, b.project, gx, gy, gz);
      pass.end();
      enc.copyTextureToTexture({ texture: s.vel1 }, { texture: s.vel0 }, s.dims);
      const ps = enc.beginComputePass();
      ps.setPipeline(pipes.stars.pipe); ps.setBindGroup(0, g0Sim); ps.setBindGroup(1, b.stars);
      ps.dispatchWorkgroups(Math.ceil(STAR_COUNT / 64));
      ps.end();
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
    S.exposure, S.nebDensity, stepCells, S.bloom,
    S.bloomThreshold, temporal, 0, 0,
    KEY_DIR[0], KEY_DIR[1], KEY_DIR[2], frame,
  ], 32);
  device.queue.writeBuffer(rBuf, 0, rData);

  const r = rt;
  const draw = (pl, g1, views, count = 3, inst = 1, clear = true) => {
    const pass = enc.beginRenderPass({ colorAttachments: views.map(v => ({ view: v, loadOp: clear ? 'clear' : 'load', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } })) });
    pass.setPipeline(pl.pipe); pass.setBindGroup(0, g0Render); if (g1) pass.setBindGroup(1, g1); pass.draw(count, inst); pass.end();
  };
  draw(pipes.astro, null, [r.astroCol.createView(), r.astroDepth.createView()]);
  draw(pipes.volume, volumeBG, [r.vol.createView()]);
  const odd = (histFrames & 1) === 1;
  draw(pipes.compose, odd ? r.bg.composeA : r.bg.composeB, [r.hdr.createView(), (odd ? r.histB : r.histA).createView()]);
  draw(pipes.starsDraw, starsDrawBG, [r.starsCol.createView()], 6, STAR_COUNT, true);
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

/* ---- Silence legacy WebGL2 star-bolts & spellfx glyphs while AS_ASTRO is active ---- */
const AS_IDS = ['cc_fallingstar', 'cc_omen', 'cc_orrery'];
function hookLegacyAstro() {
  if (typeof ccDrawProj === 'function' && !ccDrawProj._asHook) {
    const _d = ccDrawProj;
    ccDrawProj = function (pr) { if (pr && pr.k === 'star' && userEnabled && ready && !failed) return; return _d.apply(this, arguments); };
    ccDrawProj._asHook = 1;
  }
  if (typeof sfxBasicCC === 'function' && !sfxBasicCC._asHook) {
    const _b = sfxBasicCC;
    sfxBasicCC = function (pr) { if (pr && pr.k === 'star' && userEnabled && ready && !failed) return true; return _b.apply(this, arguments); };
    sfxBasicCC._asHook = 1;
  }
  if (typeof SFX_CUSTOM !== 'undefined' && typeof sfxRun === 'function') {
    for (const id of AS_IDS) {
      if (SFX_CUSTOM[id] && SFX_CUSTOM[id]._asHook) continue;
      const was = SFX_CUSTOM[id];
      const mine = function (C, pre) {
        if (userEnabled && ready && !failed) return;
        if (was) return was.apply(this, arguments);
        delete SFX_CUSTOM[id];
        try { return sfxRun(C, pre); } finally { SFX_CUSTOM[id] = mine; }
      };
      mine._asHook = 1;
      SFX_CUSTOM[id] = mine;
    }
  }
}

/* ---- Automatic renderView() hook (zero GPU work when no Astrologer spells are active!) ---- */
let hooked = false, lastNow = performance.now(), emptyFrames = 0, visState = false;
function hookRender() {
  if (hooked || typeof renderView !== 'function') return;
  hooked = true;
  hookLegacyAstro();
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
      tick(gPaused ? 0 : dtReal, RD.inv, RD.vp, st);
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
  registerTower, onStarBoltImpact, onFallingStar, onOmenZone, onOmenTrigger, onOrreryZone, onOrrerySyzygy, onOrreryLance,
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
if (typeof window !== 'undefined') window.AS_ASTRO = AS_ASTRO;
