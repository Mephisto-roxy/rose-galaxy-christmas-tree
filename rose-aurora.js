// rose-aurora.js — generated rose-particle canopy, continuous helix and heart topper.
// Plain local ES module. No imports, no external assets, no new visible canvas/UI.
// API: installRoseAurora(world, THREE_ADAPTER, options?) ->
//   { group, heartGroup, helixGroup, stats, update, refresh, dispose }

const TAU = Math.PI * 2;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function num(v, d) { return typeof v === 'number' && Number.isFinite(v) ? v : d; }
function lerp(a, b, t) { return a + (b - a) * t; }

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rng) {
  const u = Math.max(1e-9, rng());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * rng());
}

function growOf(tier) {
  if (!tier) return 1;
  const v = tier.grow !== undefined ? tier.grow : tier.stage !== undefined ? tier.stage : tier.progress;
  return typeof v === 'number' && Number.isFinite(v) ? clamp(v, 0, 1) : 1;
}

function readTier(t, index) {
  if (!t) return null;
  const p = t.position || t.pos || t;
  const radius = num(t.userData?.radius, num(t.radius, 0));
  const height = num(t.userData?.height, num(t.height, 0));
  if (!(radius > 0) || !(height > 0)) return null;
  return { index, x: num(p.x, 0), y: num(p.y, 0), z: num(p.z, 0), radius, height, grow: growOf(t) };
}

function snapshotTiers(world, fb) {
  const src = world && Array.isArray(world.tiers) ? world.tiers : null;
  const tiers = [];
  if (src) {
    for (let i = 0; i < src.length; i++) {
      const t = readTier(src[i], i);
      if (t) tiers.push(t);
    }
  }
  if (tiers.length) return { tiers, fromTiers: true };
  const n = Math.max(2, Math.round(num(fb.tiers, 8)));
  const H = Math.max(0.1, num(fb.height, 8));
  const R = Math.max(0.1, num(fb.radius, 2.8));
  const baseY = num(fb.baseY, 0);
  const x0 = num(fb.x, 0);
  const z0 = num(fb.z, 0);
  const th = (H * 1.28) / n;
  const topBase = baseY + H - th;
  const bottomBase = baseY + H * 0.02;
  const step = n > 1 ? (topBase - bottomBase) / (n - 1) : 0;
  for (let k = 0; k < n; k++) {
    const f = k / (n - 1);
    tiers.push({
      index: k, x: x0, y: topBase - k * step + th * 0.5, z: z0,
      radius: R * (0.2 + 0.8 * Math.pow(f, 0.9)), height: th, grow: 1,
    });
  }
  return { tiers, fromTiers: false };
}

function makeEnvelope(tiers) {
  let minY = Infinity, maxY = -Infinity, maxR = 0;
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    minY = Math.min(minY, t.y - t.height * 0.5);
    maxY = Math.max(maxY, t.y + t.height * 0.5);
    maxR = Math.max(maxR, t.radius);
  }
  function radiusAt(y) {
    let r = 0;
    for (let i = 0; i < tiers.length; i++) {
      const t = tiers[i];
      const top = t.y + t.height * 0.5;
      const rt = t.radius * clamp((top - y) / t.height, 0, 1);
      if (rt > r) r = rt;
    }
    return r;
  }
  return { minY, maxY, maxR, radiusAt, height: Math.max(1e-3, maxY - minY) };
}

function allocate(weights, total) {
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => (w / sum) * total);
  const out = raw.map(Math.floor);
  const rem = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < rem; k++) out[order[k % order.length][1]] += 1;
  return out;
}

function makeGlowTexture(T) {
  if (!T || !T.CanvasTexture || typeof document === 'undefined') return null;
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.25, 'rgba(255,255,255,0.9)');
    g.addColorStop(0.55, 'rgba(255,255,255,0.28)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    const tex = new T.CanvasTexture(c);
    tex.needsUpdate = true;
    return tex;
  } catch (err) {
    return null;
  }
}

function makePointsMaterial(T, tex, o) {
  const m = new T.PointsMaterial({
    size: o.size,
    sizeAttenuation: true,
    color: o.color !== undefined ? o.color : 0xffffff,
    vertexColors: !!o.vertexColors,
    transparent: true,
    opacity: o.opacity,
    depthWrite: false,
    depthTest: o.depthTest !== false,
    blending: T.AdditiveBlending,
    map: tex || null,
    alphaTest: tex ? 0.001 : 0,
    toneMapped: false,
  });
  if ('fog' in m) m.fog = false;
  m.userData.baseOpacity = o.opacity;
  return m;
}

function makeGeometry(T, pos, col) {
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('color', new T.BufferAttribute(new Float32Array(col), 3));
  return g;
}

function roseColor(rng, tip, dim) {
  const t = clamp(tip + (rng() - 0.5) * 0.22, 0, 1);
  let r, g, b;
  if (t < 0.45) {
    const k = t / 0.45;
    r = 0.72 + 0.28 * k;
    g = 0.24 + 0.28 * k;
    b = 0.44 + 0.26 * k;
  } else if (t < 0.8) {
    const k = (t - 0.45) / 0.35;
    r = 1;
    g = 0.52 + 0.24 * k;
    b = 0.70 + 0.18 * k;
  } else {
    const k = (t - 0.8) / 0.2;
    r = 1;
    g = 0.76 + 0.20 * k;
    b = 0.88 + 0.10 * k;
  }
  let lum = (0.58 + 0.41 * rng()) * (dim ? 0.77 : 1);
  if (rng() < 0.07) { lum = Math.min(1, lum * 1.3); g = Math.min(1, g + 0.18); b = Math.min(1, b + 0.1); }
  return [Math.min(1, r * lum), Math.min(1, g * lum), Math.min(1, b * lum)];
}

function strandPoint(s, t, R, H) {
  const m = s.main;
  if (!s.side) {
    const r = R * (0.03 + (m.len - 0.03) * t);
    const ang = m.a + m.bend * t * t;
    const y = H * 0.5 - H * (t + m.droop * t * t) + H * 0.026 * Math.sin(t * 9 + m.phase) * t;
    return { x: r * Math.cos(ang), y, z: r * Math.sin(ang), r, width: R * (0.012 + 0.05 * t) };
  }
  const mt = s.t0;
  const r0 = R * (0.03 + (m.len - 0.03) * mt);
  const a0 = m.a + m.bend * mt * mt;
  const y0 = H * 0.5 - H * (mt + m.droop * mt * mt) + H * 0.026 * Math.sin(mt * 9 + m.phase) * mt;
  const r = Math.min(R * 1.1, r0 + R * s.len * t);
  const ang = a0 + s.side * s.delta * t;
  const y = y0 - H * (0.018 + 0.045 * t + 0.075 * t * t) + H * 0.016 * Math.sin(t * 11 + m.phase) * t;
  return { x: r * Math.cos(ang), y, z: r * Math.sin(ang), r, width: R * (0.01 + 0.034 * t) };
}

function buildTierPoints(tier, maxR, budget, sparkleBudget, rng, T) {
  const R = tier.radius, H = tier.height;
  const branchCount = Math.max(12, Math.round(14 + 24 * (R / maxR)));
  const strands = [];
  for (let b = 0; b < branchCount; b++) {
    const a = (b / branchCount) * TAU + (rng() - 0.5) * (TAU / branchCount) * 0.6;
    const len = 0.76 + 0.34 * rng();
    const main = { a, len, bend: (rng() - 0.5) * 0.5, droop: 0.05 + 0.13 * rng(), phase: rng() * TAU };
    strands.push({ main, t0: 0, len, side: 0, delta: 0, weight: len });
    const twigs = 3 + Math.floor(rng() * 3);
    for (let w = 0; w < twigs; w++) {
      const t0 = 0.22 + 0.66 * rng();
      const side = rng() < 0.5 ? -1 : 1;
      const delta = 0.42 + 0.55 * rng();
      const tlen = (0.10 + 0.17 * rng()) * (1.05 - t0 * 0.45);
      strands.push({ main, t0, len: tlen, side, delta, weight: tlen * 0.6 });
    }
  }
  const branchBudget = Math.round(budget * 0.62);
  const counts = allocate(strands.map((s) => s.weight), branchBudget);
  const pos = [], col = [];
  for (let i = 0; i < strands.length; i++) {
    const s = strands[i];
    const n = counts[i];
    for (let j = 0; j < n; j++) {
      const t = clamp((j + rng()) / Math.max(1, n), 0.02, 1);
      const p = strandPoint(s, t, R, H);
      const w = p.width;
      pos.push(
        p.x + (rng() + rng() - 1) * w * 1.5,
        p.y + gauss(rng) * w * 0.85,
        p.z + (rng() + rng() - 1) * w * 1.5
      );
      const tip = clamp((p.r / R) * 0.72 + t * 0.34 + (rng() - 0.5) * 0.18, 0, 1);
      const c = roseColor(rng, tip, p.r < R * 0.35);
      col.push(c[0], c[1], c[2]);
    }
  }
  const fillBudget = Math.max(0, budget - branchBudget);
  for (let j = 0; j < fillBudget; j++) {
    const rr = R * Math.pow(rng(), 0.56) * (0.96 + 0.1 * rng());
    const ang = rng() * TAU;
    const coneY = H * 0.5 - H * (rr / R);
    const y = clamp(coneY - Math.pow(rng(), 1.5) * H * 0.34 + gauss(rng) * H * 0.06, -H * 0.66, H * 0.5);
    pos.push(rr * Math.cos(ang), y, rr * Math.sin(ang));
    const tip = clamp((rr / R) * 0.62 + ((y + H * 0.5) / H) * 0.28 + (rng() - 0.5) * 0.25, 0, 1);
    const c = roseColor(rng, tip, rr < R * 0.42);
    col.push(c[0] * 0.86, c[1] * 0.86, c[2] * 0.86);
  }
  const foliage = makeGeometry(T, pos, col);
  let sparkles = null;
  if (sparkleBudget > 0) {
    const sp = [], sc = [];
    for (let j = 0; j < sparkleBudget; j++) {
      const ang = rng() * TAU;
      const k = 0.5 + 0.56 * rng();
      const r = R * k;
      const y = clamp(H * 0.5 - H * k * (0.9 + 0.2 * rng()) - H * 0.03 * rng() + gauss(rng) * H * 0.035, -H * 0.68, H * 0.5);
      sp.push(r * Math.cos(ang), y, r * Math.sin(ang));
      const b = 0.75 + 0.25 * rng();
      sc.push(b, (0.82 + 0.12 * rng()) * b, (0.9 + 0.08 * rng()) * b);
    }
    sparkles = makeGeometry(T, sp, sc);
  }
  return { foliage, sparkles };
}

function buildHelix(T, env, rng, count, wraps) {
  const maxR = env.maxR;
  const h = env.height;
  const y0 = env.minY + h * 0.035;
  const y1 = env.maxY - h * 0.045;
  const gap = maxR * 0.045;
  const phase = 0.6;
  const cpos = [], ccol = [], hpos = [], hcol = [];
  const haloCount = Math.max(300, Math.round(count * 0.7));
  const radiusAt = (y, th) => {
    const mod = 0.55 + 0.6 * (0.5 + 0.5 * Math.sin(th * 2.3 + 0.7));
    return Math.max(maxR * 0.07, env.radiusAt(y) + gap * mod);
  };
  for (let i = 0; i < count; i++) {
    const f = count > 1 ? i / (count - 1) : 0;
    const y = lerp(y1, y0, f);
    const th = (1 - f) * wraps * TAU + phase;
    const r = radiusAt(y, th);
    cpos.push(
      r * Math.cos(th) + gauss(rng) * maxR * 0.008,
      y + gauss(rng) * h * 0.003,
      r * Math.sin(th) + gauss(rng) * maxR * 0.008
    );
    const b = 0.8 + 0.2 * rng();
    if (rng() < 0.4) ccol.push(b, (0.74 + 0.14 * rng()) * b, (0.84 + 0.1 * rng()) * b);
    else ccol.push(b, (0.34 + 0.16 * rng()) * b, (0.56 + 0.16 * rng()) * b);
  }
  for (let i = 0; i < haloCount; i++) {
    const f = haloCount > 1 ? i / (haloCount - 1) : 0;
    const y = lerp(y1, y0, f);
    const th = (1 - f) * wraps * TAU + phase;
    const r = radiusAt(y, th) + gauss(rng) * maxR * 0.012;
    hpos.push(r * Math.cos(th), y + gauss(rng) * h * 0.004, r * Math.sin(th));
    const b = 0.6 + 0.4 * rng();
    hcol.push(b, 0.22 * b, 0.48 * b);
  }
  return {
    core: makeGeometry(T, cpos, ccol),
    halo: makeGeometry(T, hpos, hcol),
    count: cpos.length / 3 + hpos.length / 3,
  };
}

function heartRaw(t) {
  const s = Math.sin(t);
  return {
    x: 16 * s * s * s,
    y: 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t),
  };
}

function insidePoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

function buildHeart(T, width, rng, fillTarget) {
  const N = 420;
  const pts = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < N; i++) {
    const p = heartRaw((i / N) * TAU);
    pts.push(p);
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const s = width / (maxX - minX);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const toLocal = (p) => ({ x: (p.x - cx) * s, y: (p.y - cy) * s });
  const local = pts.map(toLocal);
  const height = (maxY - minY) * s;
  const thick = width * 0.021;
  const cpos = [], ccol = [], hpos = [], hcol = [], fpos = [], fcol = [];
  for (let i = 0; i < N; i++) {
    const a = local[(i + N - 1) % N], b = local[i], c = local[(i + 1) % N];
    const tx = c.x - a.x, ty = c.y - a.y;
    const tl = Math.hypot(tx, ty) || 1;
    const nx = -ty / tl, ny = tx / tl;
    const base = 0.82 + 0.18 * rng();
    const hot = rng() < 0.35;
    for (let layer = -1; layer <= 1; layer++) {
      const off = layer * thick + (rng() - 0.5) * thick * 0.35;
      cpos.push(b.x + nx * off, b.y + ny * off, (rng() - 0.5) * width * 0.02);
      const gg = hot ? 0.78 + 0.12 * rng() : 0.42 + 0.18 * rng();
      const bb = hot ? 0.88 + 0.08 * rng() : 0.64 + 0.14 * rng();
      ccol.push(base, gg * base, bb * base);
    }
    hpos.push(b.x + (rng() - 0.5) * thick, b.y + (rng() - 0.5) * thick, (rng() - 0.5) * width * 0.03);
    hcol.push(base, 0.2 * base, 0.46 * base);
  }
  const poly = [];
  for (let i = 0; i < 64; i++) poly.push(toLocal(heartRaw((i / 64) * TAU)));
  let guard = 0;
  while (fpos.length / 3 < fillTarget && guard++ < 9000) {
    const x = (rng() - 0.5) * width * 1.04;
    const y = (rng() - 0.5) * height * 1.04;
    if (!insidePoly(x, y, poly)) continue;
    const b = 0.48 + 0.38 * rng();
    fpos.push(x, y, (rng() - 0.5) * width * 0.03);
    fcol.push(b, (0.35 + 0.2 * rng()) * b, (0.55 + 0.2 * rng()) * b);
  }
  return {
    core: makeGeometry(T, cpos, ccol),
    halo: makeGeometry(T, hpos, hcol),
    fill: makeGeometry(T, fpos, fcol),
    height,
    count: cpos.length / 3 + hpos.length / 3 + fpos.length / 3,
  };
}

export function installRoseAurora(world, T, options) {
  options = options || {};
  if (!T || !T.BufferGeometry || !T.BufferAttribute || !T.Points || !T.PointsMaterial || !T.Group) {
    throw new Error('installRoseAurora: missing THREE constructors');
  }
  const host = world && typeof world.add === 'function' ? world
    : world && world.root && typeof world.root.add === 'function' ? world.root
    : world && world.scene && typeof world.scene.add === 'function' ? world.scene : null;
  if (!host) throw new Error('installRoseAurora: world is not an Object3D');

  const gain = num(options.intensity, 1);
  const sizeScale = num(options.sizeScale, 1);
  const opts = {
    foliageCount: Math.max(0, Math.round(num(options.foliageCount, 72000))),
    sparkleCount: Math.max(0, Math.round(num(options.sparkleCount, 2200))),
    helixCount: Math.max(64, Math.round(num(options.helixCount, 2300))),
    helixWraps: Math.max(1, num(options.helixWraps, 5.5)),
    heartFill: Math.max(0, Math.round(num(options.heartFill, 940))),
    heartScale: Math.max(0.05, num(options.heartScale, 0.22)),
    seed: num(options.seed, 20261225),
    tierAnchor: options.tierAnchor || 'center',
    autoUpdate: options.autoUpdate !== false,
    gate: typeof options.gate === 'function' ? options.gate : null,
    growOf: typeof options.growOf === 'function' ? options.growOf : growOf,
    camera: options.camera || null,
    fallback: Object.assign({ baseY: 0, height: 8, radius: 2.8, tiers: 8 }, options.fallback || {}),
  };

  const rng = mulberry32(opts.seed);
  const tex = options.glowTexture || makeGlowTexture(T);
  const builtMats = [];
  let disposed = false;
  let raf = 0;
  let lastT = typeof performance !== 'undefined' ? performance.now() / 1000 : 0;
  let helixFade = 0;
  let heartFade = 0;
  let fromTiers = false;
  let autoRefreshTried = false;
  let rotorRoot = null;
  let helixRoot = null;
  let heartRoot = null;
  let tierEntries = [];
  let matRefs = null;
  let stats = {};

  function makePoints(geometry, material, order) {
    const p = new T.Points(geometry, material);
    p.frustumCulled = false;
    if (order) p.renderOrder = order;
    return p;
  }

  function teardownBuilt() {
    const roots = [rotorRoot, heartRoot];
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i];
      if (!root) continue;
      if (root.parent) root.parent.remove(root);
      root.traverse((o) => { if (o.isPoints && o.geometry) o.geometry.dispose(); });
    }
    rotorRoot = null; helixRoot = null; heartRoot = null; tierEntries = []; matRefs = null;
    for (let i = 0; i < builtMats.length; i++) builtMats[i].dispose();
    builtMats.length = 0;
  }

  function build() {
    teardownBuilt();
    const snap = snapshotTiers(world, opts.fallback);
    const tiers = snap.tiers;
    fromTiers = snap.fromTiers;
    const env = makeEnvelope(tiers);
    const unit = env.height;
    const maxR = env.maxR;
    const sz = (v) => v * sizeScale;

    const mats = {
      foliage: makePointsMaterial(T, tex, { size: sz(unit * 0.013), vertexColors: true, opacity: 0.86 * gain }),
      sparkle: makePointsMaterial(T, tex, { size: sz(unit * 0.018), vertexColors: true, opacity: 0.78 * gain }),
      helixCore: makePointsMaterial(T, tex, { size: sz(unit * 0.023), vertexColors: true, opacity: 0.87 * gain }),
      helixHalo: makePointsMaterial(T, tex, { size: sz(unit * 0.054), vertexColors: true, opacity: 0.29 * gain }),
      heartCore: makePointsMaterial(T, tex, { size: sz(unit * opts.heartScale * 0.079), vertexColors: true, opacity: 0.64 * gain }),
      heartHalo: makePointsMaterial(T, tex, { size: sz(unit * opts.heartScale * 0.16), vertexColors: true, opacity: 0.13 * gain }),
      heartFill: makePointsMaterial(T, tex, { size: sz(unit * opts.heartScale * 0.070), vertexColors: true, opacity: 0.70 * gain }),
    };
    matRefs = mats;
    for (const key in mats) builtMats.push(mats[key]);

    const rotor = new T.Group();
    rotor.name = 'RoseAuroraRotor';
    const spin = world && world.spin && typeof world.spin.add === 'function' ? world.spin : host;
    spin.add(rotor);
    rotorRoot = rotor;

    const weights = tiers.map((t) => Math.pow(t.radius, 1.15) * (0.6 + 0.4 * (t.height / (env.height / tiers.length))));
    const tierCounts = allocate(weights, opts.foliageCount);
    const sparkleCounts = allocate(weights, opts.sparkleCount);
    const anchor = opts.tierAnchor;
    const entries = [];
    let foliageTotal = 0;
    let sparkleTotal = 0;
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i];
      const built = buildTierPoints(tier, maxR, tierCounts[i], sparkleCounts[i], rng, T);
      const anchorOffset = anchor === 'base' ? tier.height * 0.5 : anchor === 'top' ? -tier.height * 0.5 : 0;
      const holder = new T.Group();
      const fPts = makePoints(built.foliage, mats.foliage, 0);
      holder.add(fPts);
      let sPts = null;
      if (built.sparkles) {
        sPts = makePoints(built.sparkles, mats.sparkle, 2);
        holder.add(sPts);
        sparkleTotal += built.sparkles.getAttribute('position').count;
      }
      holder.position.set(tier.x, tier.y + anchorOffset, tier.z);
      rotor.add(holder);
      entries.push({ holder, foliage: fPts, sparkles: sPts, index: tier.index, snapshot: tier, anchorOffset });
      foliageTotal += built.foliage.getAttribute('position').count;
    }
    tierEntries = entries;

    const helixBuilt = buildHelix(T, env, rng, opts.helixCount, opts.helixWraps);
    const hRoot = new T.Group();
    hRoot.name = 'RoseAuroraHelix';
    hRoot.add(makePoints(helixBuilt.halo, mats.helixHalo, 14), makePoints(helixBuilt.core, mats.helixCore, 15));
    rotor.add(hRoot);
    helixRoot = hRoot;

    const hb = buildHeart(T, unit * opts.heartScale, rng, opts.heartFill);
    const heart = new T.Group();
    heart.name = 'RoseAuroraHeart';
    heart.add(
      makePoints(hb.fill, mats.heartFill, 18),
      makePoints(hb.halo, mats.heartHalo, 19),
      makePoints(hb.core, mats.heartCore, 20)
    );
    let tipY = -Infinity;
    let topTier = tiers[0];
    for (let i = 0; i < tiers.length; i++) {
      const y = tiers[i].y + tiers[i].height * 0.5;
      if (y > tipY) { tipY = y; topTier = tiers[i]; }
    }
    heart.position.set(topTier.x, tipY + unit * 0.045 + hb.height * 0.5, topTier.z);
    host.add(heart);
    heartRoot = heart;

    stats = {
      tiers: tiers.length,
      foliage: foliageTotal,
      sparkles: sparkleTotal,
      helixCore: helixBuilt.core.getAttribute('position').count,
      helixHalo: helixBuilt.halo.getAttribute('position').count,
      heart: hb.count,
      total: foliageTotal + sparkleTotal + helixBuilt.count + hb.count,
      wraps: opts.helixWraps,
      heartHeight: hb.height,
    };
  }

  function update(nowSec) {
    if (disposed || !rotorRoot || !matRefs) return;
    const now = typeof nowSec === 'number' ? nowSec : (typeof performance !== 'undefined' ? performance.now() / 1000 : 0);
    let dt = now - lastT;
    if (!(dt > 0) || dt > 0.25) dt = 1 / 60;
    lastT = now;

    const state = (world && world.state) || {};
    let wantHelix, wantHeart;
    if (opts.gate) {
      const g = opts.gate(state, world) || {};
      wantHelix = g.spiral !== undefined ? !!g.spiral : !!state.lights;
      wantHeart = g.heart !== undefined ? !!g.heart : !!state.star;
    } else {
      wantHelix = !!state.lights;
      wantHeart = !!state.star;
    }
    const k = 1 - Math.exp(-dt * 7);
    helixFade += ((wantHelix ? 1 : 0) - helixFade) * k;
    heartFade += ((wantHeart ? 1 : 0) - heartFade) * k;
    if (!state.ground) { helixFade = 0; heartFade = 0; }

    if (helixRoot) {
      helixRoot.visible = helixFade > 0.01;
      const reveal = clamp((world.time - world.lightsBorn) / 2.8, 0, 1);
      for (const points of helixRoot.children) {
        const count = points.geometry.getAttribute('position').count;
        points.geometry.setDrawRange(0, Math.ceil(count * reveal));
      }
      const pulse = 0.9 + 0.1 * Math.sin(now * 2.3);
      matRefs.helixCore.opacity = matRefs.helixCore.userData.baseOpacity * helixFade * pulse;
      matRefs.helixHalo.opacity = matRefs.helixHalo.userData.baseOpacity * helixFade * (0.85 + 0.15 * Math.sin(now * 1.9 + 1));
    }
    if (heartRoot) {
      heartRoot.visible = heartFade > 0.01;
      const ph = (((now % 1.15) + 1.15) % 1.15) / 1.15;
      const beat = Math.exp(-Math.pow((ph - 0.1) / 0.055, 2)) + 0.55 * Math.exp(-Math.pow((ph - 0.3) / 0.07, 2));
      heartRoot.scale.setScalar(1 + 0.055 * beat * heartFade);
      if (opts.camera && opts.camera.position && typeof heartRoot.lookAt === 'function') heartRoot.lookAt(opts.camera.position);
      matRefs.heartCore.opacity = matRefs.heartCore.userData.baseOpacity * heartFade * (0.9 + 0.1 * beat);
      matRefs.heartHalo.opacity = matRefs.heartHalo.userData.baseOpacity * heartFade * (0.85 + 0.25 * beat);
      matRefs.heartFill.opacity = matRefs.heartFill.userData.baseOpacity * heartFade;
    }
    matRefs.foliage.opacity = matRefs.foliage.userData.baseOpacity * (0.94 + 0.06 * Math.sin(now * 1.7));
    matRefs.sparkle.opacity = matRefs.sparkle.userData.baseOpacity * (0.74 + 0.26 * Math.sin(now * 3.1));

    const live = world && Array.isArray(world.tiers) ? world.tiers : null;
    if (!fromTiers && !autoRefreshTried && live && live.length) {
      autoRefreshTried = true;
      refresh();
      return;
    }
    for (let i = 0; i < tierEntries.length; i++) {
      const e = tierEntries[i];
      let x = e.snapshot.x, y = e.snapshot.y + e.anchorOffset, z = e.snapshot.z, g = 1;
      const lt = fromTiers && live ? live[e.index] : null;
      if (lt) {
        const p = lt.position || lt.pos || lt;
        x = num(p.x, e.snapshot.x);
        y = num(p.y, e.snapshot.y) + e.anchorOffset;
        z = num(p.z, e.snapshot.z);
        g = clamp(num(opts.growOf(lt), 1), 0, 1);
      }
      const s = g;
      e.holder.position.set(x, y, z);
      e.holder.scale.setScalar(s);
      e.holder.visible = g > 0.015;
    }
  }

  function refresh() {
    if (disposed) return;
    build();
    lastT = typeof performance !== 'undefined' ? performance.now() / 1000 : lastT;
    update(lastT);
  }

  function tick() {
    if (disposed) return;
    raf = requestAnimationFrame(tick);
    update();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
    raf = 0;
    teardownBuilt();
    if (tex && tex !== options.glowTexture && typeof tex.dispose === 'function') tex.dispose();
  }

  build();
  update();
  if (opts.autoUpdate && typeof requestAnimationFrame === 'function') raf = requestAnimationFrame(tick);

  return {
    get group() { return rotorRoot; },
    get heartGroup() { return heartRoot; },
    get helixGroup() { return helixRoot; },
    get stats() { return stats; },
    get glowTexture() { return tex; },
    update,
    refresh,
    dispose,
  };
}
