/**
 * 网页端「跟屁虫精灵」彩蛋引擎：
 * - 100% 原版快捷方式形象（/icon.png + /bug-sprite.png）
 * - 静置 12 秒（或点击左上角小窝图标立刻演示）-> 眨眼左右张望 -> 露白牙咬破边框 ->
 *   一拱一伸弓背在平台网页上爬行游荡 -> 沿路留晶莹液态荧光足迹 -> 偷啃页面卡片边角 ->
 *   一动鼠标/键盘立刻冒 ! 飞速爬回左上角小窝 -> 被啃破的卡片缺口发光慢慢复原！
 * - 全程鼠标穿透，绝不遮挡正常点击；可在左下角「⚙️ 设置」中随时开关。
 */

export function initWebPet() {
  if (document.getElementById('gpc-web-pet-layer')) return

  const layer = document.createElement('div')
  layer.id = 'gpc-web-pet-layer'
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9999;overflow:hidden;'
  document.body.appendChild(layer)

  // 1. 网页小窝图标（停靠在左上角或可拖拽，默认贴合页面左上角品牌区旁）
  const nest = document.createElement('div')
  nest.id = 'gpc-pet-nest'
  nest.title = '跟屁虫精灵（单击立刻出来溜达，动鼠键立刻逃回窝）'
  nest.style.cssText = `
    position:fixed; left:18px; bottom:58px; width:54px; height:54px;
    border-radius:14px; pointer-events:auto; cursor:pointer;
    background:radial-gradient(circle at 40% 35%, rgba(22,34,62,0.9), rgba(8,12,26,0.96));
    border:2px solid rgba(125,211,252,0.85); box-shadow:0 4px 16px rgba(0,0,0,0.45);
    display:flex; align-items:center; justify-content:center; user-select:none;
  `
  const nestImg = document.createElement('img')
  nestImg.src = '/icon.png'
  nestImg.alt = '跟屁虫精灵'
  nestImg.style.cssText = 'width:100%;height:100%;border-radius:12px;display:block;pointer-events:none;'
  const crackSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  crackSvg.setAttribute('viewBox', '0 0 54 54')
  crackSvg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;pointer-events:none;'
  crackSvg.innerHTML = '<path d="M46,16 L54,13 L49,23 L54,28 L48,34 L54,39 L46,37" fill="none" stroke="#a5f3fc" stroke-width="2.4" stroke-linecap="round"/>'
  nest.appendChild(nestImg)
  nest.appendChild(crackSvg)
  layer.appendChild(nest)

  // 2. 小跟屁虫本体（原版贴图 + 灵动眨眼转眼珠 + 张嘴露白牙 + 贴地阴影）
  const bugWrap = document.createElement('div')
  bugWrap.style.cssText = 'position:fixed;width:62px;height:62px;display:none;pointer-events:auto;cursor:pointer;transform-origin:50% 85%;'

  const shadow = document.createElement('div')
  shadow.style.cssText = 'position:absolute;left:10px;bottom:2px;width:42px;height:8px;border-radius:50%;background:rgba(2,6,23,0.45);filter:blur(4px);pointer-events:none;'

  const stage = document.createElement('div')
  stage.style.cssText = 'position:absolute;left:3px;top:2px;width:56px;height:56px;transform-origin:50% 85%;pointer-events:none;'

  const sprite = document.createElement('img')
  sprite.src = '/bug-sprite.png'
  sprite.style.cssText = 'width:56px;height:56px;display:block;pointer-events:none;'

  // 叠加灵动眼睛（眼珠 + 星光 + 眨眼眼睑）与微笑/张嘴露白牙
  const faceSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  faceSvg.setAttribute('viewBox', '0 0 64 64')
  faceSvg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;'
  faceSvg.innerHTML = `
    <g id="pet-eyes">
      <ellipse id="pet-lp" cx="10.8" cy="27.2" rx="2.5" ry="2.8" fill="rgba(8,47,73,0.8)"/>
      <ellipse id="pet-rp" cx="28.1" cy="27.2" rx="2.5" ry="2.8" fill="rgba(8,47,73,0.8)"/>
      <circle id="pet-lg" cx="11.4" cy="25.4" r="1.4" fill="#ffffff"/>
      <circle id="pet-rg" cx="28.7" cy="25.4" r="1.4" fill="#ffffff"/>
      <rect id="pet-lid-l" x="5.5" y="20.5" width="10.5" height="0" rx="4" fill="#34d399"/>
      <rect id="pet-lid-r" x="23" y="20.5" width="10.5" height="0" rx="4" fill="#34d399"/>
    </g>
    <path id="pet-smile" d="M16.5,33.5 Q19.5,36.2 22.5,33.5" fill="none" stroke="#064e3b" stroke-width="1.4" stroke-linecap="round"/>
    <g id="pet-chomp" style="display:none">
      <ellipse cx="19.5" cy="36" rx="6" ry="4.8" fill="#e11d48" stroke="#064e3b" stroke-width="1"/>
      <rect x="15.8" y="32" width="3.2" height="3.2" rx="0.8" fill="#ffffff"/>
      <rect x="19.7" y="32" width="3.2" height="3.2" rx="0.8" fill="#ffffff"/>
      <rect x="16.4" y="38.2" width="2.5" height="2.1" rx="0.6" fill="#ffffff"/>
      <rect x="19.9" y="38.2" width="2.5" height="2.1" rx="0.6" fill="#ffffff"/>
    </g>
  `

  const alertEl = document.createElement('div')
  alertEl.textContent = '!'
  alertEl.style.cssText = 'position:absolute;left:26px;top:-16px;font:900 20px/1 system-ui;color:#fde047;text-shadow:0 1px 4px #000;display:none;pointer-events:none;'

  // 3. 右键快捷菜单（唤醒 / 回窝 / 隐藏）
  const ctxMenu = document.createElement('div')
  ctxMenu.id = 'gpc-pet-ctx-menu'
  ctxMenu.style.cssText = `
    position:fixed; display:none; min-width:168px; padding:6px; border-radius:10px;
    background:rgba(15,23,42,0.96); border:1px solid rgba(56,189,248,0.45);
    box-shadow:0 10px 28px rgba(0,0,0,0.5); pointer-events:auto; z-index:10000;
    font:13px/1.4 system-ui,-apple-system,sans-serif; color:#e2e8f0;
  `
  document.body.appendChild(ctxMenu)

  function hideCtxMenu() {
    ctxMenu.style.display = 'none'
  }

  function showCtxMenu(x, y) {
    const isOut = enabled && state !== 'idle'
    const btnCss = 'display:block;width:100%;text-align:left;padding:7px 10px;border:none;border-radius:7px;background:transparent;color:#e2e8f0;cursor:pointer;font:inherit;'
    ctxMenu.innerHTML = `
      <button type="button" data-act="wake" style="${btnCss}">${isOut ? '🏠 立刻回窝休息' : '🐛 立刻唤醒溜达'}</button>
      <button type="button" data-act="toggle" style="${btnCss}">${enabled ? '🙈 隐藏精灵' : '✨ 显示并唤醒精灵'}</button>
      <div style="height:1px;background:rgba(148,163,184,0.2);margin:4px 0"></div>
      <button type="button" data-act="timer" style="${btnCss}">⏱️ 唤醒时间（当前 ${idleSec}s）</button>
    `
    ctxMenu.querySelectorAll('button').forEach((b) => {
      b.addEventListener('mouseenter', () => { b.style.background = 'rgba(56,189,248,0.18)' })
      b.addEventListener('mouseleave', () => { b.style.background = 'transparent' })
      b.addEventListener('click', (ev) => {
        ev.stopPropagation()
        const act = b.dataset.act
        hideCtxMenu()
        if (act === 'wake') {
          if (!enabled) window.setGpcWebPetEnabled(true)
          if (state === 'idle') {
            forceDemo = true
            enter('look')
          } else {
            forceDemo = false
            enter('flee')
          }
        } else if (act === 'toggle') {
          if (enabled) {
            forceDemo = false
            enter('idle')
            window.setGpcWebPetEnabled(false)
          } else {
            window.setGpcWebPetEnabled(true)
            forceDemo = true
            enter('look')
          }
        } else if (act === 'timer') {
          const val = window.prompt('请输入静置自动唤醒时间（秒，范围 5~600）：', String(idleSec))
          if (val !== null) window.setGpcWebPetIdleSec(Number(val))
        }
      })
    })
    ctxMenu.style.display = 'block'
    const rect = ctxMenu.getBoundingClientRect()
    const left = Math.min(window.innerWidth - rect.width - 8, Math.max(8, x))
    const top = Math.min(window.innerHeight - rect.height - 8, Math.max(8, y - rect.height))
    ctxMenu.style.left = `${left}px`
    ctxMenu.style.top = `${top}px`
  }

  stage.appendChild(sprite)
  stage.appendChild(faceSvg)
  bugWrap.appendChild(shadow)
  bugWrap.appendChild(stage)
  bugWrap.appendChild(alertEl)
  layer.appendChild(bugWrap)

  const lp = faceSvg.querySelector('#pet-lp')
  const rp = faceSvg.querySelector('#pet-rp')
  const lg = faceSvg.querySelector('#pet-lg')
  const rg = faceSvg.querySelector('#pet-rg')
  const lidL = faceSvg.querySelector('#pet-lid-l')
  const lidR = faceSvg.querySelector('#pet-lid-r')
  const smileEl = faceSvg.querySelector('#pet-smile')
  const chompEl = faceSvg.querySelector('#pet-chomp')

  let enabled = localStorage.getItem('gpc_web_pet') !== 'off'
  let idleSec = Math.min(600, Math.max(5, Number(localStorage.getItem('gpc_web_pet_idle_sec')) || 30))
  function applyVisibility() {
    layer.style.display = enabled ? 'block' : 'none'
  }
  applyVisibility()
  window.setGpcWebPetEnabled = (val) => {
    enabled = Boolean(val)
    localStorage.setItem('gpc_web_pet', enabled ? 'on' : 'off')
    applyVisibility()
  }
  window.setGpcWebPetIdleSec = (sec) => {
    const n = Math.min(600, Math.max(5, Math.round(Number(sec) || 30)))
    idleSec = n
    localStorage.setItem('gpc_web_pet_idle_sec', String(n))
  }
  window.getGpcWebPetIdleSec = () => idleSec

  let state = 'idle' // idle | look | bite_box | out | roam | bite_card | flee
  let stateTime = 0
  let gait = 0
  let lastActivity = Date.now()
  let forceDemo = false
  let bugX = 45
  let bugY = window.innerHeight - 85
  let targetX = 320
  let targetY = 220
  let targetIsCard = false
  let lookRight = true
  let lookTilt = 0
  let trailAcc = 0
  let biteCount = 0
  let activeBite = null
  let nextBlink = 2.4
  let blinkLeft = 0

  const trails = []
  const bites = []
  const sparks = []

  function getNestCenter() {
    const r = nest.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  }

  function setEyes(dx, dy) {
    lp.setAttribute('cx', String(10.8 + dx))
    lp.setAttribute('cy', String(27.2 + dy))
    rp.setAttribute('cx', String(28.1 + dx))
    rp.setAttribute('cy', String(27.2 + dy))
    lg.setAttribute('cx', String(11.4 + dx * 0.7))
    lg.setAttribute('cy', String(25.4 + dy * 0.7))
    rg.setAttribute('cx', String(28.7 + dx * 0.7))
    rg.setAttribute('cy', String(25.4 + dy * 0.7))
  }

  function setBiting(open) {
    chompEl.style.display = open ? 'block' : 'none'
    smileEl.style.display = open ? 'none' : 'block'
  }

  function spawnSparks(x, y) {
    for (let i = 0; i < 6; i++) {
      const el = document.createElement('div')
      const sz = 3 + Math.random() * 3
      el.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${sz}px;height:${sz}px;border-radius:50%;background:${i % 2 ? '#fde047' : '#7dd3fc'};pointer-events:none;`
      layer.appendChild(el)
      sparks.push({ el, x, y, vx: -2.8 + Math.random() * 5.6, vy: -4 + Math.random() * 5, life: 1 })
    }
  }

  function spawnTrail(x, y) {
    const el = document.createElement('div')
    el.style.cssText = `
      position:fixed; left:${x - 6 + (Math.random() * 6 - 3)}px; top:${y + 18 + (Math.random() * 4 - 2)}px;
      width:${7 + Math.random() * 5}px; height:${5 + Math.random() * 3}px; border-radius:50%;
      background:radial-gradient(circle at 30% 30%, rgba(255,255,255,0.85), rgba(110,231,183,0.6) 45%, rgba(56,189,248,0.28));
      pointer-events:none;
    `
    layer.insertBefore(el, nest)
    trails.push({ el, life: 1 })
    if (trails.length > 48) {
      const old = trails.shift()
      old.el.remove()
    }
  }

  function pickTarget() {
    const cards = [...document.querySelectorAll('.bot-item, .card, .msg')]
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 40 && r.height > 24 && r.top > 50 && r.bottom < window.innerHeight - 80 && r.left > 10 && r.right < window.innerWidth - 10)
    if (cards.length > 0 && bites.length < 4 && Math.random() < 0.72) {
      const rect = cards[Math.floor(Math.random() * cards.length)]
      targetIsCard = true
      targetX = Math.min(window.innerWidth - 60, rect.right - 8)
      targetY = rect.top + Math.min(rect.height - 16, 18 + Math.random() * Math.max(4, rect.height - 32))
    } else {
      targetIsCard = false
      targetX = 80 + Math.random() * Math.max(160, window.innerWidth - 160)
      targetY = 80 + Math.random() * Math.max(160, window.innerHeight - 180)
    }
  }

  function createBite(x, y) {
    const box = document.createElement('div')
    box.style.cssText = `position:fixed;left:${x - 24}px;top:${y - 24}px;width:48px;height:48px;pointer-events:none;`
    const glow = document.createElement('div')
    glow.style.cssText = 'position:absolute;inset:4px;border-radius:50%;border:2px solid rgba(56,189,248,0);background:rgba(110,231,183,0);'
    box.appendChild(glow)
    layer.insertBefore(box, bugWrap)
    const b = { box, glow, x, y, pieces: [], heal: 0 }
    bites.push(b)
    return b
  }

  function addChomp(b) {
    if (!b || b.pieces.length >= 3) return
    const pts = [[24, 10], [28, 22], [20, 29]]
    const [ox, oy] = pts[b.pieces.length]
    const hole = document.createElement('div')
    hole.style.cssText = `
      position:absolute; left:${ox}px; top:${oy}px; width:14px; height:14px; border-radius:50%;
      background:var(--bg, #0b1020); border:1.5px dashed rgba(148,163,184,0.85);
    `
    b.box.appendChild(hole)
    b.pieces.push(hole)
    spawnSparks(b.x + ox - 20, b.y + oy - 20)
  }

  function enter(next) {
    state = next
    stateTime = 0
    setBiting(false)
    alertEl.style.display = next === 'flee' ? 'block' : 'none'
    const nc = getNestCenter()
    if (next === 'idle') {
      nestImg.style.display = 'block'
      crackSvg.style.display = 'none'
      bugWrap.style.display = 'none'
      bugX = nc.x
      bugY = nc.y
      lookTilt = 0
    } else {
      nestImg.style.display = 'none'
      bugWrap.style.display = 'block'
      if (next === 'look') {
        bugX = nc.x
        bugY = nc.y
      }
    }
    if (next === 'roam') pickTarget()
    if (next === 'bite_card') {
      biteCount = 0
      activeBite = createBite(targetX, targetY)
    }
  }

  nest.addEventListener('click', (e) => {
    e.stopPropagation()
    if (state === 'idle') {
      forceDemo = true
      enter('look')
    } else {
      forceDemo = false
      enter('flee')
    }
  })

  bugWrap.addEventListener('click', (e) => {
    e.stopPropagation()
    forceDemo = false
    enter('flee')
  })

  nest.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    showCtxMenu(e.clientX, e.clientY)
  })

  bugWrap.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    showCtxMenu(e.clientX, e.clientY)
  })

  // 隐藏后在左下角设置栏右键也可直接重新唤醒精灵
  document.querySelector('.sidebar-footer')?.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    showCtxMenu(e.clientX, e.clientY)
  })

  window.addEventListener('click', hideCtxMenu)
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu() })

  const onUserInput = (e) => {
    if (e?.target && ctxMenu.contains(e.target)) return
    lastActivity = Date.now()
    if (!enabled) return
    if (!forceDemo && (state === 'look' || state === 'bite_box' || state === 'out' || state === 'roam' || state === 'bite_card')) {
      enter('flee')
    } else if (forceDemo && stateTime > 1.2 && (state === 'roam' || state === 'bite_card')) {
      forceDemo = false
      enter('flee')
    }
  }
  window.addEventListener('mousemove', onUserInput, { passive: true })
  window.addEventListener('keydown', onUserInput, { passive: true })
  window.addEventListener('mousedown', onUserInput, { passive: true })

  let prevTs = performance.now()
  function loop(ts) {
    const dt = Math.min(0.05, (ts - prevTs) / 1000)
    prevTs = ts
    if (!enabled) {
      requestAnimationFrame(loop)
      return
    }

    stateTime += dt
    // 自然眨眼
    nextBlink -= dt
    if (nextBlink <= 0 && blinkLeft <= 0) {
      blinkLeft = 0.22
      nextBlink = 2.0 + Math.random() * 2.4
    }
    if (blinkLeft > 0) {
      blinkLeft -= dt
      const h = Math.sin(Math.max(0, blinkLeft / 0.22) * Math.PI) * 11.5
      lidL.setAttribute('height', h.toFixed(1))
      lidR.setAttribute('height', h.toFixed(1))
    } else {
      lidL.setAttribute('height', '0')
      lidR.setAttribute('height', '0')
    }

    const gaitSpeed = state === 'flee' ? 14 : 3.8
    gait = (gait + dt * gaitSpeed) % (Math.PI * 2)
    const stepBurst = Math.max(0.12, Math.sin(gait - 1.2) * 0.5 + 0.55)

    // 碎屑粒子
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i]
      s.x += s.vx
      s.y += s.vy
      s.vy += 0.25
      s.life -= dt * 1.4
      s.el.style.left = `${s.x}px`
      s.el.style.top = `${s.y}px`
      s.el.style.opacity = String(Math.max(0, s.life))
      if (s.life <= 0) { s.el.remove(); sparks.splice(i, 1) }
    }

    // 液态荧光足迹挥发
    for (let i = trails.length - 1; i >= 0; i--) {
      const tr = trails[i]
      tr.life -= dt * 0.12
      tr.el.style.opacity = String(Math.max(0, tr.life))
      if (tr.life <= 0) { tr.el.remove(); trails.splice(i, 1) }
    }

    // 回窝后，被啃破的网页卡片缺口发光慢慢复原
    if (state === 'idle' && bites.length > 0) {
      for (let i = bites.length - 1; i >= 0; i--) {
        const b = bites[i]
        b.heal += dt * 0.25
        const rem = Math.max(0, 1 - b.heal)
        b.pieces.forEach((p) => { p.style.opacity = String(rem) })
        const g = Math.sin(Math.min(1, b.heal) * Math.PI)
        b.glow.style.borderColor = `rgba(56,189,248,${(g * 0.75).toFixed(2)})`
        b.glow.style.background = `rgba(110,231,183,${(g * 0.2).toFixed(2)})`
        if (b.heal >= 1) { b.box.remove(); bites.splice(i, 1) }
      }
    }

    const nc = getNestCenter()
    let crawling = false
    if (state === 'idle') {
      if (Date.now() - lastActivity > idleSec * 1000) enter('look')
    } else if (state === 'look') {
      if (stateTime < 0.85) { lookRight = false; lookTilt = -9; setEyes(-2.2, -1) }
      else if (stateTime < 1.7) { lookRight = true; lookTilt = 9; setEyes(-2.2, -1) }
      else if (stateTime < 2.2) { lookRight = false; lookTilt = -7; setEyes(1.8, -0.6) }
      else if (stateTime < 2.7) { lookRight = true; lookTilt = 7; setEyes(-2.0, 0.4) }
      else { lookRight = true; lookTilt = 0; enter('bite_box') }
      bugX = nc.x + (lookRight ? 3 : -3)
      bugY = nc.y
    } else if (state === 'bite_box') {
      lookRight = true
      lookTilt = Math.sin(stateTime * 28) * 10
      setEyes(-1.8, 1)
      setBiting(((stateTime * 8) | 0) % 2 === 0)
      bugX = nc.x + 10 + Math.sin(stateTime * 28) * 3
      bugY = nc.y
      if (Math.abs(stateTime - 0.5) < 0.03 || Math.abs(stateTime - 1.1) < 0.03) {
        crackSvg.style.display = 'block'
        spawnSparks(nc.x + 26, nc.y)
      }
      if (stateTime > 1.65) { lookTilt = 0; setBiting(false); enter('out') }
    } else if (state === 'out') {
      crawling = true
      lookRight = true
      lookTilt = 0
      setEyes(-1.2, 0)
      const step = 46 * dt * stepBurst
      bugX += step
      trailAcc += step
      if (trailAcc >= 16) { spawnTrail(bugX, bugY); trailAcc = 0 }
      if (bugX > nc.x + 68) enter('roam')
    } else if (state === 'roam') {
      crawling = true
      const dx = targetX - bugX
      const dy = targetY - bugY
      const dist = Math.hypot(dx, dy)
      if (dist < 22) {
        if (targetIsCard) enter('bite_card')
        else pickTarget()
      } else {
        const step = 52 * dt * stepBurst
        bugX += (dx / dist) * step
        bugY += (dy / dist) * step
        lookRight = dx >= 0
        lookTilt = 0
        setEyes(-1.4, (dy / dist) * 1.4)
        trailAcc += step
        if (trailAcc >= 18) { spawnTrail(bugX, bugY); trailAcc = 0 }
      }
    } else if (state === 'bite_card') {
      lookRight = false
      lookTilt = Math.sin(stateTime * 26) * 10
      setEyes(-1.8, 1)
      setBiting(((stateTime * 8) | 0) % 2 === 0)
      bugX = targetX + 20 + Math.sin(stateTime * 26) * 3
      bugY = targetY
      if (biteCount === 0 && stateTime > 0.45) { addChomp(activeBite); biteCount = 1 }
      else if (biteCount === 1 && stateTime > 1.05) { addChomp(activeBite); biteCount = 2 }
      else if (biteCount === 2 && stateTime > 1.65) { addChomp(activeBite); biteCount = 3 }
      if (stateTime > 2.25) { lookTilt = 0; setBiting(false); enter('roam') }
    } else if (state === 'flee') {
      crawling = true
      setBiting(false)
      setEyes(-1.6, -1)
      const dx = nc.x - bugX
      const dy = nc.y - bugY
      const dist = Math.hypot(dx, dy)
      if (dist < 18) {
        enter('idle')
      } else {
        const step = 420 * dt * (0.65 + 0.5 * stepBurst)
        bugX += (dx / dist) * step
        bugY += (dy / dist) * step
        lookRight = dx >= 0
        lookTilt = 0
        trailAcc += step
        if (trailAcc >= 24) { spawnTrail(bugX, bugY); trailAcc = 0 }
      }
    }

    if (state !== 'idle') {
      const arch = crawling ? (0.5 - 0.5 * Math.cos(gait)) : 0
      const facing = lookRight ? -1 : 1
      const sx = facing * (1 - arch * 0.24 + (crawling ? 0.06 : 0))
      const sy = 1 + arch * 0.22
      const rot = lookTilt + (crawling ? Math.sin(gait) * 7 * (lookRight ? 1 : -1) : 0)
      stage.style.transform = `scale(${sx.toFixed(3)}, ${sy.toFixed(3)}) rotate(${rot.toFixed(1)}deg)`
      shadow.style.width = `${(42 - arch * 12).toFixed(1)}px`
      shadow.style.left = `${(10 + arch * 6).toFixed(1)}px`
      bugWrap.style.left = `${(bugX - 31).toFixed(1)}px`
      bugWrap.style.top = `${(bugY - 31).toFixed(1)}px`
    }

    requestAnimationFrame(loop)
  }

  requestAnimationFrame(loop)
}
