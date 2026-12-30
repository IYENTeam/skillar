import { AGENTS, SK, ENDPOINT } from './data.js'
import { frame, PLAY } from './frame.js'
import { clamp, unit, isSmall } from './layout.js'
import { view } from './view.js'

const GROUND = ['ground', 'ground-quiet', 'ground', 'ground-warm', 'ground-cool', 'ground-plain', 'ground']
const PULL = 8, REACH = 190, movers = [...Object.keys(AGENTS), 'hub', ...SK]

/** One section of the page: its scene plays once when it comes into view, its repeating lines go on. */
function startScene(stage, i, still, fine) {
  stage.insertAdjacentHTML('afterbegin', '<div class="ground" aria-hidden="true"><i></i></div>')
  stage.firstElementChild.firstElementChild.style.background = `var(--${GROUND[i]})`
  const flow = document.createElement('div'); flow.className = 'flow'; flow.setAttribute('aria-hidden', 'true')
  stage.firstElementChild.after(flow)
  const paint = view(flow), repeats = i === 0 || i === 6
  let W, H, f, T = 0, q = 0, rest = 4, prev = 0, id = 0, near = false, seen = false, mouse = null
  const base = {}, hold = {}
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

  function tick(now) {
    id = 0
    if (!near || document.hidden || !H) return
    const dt = Math.min(0.05, Math.max(0, (now - prev) / 1000)); prev = now
    // nothing plays until the section has been seen
    if (seen) { T += dt; if (PLAY[i]) q = clamp(q + dt / PLAY[i]) }
    const busy = !still.matches && physics(dt), playing = seen && !still.matches && (repeats || q < 1 || T < (PLAY[i] + 1))
    if (busy) rest = 2
    if (playing || rest > 0) {
      rest--
      f = frame({ i, q, T, W, H, off: still.matches ? {} : off, still: still.matches })
      for (const k of movers) { const n = f.n[k], o = off[k]; base[k] = { x: n.x - o.x, y: n.y - o.y, o: n.o } }
      paint(f); wake()
      const can = fine && i === 0 && !isSmall(W, H); if (flow.can !== can) flow.classList.toggle('can', flow.can = can)
    }
  }
  function wake() { if (!id && near && !document.hidden) id = requestAnimationFrame(tick) }
  const again = () => { if (!id) prev = performance.now(); rest = 2; wake() }

  new ResizeObserver(() => { if (!stage.clientHeight) return; W = stage.clientWidth; H = stage.clientHeight; stage.style.setProperty('--u', unit(W, H)); stage.style.setProperty('--spare', H + 'px'); again() }).observe(stage)
  new IntersectionObserver(([e]) => { near = e.isIntersecting; if (near) again() }, { rootMargin: '50% 0px' }).observe(stage)
  new IntersectionObserver(([e]) => { if (e.intersectionRatio >= 0.4) { seen = true; again() } }, { threshold: 0.4 }).observe(stage)
  document.addEventListener('visibilitychange', again)
  still.addEventListener('change', again)

  if (fine) {
    let grab = null
    const local = e => { const box = stage.getBoundingClientRect(); return [e.clientX - box.left, e.clientY - box.top] }
    addEventListener('pointermove', e => {
      if (!seen) return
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
}

export function startStage(home) {
  const still = matchMedia('(prefers-reduced-motion: reduce)'), fine = matchMedia('(hover: hover) and (pointer: fine)').matches
  home.querySelectorAll('.stage').forEach((stage, i) => startScene(stage, i, still, fine))
  home.querySelectorAll('[data-top]').forEach(a => a.addEventListener('click', e => { e.preventDefault(); scrollTo({ top: 0, behavior: still.matches ? 'auto' : 'smooth' }) }))
  home.querySelector('#copy-address').addEventListener('click', async () => {
    const said = home.querySelector('.said')
    try { await navigator.clipboard.writeText(ENDPOINT); said.textContent = '복사했어요' } catch { said.textContent = '주소를 선택해서 복사해 주세요' }
    setTimeout(() => { said.textContent = '' }, 2400)
  })
}
