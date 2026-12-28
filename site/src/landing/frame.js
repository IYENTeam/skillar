// One pure function: (scroll position, story time, stage size, drag offsets) -> nodes and edges.
import { AG, SK, SKILLS, JOBS, ASK } from './data.js'
import { scene, isSmall, clamp, ease, seg, lerp } from './layout.js'

// all times below are story seconds; main.js plays SPEED of them per real second
export const SPEED = 1.5, LOOP = 12, INTRO = 0.7
const GAP = LOOP / JOBS.length
// scroll plan in stage heights: how long each scene rests, how long the change to the next takes
const HOLD = [0.147, 0.267, 0.5, 0.567, 0.4, 0.367, 0.3], MOVE = 0.333
export const STARTS = HOLD.map((_, i) => HOLD.slice(0, i).reduce((a, b) => a + b + MOVE, 0))
export const TOTAL = STARTS[6] + HOLD[6]

export function where(s) {
  let i = 6
  while (i > 0 && s < STARTS[i]) i--
  const into = s - STARTS[i]
  return { i, q: clamp(into / HOLD[i]), m: i === 6 ? 0 : clamp((into - HOLD[i]) / MOVE) }
}

// springs written as plain functions of time, so a frame never depends on the one before
export const settle = (t, f = 1.7, d = 7) => (t <= 0 ? 1 : Math.exp(-d * t) * Math.cos(f * 2 * Math.PI * t))
export const wobble = (t, f = 3, d = 5.5) => (t <= 0 ? 0 : Math.exp(-d * t) * Math.sin(f * 2 * Math.PI * t))
const sine = t => 0.5 - Math.cos(clamp(t) * Math.PI) / 2
const out3 = t => 1 - (1 - clamp(t)) ** 3

// one request, by its own age in seconds
const RUN = 0.36, ASKED = 0.1, SCAN = [0.44, 0.74], LIFT = 0.74, FLY = [0.82, 1.22], DOCK = 1.22, READ = 2.3
const bead = (a, from, run, r, back) => ({ t: (a - from) / run, r, back })
const job = a => ({
  bub: seg(a, 0, 0.15) * (1 - seg(a, 1.65, 1.85)),
  // out goes the request, then the skill's text streams back while the agent reads it
  beads: [bead(a, ASKED, RUN, 1), bead(a, 0.4, 0.4, 0.5), bead(a, 0.62, 0.4, 0.5), bead(a, 1.3, 0.42, 0.55, 1), bead(a, 1.56, 0.42, 0.55, 1), bead(a, 1.84, 0.44, 0.55, 1)].filter(b => b.t > 0 && b.t < 1),
  scan: clamp((a - SCAN[0]) / (SCAN[1] - SCAN[0])), scanO: seg(a, SCAN[0], SCAN[0] + 0.05) * (1 - seg(a, 0.72, 0.8)),
  lit: seg(a, 0.7, 0.76) * (1 - seg(a, 1.2, 1.4)),
  lift: out3((a - LIFT) / 0.1), fly: sine((a - FLY[0]) / (FLY[1] - FLY[0])),
  chip: seg(a, LIFT, LIFT + 0.04) * (1 - seg(a, 3.1, 3.3)), dock: a - DOCK, a,
})

const PORT = { claude: -96, cursor: 0, openclaw: 96, codex: -56, gemini: 56 }
export function curve(a, b, port = 0) {
  const dx = b.x - a.x, dy = b.y - a.y
  const flat = Math.abs(dx) - b.w / 2 > Math.abs(dy) - b.h / 2
  if (flat) {
    const s = Math.sign(dx), x0 = a.x + s * (a.w / 2 + 6), x1 = b.x - s * b.w / 2, y1 = b.y + port, d = (x1 - x0) * 0.52
    return [[x0, a.y], [x0 + d, a.y], [x1 - d, y1], [x1, y1]]
  }
  const s = Math.sign(dy), gap = s > 0 && a.lb ? 30 * a.k : 6
  const y0 = a.y + s * (a.h / 2 + gap), y1 = b.y - s * b.h / 2, x1 = clamp(a.x, b.x - b.w * 0.36, b.x + b.w * 0.36), d = (y1 - y0) * 0.55
  return [[a.x, y0], [a.x, y0 + d], [x1, y1 - d], [x1, y1]]
}
export const at = (p, t) => { const r = 1 - t; return [0, 1].map(c => r ** 3 * p[0][c] + 3 * r * r * t * p[1][c] + 3 * r * t * t * p[2][c] + t ** 3 * p[3][c]) }

// what a node shows, as opposed to where it is: never blended with a side that is not visible
const FACE = new Set(['c', 'd', 'r', 'v', 'l', 'w1', 'p', 'lb', 'ls'])
const travel = t => ease(t) + 0.05 * Math.sin(clamp((t - 0.55) / 0.45) * Math.PI)
function mix(a, b, m, W) {
  const o = {}, ids = Object.keys(a)
  ids.forEach((id, j) => {
    let A = a[id], B = b[id]
    // icons come and go at the edge nearest to them, never across the middle
    const side = n => n.x + (n.x < W / 2 ? -1 : 1) * W * 0.12
    if (AG.includes(id)) { if (A.o === 0 && B.o) A = { ...B, x: side(B), o: 0 }; else if (B.o === 0 && A.o) B = { ...A, x: side(A), o: 0 } }
    const t = clamp(m * 1.2 - 0.2 * (j / ids.length)), e = travel(t), f = ease(t)
    o[id] = { ...A }
    for (const k of new Set([...Object.keys(A), ...Object.keys(B)])) {
      const x = A[k] ?? 0, y = B[k] ?? 0
      o[id][k] = k === 'z' ? (m < 0.5 ? x : y)
        : k === 'o' ? (y === 0 ? x * clamp(1 - m * 2.1) : x === 0 ? y * clamp(m * 2.6 - (id === 'hub' ? 0.55 : 0.75)) : lerp(x, y, f))
        : FACE.has(k) || k === 'lit' || k === 'dim' ? (A.o === 0 ? y : B.o === 0 ? x : lerp(x, y, f))
        : lerp(x, y, e)
    }
  })
  return o
}

export function frame({ s, T, W, H, off, still }) {
  let { i, q, m } = where(s)
  if (still) { if (m > 0.5) { i++; q = 1 } m = 0; q = 1 }
  const e = ease(m), small = isSmall(W, H)
  let n = scene(i, W, H, q)
  if (m > 0) n = mix(n, scene(i + 1, W, H, 0), m, W)

  // drag and the pull of the pointer
  const lag = {}
  for (const id in off) {
    const o = off[id]; if (!n[id]) continue
    for (const k of id === 'hub' ? ['hub', ...SK] : [id]) { n[k].x += o.x; n[k].y += o.y }
    lag[id] = [o.lx, o.ly]
  }

  // arrival: icons spring in from outside the screen, cards rise one after another
  const intro = i === 0 && !still && T < INTRO + 0.4
  if (intro) {
    ;['claude', 'codex', 'cursor', 'gemini', 'openclaw'].forEach((id, j) => {
      const v = settle(T - j * 0.03, 1.6, 10), A = n[id], dir = A.x < W / 2 - 1 ? -1 : A.x > W / 2 + 1 ? 1 : 0
      if (dir) A.x += dir * v * (dir < 0 ? A.x + A.w : W - A.x + A.w); else A.y += v * (H - A.y + A.h)
    })
    n.hub.y += 22 * settle(T + 0.04, 1.6, 11)
    SK.forEach((id, j) => { n[id].o *= seg(T, j * 0.03, 0.1 + j * 0.03); n[id].y += 30 * settle(T - j * 0.03, 1.6, 10) })
  }

  const E = {}, edge = (id, a, b, o, more, port) => { E[id] = { a, b, o, p: curve(n[a], n[b], port), ...more }; const l = lag[a]; if (l) { const p = E[id].p; p[1][0] += l[0]; p[1][1] += l[1]; p[2][0] += l[0] * 0.45; p[2][1] += l[1] * 0.45 } }
  // lines fade out early in a change and return late, so they never whip across the screen
  const show = k => (i === k ? 1 - clamp(m * 2.6) : i + 1 === k ? clamp(m * 2.6 - 1.6) : 0)
  const bub = {}
  for (const id of AG) edge('p-' + id, id, 'pr', 0, {})
  edge('v-claude', 'claude', 'two', 0, {})
  n.scan = { x: 0, y: 0, w: n.pr.w, h: n.pr.h, k: n.pr.k, o: 0, z: 16 }
  JOBS.forEach((_, j) => { n['fly' + j] = { x: 0, y: 0, w: 10, h: 10, k: 1, o: 0, z: 30 } })

  const lines = Math.max(show(0), show(6)), u = n.claude.k, h0 = show(0)
  for (const id of AG) edge('h-' + id, id, 'hub', lines, {}, small ? 0 : PORT[id] * u)
  if (intro) ['claude', 'codex', 'cursor', 'gemini', 'openclaw'].forEach((id, j) => { E['h-' + id].draw = sine((T - 0.28 - j * 0.05) / 0.26) })
  if (h0 > 0) {
    const now = T - INTRO
    JOBS.forEach((J, j) => {
      const start = j * GAP
      let a = now < start ? -1 : (now - start) % LOOP
      if (still) a = j < 2 ? 2.6 : -1
      if (a < 0 || a > 3.4) return
      const f = job(a), A = n[J.who], C = n[J.skill], L = E['h-' + J.who], side = A.x < n.hub.x ? 1 : -1
      const top = !small || A.y < n.hub.y
      if (still) Object.assign(f, { bub: 1, lit: 1 })
      if (top && f.bub > 0) bub[J.who] = { o: f.bub * h0, under: !small && (J.who === 'cursor' || J.who === 'gemini'), side, text: J.ask }
      L.beads = small ? f.beads.map(b => ({ ...b, r: b.r * 0.62 })) : f.beads; L.ring = clamp((a - ASKED - RUN) / 0.3)
      C.lit = Math.max(C.lit, f.lit * h0)

      // the search: a frame sweeps the list from the far end, slows down and settles on the match
      if (f.scanO > 0 && !still) {
        const at = SK.indexOf(J.skill), from = at >= 2 ? at - 2 : at + 2, z = f.scan
        // whole cards only: it hops, so the frame never cuts through words
        const pos = Math.round(from + (at - from) * (1 - (1 - z) ** 1.6))
        Object.assign(n.scan, { x: C.x, y: n[SK[pos]].y, o: f.scanO * h0 })
      }

      // the line gives under the load: a ripple for the request, a sag for the card, a twang at the end
      const LEG = clamp(Math.hypot(C.x - L.p[3][0], C.y - L.p[3][1]) / (Math.hypot(C.x - L.p[3][0], C.y - L.p[3][1]) + Math.hypot(L.p[3][0] - L.p[0][0], L.p[3][1] - L.p[0][1])), 0.25, 0.46)
      const load = f.fly > LEG && f.fly < 1 ? (f.fly - LEG) / (1 - LEG) : 0
      const amp = small ? 10 : 40 * u
      const sag = amp * Math.sin(load * Math.PI) + amp * 0.75 * wobble(f.dock, 3.6, 6) + amp * 0.22 * wobble(a - ASKED - 0.08, 3, 5)
      const c = Math.abs(L.p[3][0] - L.p[0][0]) > Math.abs(L.p[3][1] - L.p[0][1]) ? 1 : 0
      L.p[1][c] += sag * (0.55 + 0.75 * load); L.p[2][c] += sag * (1.3 - 0.75 * load)
      L.moving = (f.beads.length > 0 || load > 0 || Math.abs(amp * 0.75 * wobble(f.dock, 3.6, 6)) > 0.6 || (f.dock >= -1e-6 && f.dock < 0.35))

      // the copy leaves its card, shrinks along the line and lands on the icon
      if (f.chip > 0) {
        const name = SKILLS[J.skill].name, pw = small ? 28 + name.length * 6.2 : 44 + name.length * 9, ph = small ? 29 : 38, z = small ? C.k / 0.74 : u
        const w = pw * z, h = ph * z, p = L.p
        const dock = !small ? [A.x + side * (A.w / 2 + w / 2 - 14 * u), A.y] : top ? [A.x + side * (A.w / 2 + w / 2 - 9), A.y + A.h * 0.2] : [A.x, A.y - A.h / 2 - 2]
        const x0 = C.x, y0 = C.y - 9 * u * f.lift
        let x, y
        if (f.fly < LEG) {
          const r = f.fly / LEG, k = p[3], c1 = [lerp(x0, k[0], 0.55), y0]
          x = (1 - r) ** 2 * x0 + 2 * r * (1 - r) * c1[0] + r * r * k[0]; y = (1 - r) ** 2 * y0 + 2 * r * (1 - r) * c1[1] + r * r * k[1]
        } else [x, y] = at(p, 1 - load)
        if (f.fly >= 1) { x = dock[0]; y = dock[1] }
        const land = clamp((f.fly - 0.72) / 0.28), g = land * land * (3 - 2 * land)
        x = lerp(x, dock[0], g); y = lerp(y, dock[1], g)
        const shrink = sine(f.fly / 0.62)
        Object.assign(n['fly' + j], {
          x, y, w, h, k: small ? C.k : u, o: f.chip * h0, name, desc: SKILLS[J.skill].desc, cw: C.w, ch: C.h,
          big: lerp(1 + 0.035 * f.lift, w / C.w, shrink), pill: 1 - clamp(shrink * 2.4 - 1.1), rot: -side * 5 * Math.sin(clamp(f.fly / 0.9) * Math.PI),
          pop: 1 + 0.09 * wobble(f.dock, 3.2, 8),
        })
        L.used = Math.max(L.used || 0, clamp(load || (f.fly >= 1 ? 1 : 0)) * f.chip * h0)
      }
      // press and bounce
      const hit = wobble(f.dock + 0.02, 3.2, 8)
      A.sx = 1 - 0.13 * hit + 0.06 * wobble(a, 3.2, 9); A.sy = 1 - 0.17 * hit + 0.06 * wobble(a, 3.2, 9)
    })
  }

  // the same request, slowed down and driven by the scroll
  const carry = (a, t, to) => {
    const A = n[a], C = n.pr, L = E['p-' + a], z = small ? 0.95 : u, w = (small ? 96 : 134) * z, h = (small ? 29 : 38) * z, g = sine(t), dx = Math.abs(L.p[3][0] - L.p[0][0]) > Math.abs(L.p[3][1] - L.p[0][1])
    const sag = (small ? 12 : 34 * u) * (Math.sin(g * Math.PI) + 0.7 * wobble((t - 1) * 0.5, 3, 6)), c = dx ? 1 : 0
    if (!(small && to)) { L.p[1][c] += sag * (0.6 + 0.6 * g); L.p[2][c] += sag * (1.2 - 0.6 * g) }
    const [x, y] = at(L.p, 1 - g * 0.94), k = clamp((g - 0.8) / 0.2), side = A.x < C.x ? 1 : -1
    const dock = to || (dx ? [A.x + side * (A.w / 2 + w / 2 - 14 * z), A.y] : A.y < C.y ? [A.x + side * (A.w / 2 + w / 2 - 9), A.y + A.h * 0.2] : [A.x, A.y - A.h / 2])
    const hit = wobble((t - 1) * 0.55 + 0.02, 3, 7); A.sx = 1 - 0.13 * hit; A.sy = 1 - 0.17 * hit
    return { x: lerp(x, dock[0], k), y: lerp(y, dock[1], k), w, h, k: small ? 0.74 : u, z: 30, cw: C.w, ch: C.h, big: lerp(1, w / C.w, sine(g / 0.55)), pill: 1 - clamp(sine(g / 0.55) * 2.4 - 1.1), rot: -side * 5 * Math.sin(g * Math.PI), pop: 1 + 0.08 * hit }
  }
  if (i === 1 || (i === 0 && m > 0)) n.pr.read = i === 1 ? q * 2 : 0
  const s2 = show(2)
  if (s2) {
    const z = i === 2 ? q : 0
    bub.claude = { o: s2 * (i === 2 ? 1 : s2), side: 1, big: 1, text: ASK }
    edge('p-claude', 'claude', 'pr', s2, { beads: [bead(z, 0.02, 0.2, 1), bead(z, 0.14, 0.2, 0.6)].filter(b => b.t > 0 && b.t < 1), used: clamp((z - 0.58) / 0.2) })
    // on a phone the line runs down the margin instead of behind the other cards
    if (small) { const A = n.claude, P = n.pr, y0 = A.y + A.h / 2 + 30 * A.k; E['p-claude'].p = [[A.x, y0], [A.x, lerp(y0, P.y, 0.9)], [A.x, P.y], [P.x - P.w / 2, P.y]] }
    if (i === 2 && z > 0.16 && z < 0.5) {
      const w = (z - 0.18) / 0.26, order = ['frontend', 'review', 'pr', 'git', 'docs'], c = clamp(w), pos = Math.round(2 * (1 - (1 - c) ** 2.2))
      Object.assign(n.scan, { x: n.pr.x, y: n[order[pos]].y, w: n.pr.w, h: n.pr.h, k: n.pr.k, o: seg(z, 0.16, 0.2) * (1 - seg(z, 0.44, 0.49)) })
    }
    if (z > 0.56) { const A = n.claude; Object.assign(n.fly0, carry('claude', (z - 0.58) / 0.22, small ? [A.x + A.w / 2 + 40 * A.k, A.y + A.h * 0.2] : null), { o: s2 * seg(z, 0.56, 0.59) }) }
  }
  const s3 = show(3)
  if (s3) {
    const turn = ['claude', 'cursor', 'openclaw', 'gemini', 'codex'], z = (i === 3 ? q : 0) * 5, j = Math.min(4, Math.floor(z)), part = Math.min(1, z - j)
    turn.forEach((id, k) => edge('p-' + id, id, 'pr', s3, { used: k < j ? 0.0 : k === j ? clamp(part / 0.5) : 0 }))
    // here the copy leaves already small: at full card size it would cover the icons
    if (i === 3) Object.assign(n.fly0, carry(turn[j], part / 0.5), { big: (1.25 - 0.25 * clamp(part / 0.5)) * (small ? 96 * 0.95 : 134 * u) / n.pr.w, o: s3 * seg(part, 0, 0.06) * (j === 4 ? 1 : 1 - seg(part, 0.9, 1)), pill: 0 })
  }
  const s4 = show(4)
  if (s4 && i === 4) AG.forEach((id, j) => { const near = clamp(1 - Math.abs(n.hub.hl - j) * 1.6); n[id].sx = n[id].sy = 1 + 0.16 * Math.sin(near * Math.PI * 0.5) })
  const s5 = show(5)
  if (s5) {
    const z = i === 5 ? q : 0, f = clamp((z - 0.45) / 0.17), kick = 26 * (small ? 0.4 : u) * wobble((z - 0.45) * 1.6, 2.6, 5), c = small ? 0 : 1
    edge('p-claude', 'claude', 'pr', s5, { used: sine(f), beads: f > 0 && f < 1 ? [{ t: f, r: 1 }] : [] }); edge('v-claude', 'claude', 'two', s5, { used: 1 - sine(f) })
    for (const id of ['p-claude', 'v-claude']) { E[id].p[1][c] += kick; E[id].p[2][c] += kick }
    const hit = wobble((z - 0.6) * 1.4, 3, 7); n.claude.sx = 1 - 0.1 * hit; n.claude.sy = 1 - 0.13 * hit
  }
  if (show(6) && !still) AG.forEach((id, j) => {
    const a = (T * 0.6 + j * 0.37) % 2, L = E['h-' + id]; L.beads = a < 0.62 ? [{ t: a / 0.62, r: small ? 0.6 : 0.85 }] : []; L.ring = clamp((a - 0.62) / 0.4)
  })
  return { n, E, bub, i, q, m, e }
}
