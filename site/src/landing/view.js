// Builds the picture once, then only touches transform, opacity and path data.
// Width, height and font size change only while one scene turns into the next.
import { AGENTS, SKILLS, AG, SK, JOBS, ASK } from './data.js'
import { at } from './frame.js'

const doc = '<svg viewBox="0 0 20 24" class="doci"><path d="M3 1.5h9l5 5V21a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 21V3A1.5 1.5 0 0 1 3 1.5Z"/><path d="M12 1.5V7h5M5.5 12h8M5.5 16h5.5"/></svg>'
const logo = '<span class="logo">skillar<i>.</i></span>'
const DOC = `<div class="l-doc"><header>${doc}<span>SKILL.md</span></header><pre>---\nname: <mark>pr-summary</mark>\ndescription: PR 변경 내용 요약\n---</pre><h4>PR 변경 내용 요약</h4><ol><li>바뀐 파일을 모두 읽어요.</li><li>무엇이 왜 바뀌었는지 묶어서 적어요.</li><li>확인이 필요한 곳을 따로 적어요.</li></ol><h5>쓰는 때</h5><p>PR을 열었거나, 변경 내용을 정리해 달라는 부탁을 받았을 때.</p></div>`
const ROWS = ['Mac mini', 'MacBook Pro', 'Mac mini', 'MacBook Pro', 'Mac mini']
const HTML = {
  agent: id => `<div class="tile">${AGENTS[id].icon ? `<img src="${AGENTS[id].icon}" alt="" draggable="false">` : `<b class="word">${AGENTS[id].name}</b>`}</div><span class="name below">${AGENTS[id].name}</span><span class="name side">${AGENTS[id].name}</span>`,
  skill: id => { const s = SKILLS[id] || SKILLS.pr, two = id === 'two'
    return `<div class="glow"></div><div class="face"><i class="lit"></i><div class="l-card">${doc}<b>${s.name}</b><small>${s.desc}</small></div><div class="l-row">${doc}<b>${s.name}</b></div>${id === 'pr' || two ? `<div class="l-ver"><b>${s.name}</b><span class="when">${two ? '보관 버전' : '현재 버전'}</span><code>${two ? '@5b7e02c4' : '@82dc39f1'}</code><em>배정됨</em></div>` : ''}${id === 'pr' ? DOC : ''}</div>` },
  hub: () => `<div class="under"></div><div class="panel"><div class="l-lib">${logo}<span>스킬 보관함</span></div><div class="l-win"><div class="nav">${logo}<span>개요</span><span class="on">세션</span><span>스킬</span><span>연결</span></div><h4>세션</h4><div class="th"><span>실행 환경</span><span class="src">출처</span><span>읽은 스킬</span></div><div class="band"></div>${ROWS.map((r, i) => `<div class="tr" style="--i:${i}"><span class="src">${r}</span></div>`).join('')}</div></div>`,
  scan: () => '',
  fly: j => { const s = SKILLS[JOBS[j].skill]; return `<div class="in"><div class="big">${doc}<b>${s.name}</b><small>${s.desc}</small></div><div class="pill">${doc}<b>${s.name}</b></div></div>` },
}
const swap = w => Math.min(1, Math.max(0, (w || 0) * 1.7 - 0.65))
const r1 = v => Math.round(v * 10) / 10, r3 = v => Math.round(v * 1000) / 1000

export function view(root) {
  // every write goes through here and is dropped when nothing changed
  const seen = new WeakMap()
  const put = (el, key, v) => { let m = seen.get(el); if (!m) seen.set(el, m = {}); if (m[key] === v) return; m[key] = v; if (key[0] === '@') el.setAttribute(key.slice(1), v); else if (key[0] === '-') el.style.setProperty(key, v); else el.style[key] = v }
  const fade = (el, v) => { if (el) { v = r3(Math.min(1, Math.max(0, v))); put(el, 'opacity', v); put(el, 'display', v < 0.004 ? 'none' : '') } }

  const N = {}
  const add = (id, kind, arg) => {
    const el = document.createElement('div'); el.className = `node ${kind}` + (kind === 'agent' ? ` a-${id} grab` : kind === 'hub' || SK.includes(id) ? ' grab' : ''); el.dataset.id = id; el.innerHTML = HTML[kind](arg)
    const $ = s => el.querySelector(s)
    N[id] = { el, kind, tile: $('.tile'), below: $('.below'), side: $('.side'), glow: $('.glow'), face: $('.face'), lit: $('.lit'), c: $('.l-card'), r: $('.l-row'), v: $('.l-ver'), d: $('.l-doc'), em: $('.l-ver em'), under: $('.under'), l: $('.l-lib'), w1: $('.l-win'), band: $('.band'), in: $('.in'), big: $('.big'), pill: $('.pill'), lis: [...el.querySelectorAll('li')], bubs: {} }
    root.append(el)
  }
  add('hub', 'hub'); for (const id of [...SK, 'two']) add(id, 'skill', id); add('scan', 'scan'); AG.forEach(id => add(id, 'agent', id)); JOBS.forEach((_, j) => add('fly' + j, 'fly', j))

  // one bubble per sentence, letters ready and waiting
  const bubble = (id, text) => N[id].bubs[text] ||= (() => {
    const b = document.createElement('div'); b.className = 'bubble'; b.textContent = text
    N[id].el.append(b); fade(b, 0); return { b } })()
  for (const J of JOBS) bubble(J.who, J.ask)

  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'); svg.setAttribute('class', 'wires'); root.prepend(svg)
  const E = {}
  const wire = id => E[id] ||= (() => {
    const g = document.createElementNS(NS, 'g')
    g.innerHTML = '<path class="e-base" pathLength="1"/><path class="e-used" pathLength="1"/><circle class="port" r="5"/><circle class="port hot" r="5"/><circle class="ring" r="9"/>' + '<g><ellipse class="halo" rx="12" ry="10"/><ellipse class="bead" rx="6" ry="5"/></g>'.repeat(4)
    svg.append(g); const [base, used, port, hot, ring, ...beads] = g.children
    return { g, base, used, port, hot, ring, beads: beads.map(b => ({ b, parts: [...b.children] })) } })()

  return function paint(f) {
    for (const id in N) {
      const d = f.n[id], e = N[id], el = e.el; if (!d) { fade(el, 0); continue }
      fade(el, d.o); if (d.o < 0.004) continue
      put(el, 'zIndex', d.z)
      // icons keep one layout size and only scale; the rest is laid out in whole pixels, so slow changes cost nothing
      if (e.kind === 'agent') put(el, 'transform', `translate3d(${r1(d.x - 50)}px,${r1(d.y - 50)}px,0)`)
      else {
        put(el, 'width', Math.round(d.w) + 'px'); put(el, 'height', Math.round(d.h) + 'px'); put(el, 'fontSize', Math.round(32 * d.k) / 2 + 'px')
        put(el, 'transform', `translate3d(${r1(d.x - d.w / 2)}px,${r1(d.y - d.h / 2)}px,0)`)
      }
      if (e.kind === 'agent') {
        const z = d.w / 100, edge = d.w / 2
        put(e.tile, 'transform', `scale(${r3(z * (d.sx || 1))},${r3(z * (d.sy || 1))})`); fade(e.below, swap(d.lb)); fade(e.side, swap(d.ls))
        put(e.below, 'transform', `translate(-50%,${r1(edge + 8.8 * d.k)}px) scale(${r3(d.k)})`); put(e.side, 'transform', `translate(${r1(edge + 14.4 * d.k)}px,-50%) scale(${r3(d.k)})`)
        const b = f.bub[id]
        for (const t in e.bubs) if (!b || b.text !== t) fade(e.bubs[t].b, 0)
        if (b) {
          const { b: box } = bubble(id, b.text)
          fade(box, b.o); box.className !== (b.cls = 'bubble ' + (b.side > 0 ? 'toR' : 'toL') + (b.big ? ' big' : '') + (b.under ? ' under-name' : '')) && (box.className = b.cls)
          put(box, 'fontSize', r1(17 * d.k * (b.big ? 1.46 : 1)) + 'px'); put(box, b.side > 0 ? 'left' : 'right', r1(50 - edge) + 'px'); put(box, b.under ? 'top' : 'bottom', r1(50 + edge + (b.under ? 41 : 16) * d.k) + 'px')
          put(box, 'transform', `translateY(${r1((1 - b.o) * (b.under ? -5 : 5))}px) scale(${r3(0.86 + 0.14 * b.o)})`)
        }
      } else if (e.kind === 'skill') {
        put(e.glow, 'opacity', r3(d.lit * 0.17 * (1 - d.r))); put(e.lit, 'opacity', r3(d.lit)); put(el, '--dim', r3(d.dim || 0)); put(e.face, 'borderRadius', r1(0.85 + d.d * 0.3 + d.r * 0.5) + 'em')
        for (const k of ['c', 'r', 'v', 'd']) fade(e[k], swap(d[k]))
        e.c.classList.toggle('slim', d.h < d.k * 51); if (e.em) put(e.em, 'opacity', r3(d.lit))
        e.lis.forEach((li, i) => { const v = d.read === undefined ? 1 : Math.min(1, Math.max(0, d.read * 3.4 - i * 0.9)); put(li, 'opacity', r3(0.35 + 0.65 * v)); put(li, 'transform', `translateX(${r1((1 - v) * 18)}px)`) })
      } else if (e.kind === 'hub') {
        put(e.under, 'opacity', r3(Math.max(d.l, d.p))); fade(e.l, swap(d.l)); fade(e.w1, swap(d.w1)); put(e.band, '--i', r3(d.hl))
      } else if (e.kind === 'fly') {
        put(e.in, 'transform', `rotate(${r1(d.rot)}deg) scale(${r3(d.pop)})`); put(e.big, 'width', r1(d.cw) + 'px'); put(e.big, 'height', r1(d.ch) + 'px'); e.big.classList.toggle('slim', d.ch < d.k * 51)
        fade(e.big, d.pill); put(e.big, 'transform', `translate(-50%,-50%) scale(${r3(d.big)})`); fade(e.pill, 1 - d.pill); put(e.pill, 'transform', `scale(${r3((d.big * d.cw) / d.w)})`)
      }
    }
    for (const id in f.E) {
      const d = f.E[id], e = wire(id), [a, b, c, z] = d.p; fade(e.g, d.o); if (d.o < 0.004) continue
      const path = `M${r1(a[0])} ${r1(a[1])}C${r1(b[0])} ${r1(b[1])} ${r1(c[0])} ${r1(c[1])} ${r1(z[0])} ${r1(z[1])}`, used = d.used || 0, draw = d.draw ?? 1, ring = d.ring || 0, spot = `translate(${r1(z[0])}px,${r1(z[1])}px)`
      put(e.base, '@d', path); put(e.base, '@stroke-dasharray', draw < 1 ? `${r3(draw)} 2` : 'none')
      fade(e.used, used > 0.01 ? 1 : 0); if (used > 0.01) { put(e.used, '@d', path); put(e.used, '@stroke-dasharray', used < 0.999 ? `${r3(used)} 2` : 'none'); put(e.used, '@stroke-dashoffset', used < 0.999 ? r3(used - 1) : 0) }
      put(e.port, 'transform', `${spot} scale(${r3(draw)})`); put(e.hot, 'transform', spot); fade(e.hot, Math.min(1, used * 4))
      fade(e.ring, ring > 0 && ring < 1 ? (1 - ring) * 0.7 : 0); put(e.ring, 'transform', `${spot} scale(${r3(0.6 + ring * 1.7)})`)
      e.beads.forEach(({ b, parts }, i) => {
        const x = d.beads?.[i]; if (!x) return fade(b, 0)
        const g = x.t < 0.5 ? 2 * x.t * x.t : 1 - 2 * (1 - x.t) ** 2, t = x.back ? 1 - g : g, p = at(d.p, t), q = at(d.p, Math.min(1, t + 0.02)), o = at(d.p, Math.max(0, t - 0.02)), s = `scaleX(${r3(1 + 1.6 * Math.sin(x.t * Math.PI))})`
        fade(b, Math.min(1, x.t * 8, (1 - x.t) * 8) * (x.r < 1 ? 0.75 : 1)); put(b, 'transform', `translate(${r1(p[0])}px,${r1(p[1])}px) rotate(${r1(Math.atan2(q[1] - o[1], q[0] - o[0]) * 57.3)}deg) scale(${x.r})`)
        for (const k of parts) put(k, 'transform', s)
      })
    }
  }
}
