import { AGENTS, SK, ENDPOINT } from './data.js'
import { frame, STARTS, TOTAL, SPEED } from './frame.js'
import { clamp, unit, isSmall } from './layout.js'
import { view } from './view.js'

export function startStage(home) {
const $ = s => home.querySelector(s), $$ = s => [...home.querySelectorAll(s)]
const stage = $('.stage'), flow = $('.flow'), secs = $$('.s'), grounds = $$('.ground i')
const still = matchMedia('(prefers-reduced-motion: reduce)'), fine = matchMedia('(hover: hover) and (pointer: fine)').matches
const GROUND = ['ground', 'ground-quiet', 'ground', 'ground-warm', 'ground-cool', 'ground-plain', 'ground']
grounds.forEach((g, i) => { g.style.background = `var(--${GROUND[i]})` })
home.style.setProperty('--total', TOTAL)

const paint = view(flow)
let W, H, f, T = 0, last = -1, rest = 4, prev = 0, id = 0, seen = true, mouse = null
const PULL = 8, REACH = 190, movers = [...Object.keys(AGENTS), 'hub', ...SK], base = {}, hold = {}
// x,y: how far a node is from its place; lx,ly: how far its line trails behind it
const off = Object.fromEntries(movers.map(k => [k, { x: 0, y: 0, vx: 0, vy: 0, lx: 0, ly: 0, lvx: 0, lvy: 0 }]))

function physics(dt) {
  let busy = false
  const steps = Math.max(1, Math.ceil(dt / 0.008)), h = dt / steps
  for (const k of movers) {
    const o = off[k], grip = hold[k], home = base[k]
    let tx = 0, ty = 0
    if (!grip && mouse && AGENTS[k] && home?.o > 0.5) {
      const dx = mouse[0] - home.x, dy = mouse[1] - home.y, d = Math.hypot(dx, dy)
      if (d < REACH && d > 1) { const w = PULL * Math.sin((1 - d / REACH) * Math.PI / 2) * Math.min(1, d / 24); tx = dx / d * w; ty = dy / d * w }
    }
    const x0 = o.x, y0 = o.y
    if (grip) { o.x = grip[0]; o.y = grip[1]; o.vx = o.vy = 0 }
    else for (let i = 0; i < steps; i++) { o.vx += (-428 * (o.x - tx) - 22.5 * o.vx) * h; o.vy += (-428 * (o.y - ty) - 22.5 * o.vy) * h; o.x += o.vx * h; o.y += o.vy * h }
    o.lx -= o.x - x0; o.ly -= o.y - y0
    for (let i = 0; i < steps; i++) { o.lvx += (-472 * o.lx - 13.5 * o.lvx) * h; o.lvy += (-472 * o.ly - 13.5 * o.lvy) * h; o.lx += o.lvx * h; o.ly += o.lvy * h }
    const m = Math.hypot(o.lx, o.ly); if (m > 90) { o.lx *= 90 / m; o.ly *= 90 / m }
    if (grip || Math.abs(o.x - tx) + Math.abs(o.y - ty) + Math.abs(o.lx) + Math.abs(o.ly) > 0.05 || Math.abs(o.vx) + Math.abs(o.vy) + Math.abs(o.lvx) + Math.abs(o.lvy) > 0.5) busy = true
  }
  return busy
}

const memo = []
function texts() {
  secs.forEach((el, i) => {
    const v = f.i === i ? 1 - clamp(f.m * 2.5) : f.i + 1 === i ? clamp(f.m * 2.5 - (i === 5 ? 1.25 : i === 6 ? 1.05 : 1)) : 0, key = v.toFixed(3) + (f.i === i)
    if (memo[i] === key) return; memo[i] = key
    el.style.opacity = v; el.style.transform = i === 0 && v === 1 ? 'none' : `translate3d(0,${((1 - v) * 26 * (f.i === i ? -1 : 1)).toFixed(1)}px,0)`; el.classList.toggle('live', v > 0.6)
  })
  grounds.forEach((g, i) => { const v = f.i === i ? 1 : f.i + 1 === i ? f.e.toFixed(3) : 0; if (g.v !== v) g.style.opacity = g.v = v })
  const can = fine && f.i === 0 && f.m < 0.02 && !isSmall(W, H); if (flow.can !== can) flow.classList.toggle('can', flow.can = can)
}

function tick(now) {
  id = 0
  if (!seen || document.hidden || !H) return
  const s = clamp(scrollY / H, 0, TOTAL), dt = Math.min(0.05, Math.max(0, (now - prev) / 1000)); prev = now
  T += dt * SPEED
  const busy = !still.matches && physics(dt), playing = (s < STARTS[1] || s > STARTS[6] - 0.3) && !still.matches
  if (s !== last || busy) rest = 2
  if (playing || rest > 0) {
    rest--; last = s
    f = frame({ s, T, W, H, off: still.matches ? {} : off, still: still.matches })
    for (const k of movers) { const n = f.n[k], o = off[k]; base[k] = { x: n.x - o.x, y: n.y - o.y, o: n.o } }
    paint(f); texts(); wake()
  }
}
function wake() { if (!id && seen && !document.hidden) id = requestAnimationFrame(tick) }
const again = () => { if (!id) prev = performance.now(); rest = 2; wake() }

new ResizeObserver(() => { if (!stage.clientHeight) return; W = stage.clientWidth; H = stage.clientHeight; stage.style.setProperty('--u', unit(W, H)); stage.style.setProperty('--spare', H + 'px'); again() }).observe(stage)
new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (seen) again() }).observe(stage)
document.addEventListener('visibilitychange', again)
addEventListener('scroll', again, { passive: true }); still.addEventListener('change', again)

if (fine) {
  let grab = null
  const local = e => [e.clientX, e.clientY - stage.getBoundingClientRect().top]
  addEventListener('pointermove', e => {
    mouse = local(e)
    if (grab && f) { const n = f.n[grab.k], x = clamp(mouse[0] - grab.dx, n.w / 2, W - n.w / 2), y = clamp(mouse[1] - grab.dy, n.h / 2, H - n.h / 2); hold[grab.k] = [x - base[grab.k].x, y - base[grab.k].y] }
    again()
  }, { passive: true })
  document.addEventListener('pointerleave', () => { mouse = null; again() })
  flow.addEventListener('pointerdown', e => {
    const el = e.target.closest('.grab'); if (!el || !flow.can || e.button || !f) return
    const k = el.dataset.id, p = local(e); grab = { k, dx: p[0] - f.n[k].x, dy: p[1] - f.n[k].y, el }; hold[k] = [off[k].x, off[k].y]; el.classList.add('held'); el.setPointerCapture(e.pointerId); e.preventDefault()
  })
  const drop = () => { if (grab) { delete hold[grab.k]; grab.el.classList.remove('held'); grab = null; again() } }
  addEventListener('pointerup', drop); addEventListener('pointercancel', drop)
}

const goTo = i => scrollTo({ top: STARTS[i] * H + (i ? 2 : 0), behavior: still.matches ? 'auto' : 'smooth' })
$$('[data-top]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); goTo(0) }))
secs.forEach((el, i) => el.addEventListener('focusin', () => { if (!el.classList.contains('live')) goTo(i) }))
$('#copy-address').addEventListener('click', async () => {
  const said = $('.said')
  try { await navigator.clipboard.writeText(ENDPOINT); said.textContent = '복사했어요' } catch { said.textContent = '주소를 선택해서 복사해 주세요' }
  setTimeout(() => { said.textContent = '' }, 2400)
})
}
