// Where every node stands in each scene. x,y are centres; k scales the text inside.
// Content weights: skills c=card d=document r=row v=version, hub l=library w=product window p=plate.
import { AG, SK } from './data.js'

const cl = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v))
export const clamp = cl
export const ease = t => { t = cl(t); return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2 }
export const seg = (t, a, b) => ease((t - a) / (b - a))
export const lerp = (a, b, t) => a + (b - a) * t
const step = q => { const z = cl(q * 5, 0, 4.999), j = Math.floor(z); return Math.min(4, j + seg(z - j, 0.7, 1)) }

const agent = (x, y, w, o = 1, more) => ({ x, y, w, h: w, k: 1, o, z: 20, lb: 1, ls: 0, ...more })
const skill = (x, y, w, h, k, o = 1, more) => ({ x, y, w, h, k, o, z: 10, c: 1, d: 0, r: 0, v: 0, lit: 0, dim: 0, ...more })
const hub = (x, y, w, h, k, o = 1, more) => ({ x, y, w, h, k, o, z: 1, l: 0, w1: 0, p: 0, hl: 0, ...more })

export const isSmall = (W, H) => W < 900 && W <= H * 1.25
export const unit = (W, H) => isSmall(W, H) ? cl(Math.min(W / 390, H / 780), 0.72, 1.3) : cl(Math.min(W / 1440, H / 900), 0.42, 1.3)
export function scene(i, W, H, q) {
  return isSmall(W, H) ? phone(i, W, H, q) : desk(i, W, H, q)
}

function desk(i, W, H, q) {
  const u = unit(W, H), X = W / 2, M = H / 2
  const n = {}
  const A = (id, x, y, w, o, m) => { n[id] = agent(X + x * u, y, w * u, o, { k: u, ...m }) }
  const S = (id, x, y, w, h, k, o, m) => { n[id] = skill(X + x * u, y, w * u, h * u, k * u, o, m) }
  const spare = H - 900 * u
  const home = (dy = 0) => {
    const y = v => v * u + spare / 2 + dy
    A('claude', -474, y(500), 112); A('codex', 474, y(500), 112)
    A('cursor', -610, y(686), 88); A('gemini', 610, y(686), 88); A('openclaw', -420, y(790), 88)
  }
  if (i === 0) {
    const y = v => v * u + spare / 2
    home()
    n.hub = hub(X, y(604), 440 * u, 500 * u, u, 1, { l: 1 })
    SK.forEach((id, j) => S(id, 0, y(462 + j * 81), 392, 70, 1, 1, { z: id === 'pr' ? 15 : 10 }))
    S('two', 0, y(543), 132, 38, 1, 0, { c: 0, r: 1 })
  }
  if (i === 1) {
    A('claude', -1000, M, 112, 0); A('cursor', -1100, M, 88, 0); A('openclaw', -950, M + 200 * u, 88, 0)
    A('codex', 1000, M, 112, 0); A('gemini', 1100, M, 88, 0)
    n.hub = hub(X + 280 * u, M, 700 * u, 800 * u, u * 1.4, 0, { l: 1 })
    SK.forEach((id, j) => S(id, 280 + [30, 0, 58, 84, 108][j], M + [-20, 14, -38, -54, -68][j] * u * (0.5 + 0.8 * q), 580, 650, 1.25, [0.9, 1, 0.65, 0.4, 0.2][j], { c: id === 'pr' ? 0 : 0, d: id === 'pr' ? 1 : 0, z: 14 - [1, 0, 2, 3, 4][j] }))
    S('two', 280, M, 580, 650, 1, 0, { c: 0, r: 1 })
  }
  if (i === 2) {
    const f = seg(q, 0.48, 0.62)
    A('claude', -400, M + 130 * u, 148, 1); A('cursor', -1100, M, 88, 0); A('openclaw', -950, M + 200 * u, 88, 0)
    A('codex', 1000, M, 112, 0); A('gemini', 1100, M, 88, 0)
    n.hub = hub(X + 300 * u, M, 560 * u, 700 * u, u, 0, { l: 0 })
    const order = ['frontend', 'review', 'pr', 'git', 'docs']
    order.forEach((id, j) => {
      const y = M + 30 * u + (j - 2) * 112 * u
      if (id === 'pr') S(id, 330 - 70 * f, y, 400 + 110 * f, 78 + 34 * f, 1.08 + 0.42 * f, 1, { lit: f, z: 16 })
      else S(id, 330 + 36 * f, y + (j < 2 ? -1 : 1) * 14 * f * u, 400, 78, 1.08, 1, { dim: f })
    })
    S('two', 330, M + 30 * u, 132, 38, 1, 0, { c: 0, r: 1 })
  }
  if (i === 3) {
    const y = M + 40 * u, a = Math.min(4, Math.floor(q * 5))
    const P = { claude: [-470, -70], cursor: [-360, 190], openclaw: [0, 262], gemini: [360, 190], codex: [470, -70] }
    const turn = ['claude', 'cursor', 'openclaw', 'gemini', 'codex']
    for (const id of AG) { const on = turn[a] === id; A(id, P[id][0], y + P[id][1] * u, on ? 124 : 92, 1, { on: on ? 1 : 0 }) }
    n.hub = hub(X, y, 420 * u, 150 * u, u, 0)
    SK.forEach(id => S(id, 0, y, 400, 118, 1.42, id === 'pr' ? 1 : 0, id === 'pr' ? { lit: 1 } : {}))
    S('two', 0, y, 200, 50, 1, 0, { c: 0, r: 1 })
  }
  if (i === 4) {
    const wx = X + 178 * u, wy = M + 16 * u, L = 178 - 490, T = wy - 306 * u
    n.hub = hub(wx, wy, 980 * u, 612 * u, u, 1, { w1: 1, hl: step(q) })
    const row = j => T + (176 + j * 82 + 41) * u
    AG.forEach((id, j) => A(id, L + 62, row(j), 46, 1, { lb: 0, ls: 1 }))
    const own = { pr: 0, two: 1, frontend: 2, docs: 3, review: 4, git: 4 }
    for (const id in own) S(id, L + 806, row(own[id]), 226, 44, 1, id === 'git' ? 0 : 1, { c: 0, r: 1 })
  }
  if (i === 5) {
    const f = seg(q, 0.45, 0.62)
    A('claude', -500, M + 10 * u, 140, 1); A('cursor', -1100, M, 60, 0); A('openclaw', -950, M + 200 * u, 60, 0)
    A('codex', -1000, M - 200 * u, 60, 0); A('gemini', -1100, M, 60, 0)
    n.hub = hub(X - 100 * u, M, 600 * u, 500 * u, u, 0)
    SK.forEach(id => S(id, -80, M + 120 * u, 384, 176, 1.1, id === 'pr' ? 1 : 0, { c: 0, v: 1, lit: id === 'pr' ? f : 0 }))
    S('two', -80, M - 100 * u, 384, 176, 1.1, 1, { c: 0, v: 1, lit: 1 - f })
  }
  if (i === 6) {
    home(-14 * u)
    const y = M + 96 * u
    n.hub = hub(X, y, 640 * u, 330 * u, u, 1, { p: 1 })
    SK.forEach(id => S(id, 0, y, 300, 60, 1, 0))
    S('two', 0, y, 300, 60, 1, 0, { c: 0, r: 1 })
  }
  return n
}

function phone(i, W, H, q) {
  const u = unit(W, H), X = W / 2, M = H / 2
  const n = {}
  const A = (id, x, y, w, o, m) => { n[id] = agent(X + x * u, y, w * u, o, { k: u * 0.86, ...m }) }
  const S = (id, x, y, w, h, k, o, m) => { n[id] = skill(X + x * u, y, w * u, h * u, k * u, o, m) }
  const away = id => A(id, id === 'claude' || id === 'cursor' || id === 'openclaw' ? -320 : 320, M, 56, 0)
  if (i === 0) {
    const B = H - 780 * u, y = v => v * u + B * 0.62
    A('claude', -134, y(374), 58); A('codex', 134, y(374), 58)
    A('cursor', -118, y(731), 42); A('openclaw', 0, y(731), 42); A('gemini', 118, y(731), 42)
    n.hub = hub(X, y(575), 318 * u, 244 * u, u * 0.76, 1, { l: 1 })
    SK.forEach((id, j) => S(id, 0, y(513 + j * 39.5), 294, 35, 0.74, 1, { z: id === 'pr' ? 15 : 10 }))
    S('two', 0, y(552), 104, 30, 0.8, 0, { c: 0, r: 1 })
  }
  if (i === 1) {
    AG.forEach(away)
    n.hub = hub(X, H * 0.62, 360 * u, 470 * u, u, 0, { l: 1 })
    SK.forEach((id, j) => S(id, [8, 0, 14, 19, 23][j], H * 0.63 + [-8, 0, -15, -21, -26][j] * u, 326, 440, 0.86, [0.9, 1, 0.65, 0.4, 0.2][j], { c: 0, d: id === 'pr' ? 1 : 0, z: 14 - [1, 0, 2, 3, 4][j] }))
    S('two', 0, H * 0.62, 104, 30, 0.8, 0, { c: 0, r: 1 })
  }
  if (i === 2) {
    const f = seg(q, 0.48, 0.62)
    AG.forEach(away); A('claude', -144, H * 0.42, 78, 1)
    n.hub = hub(X, H * 0.7, 318 * u, 264 * u, u * 0.8, 0)
    ;['frontend', 'review', 'pr', 'git', 'docs'].forEach((id, j) => {
      const y = H * 0.74 + (j - 2) * 58 * u
      if (id === 'pr') S(id, 30 + 8 * f, y, 266 + 16 * f, 50 + 18 * f, 0.9 + 0.2 * f, 1, { lit: f, z: 16 })
      else S(id, 30, y + (j < 2 ? -1 : 1) * 9 * f * u, 266, 50, 0.9, 1, { dim: f })
    })
    S('two', 0, H * 0.7, 104, 30, 0.8, 0, { c: 0, r: 1 })
  }
  if (i === 3) {
    const a = Math.min(4, Math.floor(q * 5)), y = H * 0.58
    const P = { claude: [-118, -150], codex: [118, -150], cursor: [-122, 150], openclaw: [0, 176], gemini: [122, 150] }
    const turn = ['claude', 'cursor', 'openclaw', 'gemini', 'codex']
    for (const id of AG) { const on = turn[a] === id; A(id, P[id][0], y + P[id][1] * u, on ? 82 : 60, 1, { on: on ? 1 : 0 }) }
    n.hub = hub(X, y, 260 * u, 90 * u, u, 0)
    SK.forEach(id => S(id, 0, y, 272, 78, 1.02, id === 'pr' ? 1 : 0, id === 'pr' ? { lit: 1 } : {}))
    S('two', 0, y, 104, 30, 0.8, 0, { c: 0, r: 1 })
  }
  if (i === 4) {
    const wy = H * 0.64, T = wy - 222 * u
    n.hub = hub(X, wy, 358 * u, 444 * u, u * 0.82, 1, { w1: 1, hl: step(q) })
    const row = j => T + (124 + j * 61 + 30.5) * u
    AG.forEach((id, j) => A(id, -148, row(j), 32, 1, { lb: 0, ls: 1 }))
    const own = { pr: 0, two: 1, frontend: 2, docs: 3, review: 4, git: 4 }
    for (const id in own) S(id, 94, row(own[id]), 148, 34, 0.82, id === 'git' ? 0 : 1, { c: 0, r: 1 })
  }
  if (i === 5) {
    const f = seg(q, 0.45, 0.62), y = H * 0.76
    AG.forEach(away); A('claude', 0, H * 0.47, 82, 1)
    n.hub = hub(X, y, 300 * u, 200 * u, u, 0)
    SK.forEach(id => S(id, 89, y, 166, 150, 0.8, id === 'pr' ? 1 : 0, { c: 0, v: 1, lit: id === 'pr' ? f : 0 }))
    S('two', -89, y, 166, 150, 0.8, 1, { c: 0, v: 1, lit: 1 - f })
  }
  if (i === 6) {
    const y = H * 0.62
    A('claude', -104, y - 200 * u, 60); A('codex', 104, y - 200 * u, 60)
    A('cursor', -112, y + 186 * u, 50); A('openclaw', 0, y + 186 * u, 50); A('gemini', 112, y + 186 * u, 50)
    n.hub = hub(X, y, 346 * u, 226 * u, u, 1, { p: 1 })
    SK.forEach(id => S(id, 0, y, 260, 50, 0.9, 0))
    S('two', 0, y, 104, 30, 0.8, 0, { c: 0, r: 1 })
  }
  return n
}
