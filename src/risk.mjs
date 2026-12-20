// src/risk.mjs —— Trustoken 人机验证自动完成（腾讯 TCaptcha 滑块拼图）
//
// 背景（2026-12-21 实测）：
//   /api/user/checkin、/api/user/daily_tasks/claim 会被上游风险层要求人机验证：
//   HTTP 200 { success:false, code:"verification_required", message:"请先完成人机验证" }。
//   站点 /api/status 的 verification = { enabled:true, provider:"tencent", captcha_app_id:"191019766" }。
//   前端收到 verification_required 后弹腾讯 TCaptcha，完成后把 `ticket|randstr` 放进
//   请求头 `X-Risk-Tcaptcha` 重试原请求一次。票据一次性，每次重试都要新开一轮验证。
//
// 这个模块在后台起一个无头 Chromium（复用 browser-login 的启动器与同一个 AiPy UA），
// 注入官方 TCaptcha SDK，拿到验证票据后由 api.mjs 带着请求头重试原请求一次。
//   · TCaptcha 的题型由腾讯服务端决定：可能是滑块拼图，也可能是点选汉字 / 图标。
//     点选题不做识别 —— 直接关掉重开，直到出现滑块题；滑块拼图用画布像素相关性找
//     缺口（被半透明遮罩压暗的拼图块内容与滑块素材同源，归一化互相关峰值即缺口），
//     再用 CDP 发一串带抖动的鼠标轨迹把滑块拖到缺口。
//   · 串行队列：同一时间只起一个浏览器；失败不落盘、不在日志/错误里输出票据。

import { WEB } from "./context.mjs"
import { AIPY_UA } from "./ua.mjs"
import { launchLoginWindow } from "./browser-login.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 站点 verification 配置的纯解析（/api/status 的 data.verification） */
export function verificationConfigFromStatus(json) {
  const v = json?.data?.verification ?? json?.verification
  if (!v || typeof v !== "object") return { enabled: false, provider: "tencent", captchaAppId: "" }
  const provider = typeof v.provider === "string" && v.provider ? v.provider : "tencent"
  const id = v.captcha_app_id
  return {
    enabled: v.enabled === true,
    provider,
    captchaAppId: id === undefined || id === null ? "" : String(id),
  }
}

/** 前端同一张映射表（只列本插件会碰到的路径；路径不带查询串） */
const ACTION_BY_PATH = {
  "/api/user/checkin": "checkin",
  "/api/user/daily_tasks/claim": "daily_task_claim",
  "/api/sms/code": "sms_code",
  "/api/user/login/mobile": "login_mobile",
  "/api/user/register/mobile": "register_mobile",
}

export function verificationActionForPath(path) {
  const clean = String(path ?? "").split(/[?#]/)[0]
  return ACTION_BY_PATH[clean] || null
}

let configCache = null
const CONFIG_TTL_MS = 10 * 60_000

/** 读站点验证配置（只读公开 /api/status，内存缓存 10 分钟） */
export async function fetchVerificationConfig({ fetchImpl = fetch, now = Date.now, ttlMs = CONFIG_TTL_MS } = {}) {
  if (configCache && now() - configCache.at < ttlMs) return configCache.value
  try {
    const res = await fetchImpl(`${WEB}/api/status`, {
      headers: { accept: "application/json", "user-agent": AIPY_UA },
      signal: AbortSignal.timeout(10_000),
    })
    const json = await res.json()
    const value = verificationConfigFromStatus(json)
    configCache = { at: now(), value }
    return value
  } catch {
    return null
  }
}

async function fetchChallengeAppId(action, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`${WEB}/api/risk/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": AIPY_UA },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(10_000),
    })
    const json = await res.json()
    const id = json?.data?.captcha_app_id
    return id === undefined || id === null ? "" : String(id)
  } catch {
    return ""
  }
}

export function _resetRiskState() {
  configCache = null
}

// ── 最小 CDP 连接 ─────────────────────────────────────────────────────

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    let ws
    try {
      ws = new WebSocket(wsUrl)
    } catch (e) {
      reject(e)
      return
    }
    let seq = 0
    const pending = new Map()
    const listeners = new Map()
    const api = {
      on(method, fn) {
        const arr = listeners.get(method) || []
        arr.push(fn)
        listeners.set(method, arr)
      },
      send(method, params = {}, { timeoutMs = 20_000, sessionId } = {}) {
        return new Promise((res, rej) => {
          const id = ++seq
          const timer = setTimeout(() => {
            if (pending.delete(id)) rej(new Error(`CDP ${method} 超时`))
          }, timeoutMs)
          pending.set(id, { res, rej, timer })
          try {
            ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
          } catch (e) {
            clearTimeout(timer)
            pending.delete(id)
            rej(e)
          }
        })
      },
      close() {
        try {
          ws.close()
        } catch {}
      },
    }
    ws.addEventListener("open", () => resolve(api))
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket 连接失败")))
    ws.addEventListener("message", (ev) => {
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)
        pending.delete(msg.id)
        clearTimeout(p.timer)
        msg.error ? p.rej(new Error(msg.error.message || "CDP error")) : p.res(msg.result)
      } else if (msg.method) {
        for (const fn of listeners.get(msg.method) || []) {
          try {
            fn(msg.params, msg.sessionId)
          } catch {}
        }
      }
    })
  })
}

async function evalIn(cdp, expression, sessionId) {
  const r = await cdp.send(
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    { timeoutMs: 30_000, sessionId },
  )
  if (r?.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "页面脚本异常")
  }
  return r?.result?.value
}

async function pageTarget(port) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
      const list = await res.json()
      const page =
        list.find((p) => p.type === "page" && /trustoken\.cn/.test(p.url || "")) ||
        list.find((p) => p.type === "page")
      if (page?.webSocketDebuggerUrl) return page
    } catch {}
    await sleep(300)
  }
  throw new Error("浏览器页面没有就绪")
}

const PIECE_FIND_EXPR = `Array.from(document.querySelectorAll('.tc-fg-item')).find(e => {
  const r = e.getBoundingClientRect()
  return !/slider/.test(e.className) && r.width > 30 && r.width < 150 && r.height > 30 && r.height < 150
})`

/**
 * 在已打开的 iframe 会话里解滑块拼图：
 *   ① 取背景图（img_index=1）与拼图素材（img_index=0），在画布里找素材里带 alpha 的拼图块；
 *   ② 用拼图块的亮度做模板，在背景图里找「被压暗的同源内容」（归一化互相关最大处 = 缺口）；
 *   ③ 换算成页面坐标，用 CDP 拖动底部滑块到缺口。
 * 返回 capRes（ret===0 即拿到 ticket|randstr）；失败返回 null。
 */
async function solveSlide(cdp, sid, log = () => {}) {
  // 等滑块题的背景图、拼图素材、滑块都渲染出来（题型文案先到，图片稍晚）
  const readyDeadline = Date.now() + 8000
  while (Date.now() < readyDeadline) {
    try {
      const raw = await evalIn(
        cdp,
        `(() => {
          const bg = document.querySelector('#slideBg')
          const bgOk = !!bg && /url\\(/.test(getComputedStyle(bg).backgroundImage || '')
          const d = ${PIECE_FIND_EXPR}
          const pr = d ? d.getBoundingClientRect() : null
          const pieceOk = !!(pr && pr.width > 30 && /url\\(/.test(getComputedStyle(d).backgroundImage || ''))
          return JSON.stringify({ bg: bgOk, piece: pieceOk, slider: !!document.querySelector('.tc-slider-normal') })
        })()`,
        sid,
      )
      const st = raw ? JSON.parse(raw) : null
      if (st?.bg && st?.piece && st?.slider) break
    } catch {}
    await sleep(200)
  }
  await sleep(400)
  const geomRaw = await evalIn(
    cdp,
    `(async () => {
      const bg = document.querySelector('#slideBg')
      if (!bg) return JSON.stringify({ err: 'no bg' })
      const bgR = bg.getBoundingClientRect()
      const bgMatch = /url\\("([^"]+)"\\)/.exec(getComputedStyle(bg).backgroundImage || '')
      if (!bgMatch) return JSON.stringify({ err: 'no bg url' })
      const img = await createImageBitmap(await (await fetch(bgMatch[1])).blob())
      const cv = document.createElement('canvas')
      cv.width = img.width
      cv.height = img.height
      const ctx = cv.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const data = ctx.getImageData(0, 0, cv.width, cv.height).data
      const W = cv.width
      const H = cv.height
      const lum = new Float32Array(W * H)
      for (let i = 0; i < W * H; i++) lum[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]
      const pdiv = ${PIECE_FIND_EXPR}
      if (!pdiv) return JSON.stringify({ err: 'no piece div' })
      const pr = pdiv.getBoundingClientRect()
      const cs = getComputedStyle(pdiv)
      const pm = /url\\("([^"]+)"\\)/.exec(cs.backgroundImage || '')
      if (!pm) return JSON.stringify({ err: 'no piece url' })
      const pimg = await createImageBitmap(await (await fetch(pm[1])).blob())
      const pcv = document.createElement('canvas')
      pcv.width = pimg.width
      pcv.height = pimg.height
      const pctx = pcv.getContext('2d')
      pctx.drawImage(pimg, 0, 0)
      const pd = pctx.getImageData(0, 0, pcv.width, pcv.height).data
      const PW = pimg.width
      const PH = pimg.height
      const seen = new Uint8Array(PW * PH)
      const stack = new Int32Array(PW * PH)
      let box = null
      for (let i = 0; i < PW * PH; i++) {
        if (seen[i] || pd[i * 4 + 3] <= 128) continue
        let sp = 0
        stack[sp++] = i
        seen[i] = 1
        let n = 0
        let minx = PW
        let maxx = 0
        let miny = PH
        let maxy = 0
        while (sp) {
          const p = stack[--sp]
          const x = p % PW
          const y = (p - x) / PW
          n++
          if (x < minx) minx = x
          if (x > maxx) maxx = x
          if (y < miny) miny = y
          if (y > maxy) maxy = y
          if (x > 0 && pd[(p - 1) * 4 + 3] > 128 && !seen[p - 1]) { seen[p - 1] = 1; stack[sp++] = p - 1 }
          if (x < PW - 1 && pd[(p + 1) * 4 + 3] > 128 && !seen[p + 1]) { seen[p + 1] = 1; stack[sp++] = p + 1 }
          if (y > 0 && pd[(p - PW) * 4 + 3] > 128 && !seen[p - PW]) { seen[p - PW] = 1; stack[sp++] = p - PW }
          if (y < PH - 1 && pd[(p + PW) * 4 + 3] > 128 && !seen[p + PW]) { seen[p + PW] = 1; stack[sp++] = p + PW }
        }
        const w = maxx - minx + 1
        const h = maxy - miny + 1
        if (n > 2500 && w >= 55 && w <= 120 && h >= 55 && h <= 120 && (!box || n > box.n)) box = { n, x: minx, y: miny, w, h }
      }
      if (!box) return JSON.stringify({ err: 'no piece box' })
      const samples = []
      for (let y = 0; y < box.h; y += 4) {
        for (let x = 0; x < box.w; x += 4) {
          if (pd[((box.y + y) * PW + (box.x + x)) * 4 + 3] > 128) {
            const i = ((box.y + y) * PW + (box.x + x)) * 4
            samples.push([x, y, 0.299 * pd[i] + 0.587 * pd[i + 1] + 0.114 * pd[i + 2]])
          }
        }
      }
      let mp = 0
      for (const s of samples) mp += s[2]
      mp /= samples.length
      let vp = 0
      for (const s of samples) vp += (s[2] - mp) * (s[2] - mp)
      function nccAt(ox, oy) {
        let mb = 0
        for (const s of samples) mb += lum[(oy + s[1]) * W + ox + s[0]]
        mb /= samples.length
        let num = 0
        let vb = 0
        for (const s of samples) {
          const d = lum[(oy + s[1]) * W + ox + s[0]] - mb
          num += d * (s[2] - mp)
          vb += d * d
        }
        return num / (Math.sqrt(vb * vp) || 1)
      }
      const bgSize = cs.backgroundSize.split(' ').map((v) => parseFloat(v))
      const bp = cs.backgroundPosition.split(' ').map((v) => parseFloat(v))
      const bgScale = bgR.width / W
      const pcy = pr.y + (box.y + box.h / 2) * (bgSize[1] / PH) + bp[1]
      const expOy = Math.round((pcy - bgR.y) / bgScale - box.h / 2)
      const y0 = Math.max(0, expOy - 8)
      const y1 = Math.min(H - box.h, expOy + 8)
      let best = { score: -2, ox: 0, oy: 0 }
      for (let oy = y0; oy <= y1; oy += 2) {
        for (let ox = 0; ox + box.w <= W; ox += 4) {
          const s = nccAt(ox, oy)
          if (s > best.score) best = { score: s, ox, oy }
        }
      }
      const c0 = { ox: best.ox, oy: best.oy }
      for (let oy = Math.max(y0, c0.oy - 3); oy <= Math.min(y1, c0.oy + 3); oy++) {
        for (let ox = Math.max(0, c0.ox - 4); ox <= Math.min(W - box.w, c0.ox + 4); ox++) {
          const s = nccAt(ox, oy)
          if (s > best.score) best = { score: s, ox, oy }
        }
      }
      const pieceCenterX = pr.x + (box.x + box.w / 2) * (bgSize[0] / PW) + bp[0]
      const holeCenterX = bgR.x + (best.ox + box.w / 2) * bgScale
      const sliderEl = document.querySelector('.tc-slider-normal')
      if (!sliderEl) return JSON.stringify({ err: 'no slider' })
      const sl = sliderEl.getBoundingClientRect()
      return JSON.stringify({
        score: best.score,
        delta: Math.round(holeCenterX - pieceCenterX),
        prx: pr.x,
        slider: [sl.x, sl.y, sl.width, sl.height],
      })
    })()`,
    sid,
  )
  let g
  try {
    g = JSON.parse(geomRaw)
  } catch {
    log("slide: geom parse failed " + String(geomRaw).slice(0, 120))
    return null
  }
  if (!g || g.err || !(g.score > 0.62) || !(g.delta >= 5)) {
    log(`slide: rejected ${JSON.stringify(g).slice(0, 160)}`)
    return null
  }
  log(`slide: score=${Number(g.score).toFixed(2)} delta=${g.delta}`)

  const delta = g.delta
  const [sx, sy, sw, sh] = g.slider
  const startX = sx + sw / 2
  const startY = sy + sh / 2
  const rectRaw = await evalIn(
    cdp,
    `(() => { const f = document.querySelector('iframe[id^="tcaptcha_iframe"]'); if (!f) return 'null'; const r = f.getBoundingClientRect(); return JSON.stringify([r.x, r.y]) })()`,
  )
  const rect = rectRaw && rectRaw !== "null" ? JSON.parse(rectRaw) : null
  if (!rect) return null
  const X = rect[0] + startX
  const Y = rect[1] + startY
  const send = (type, x, y, buttons) =>
    cdp.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      buttons,
      clickCount: 1,
      pointerType: "mouse",
    })

  await send("mouseMoved", X, Y, 0)
  await sleep(110 + Math.floor(Math.random() * 80))
  await send("mousePressed", X, Y, 1)
  await sleep(90 + Math.floor(Math.random() * 70))
  const steps = 26 + Math.floor(Math.random() * 5)
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
    const jitter = i < steps ? Math.sin(i * 1.7 + Math.random()) * 1.1 : 0
    await send("mouseMoved", X + delta * eased + jitter, Y + Math.sin(i * 0.9) * 0.7, 1)
    await sleep(15 + Math.floor(Math.random() * 22))
  }
  await send("mouseMoved", X + delta, Y, 1)
  await sleep(160)
  // 校准：指针位移与拼图位移不是 1:1 时补一次
  const movedX = await evalIn(
    cdp,
    `(() => { const d = ${PIECE_FIND_EXPR}; return d ? d.getBoundingClientRect().x : NaN })()`,
    sid,
  )
  const movedDelta = Number(movedX) - Number(g.prx)
  let endX = X + delta
  if (Number.isFinite(movedDelta) && movedDelta > 10 && Math.abs(movedDelta - delta) > 1.5) {
    endX = X + delta / (movedDelta / delta)
    await send("mouseMoved", endX, Y, 1)
    await sleep(150)
  }
  await send("mouseReleased", endX, Y, 0)

  const t0 = Date.now()
  while (Date.now() - t0 < 4000) {
    try {
      const raw = await evalIn(cdp, `JSON.stringify(window.__capRes)`)
      const res = raw ? JSON.parse(raw) : null
      if (res) return res
    } catch {}
    await sleep(200)
  }
  return null
}

/**
 * 起无头 Chromium 完成一轮腾讯 TCaptcha：
 * 反复重开直到出现滑块题并拖成功，返回 { ticket, randstr }；超时/失败返回 null。
 */
export async function solveTencentCaptcha({ appId, maxOpens = 40, deadlineMs = 150_000, launcher = launchLoginWindow, log = () => {} } = {}) {
  if (!appId) throw new Error("站点没有返回验证码 appId")
  const win = await launcher(`${WEB}/`, { headless: true, timeoutMs: 30_000 })
  let cdp = null
  try {
    const page = await pageTarget(win.port)
    cdp = await connectCdp(page.webSocketDebuggerUrl)
    const attached = []
    cdp.on("Target.attachedToTarget", (p) => {
      if (p?.targetInfo?.type === "iframe") attached.push(p)
    })
    await cdp.send("Runtime.enable")
    await cdp.send("Page.enable")
    await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })

    // 等页面本体重载/跳转稳定，再注入 SDK（不然脚本会被导航冲掉）
    const readyDeadline = Date.now() + 15_000
    while (Date.now() < readyDeadline) {
      try {
        const st = await evalIn(
          cdp,
          `JSON.stringify({ ready: document.readyState, href: location.href })`,
        )
        const parsed = st ? JSON.parse(st) : null
        if (parsed?.ready === "complete" && /trustoken\.cn/.test(String(parsed.href || ""))) break
      } catch {}
      await sleep(300)
    }
    await sleep(600)

    async function openOnce() {
      let prevKey = ""
      const prevSession = attached[attached.length - 1]?.sessionId
      if (prevSession) {
        try {
          prevKey = String(
            await evalIn(
              cdp,
              `(() => { const b = document.querySelector('#slideBg'); return b ? getComputedStyle(b).backgroundImage || '' : '' })()`,
              prevSession,
            ) || "",
          )
        } catch {}
      }
      const shown = await evalIn(
        cdp,
        `(async () => {
          if (typeof window.TencentCaptcha !== 'function') {
            await new Promise((resolve) => {
              const s = document.createElement('script')
              s.src = 'https://turing.captcha.qcloud.com/TCaptcha.js'
              s.onload = () => resolve()
              s.onerror = () => resolve()
              document.head.appendChild(s)
            })
          }
          if (typeof window.TencentCaptcha !== 'function') return 'no-sdk'
          try { window.__cap && window.__cap.destroy && window.__cap.destroy() } catch {}
          window.__capRes = null
          window.__cap = new window.TencentCaptcha(${JSON.stringify(String(appId))}, (r) => { window.__capRes = r })
          window.__cap.show()
          return 'shown'
        })()`,
      )
      if (shown !== "shown") throw new Error("TCaptcha SDK 加载失败")
      const t0 = Date.now()
      let sid = null
      const enabled = new Set()
      while (Date.now() - t0 < 8000) {
        const latest = attached[attached.length - 1] || null
        if (latest && latest.sessionId !== sid) {
          sid = latest.sessionId
          try {
            await cdp.send("Runtime.enable", {}, { sessionId: sid, timeoutMs: 5000 })
            enabled.add(sid)
          } catch {}
        }
        if (sid && enabled.has(sid)) {
          try {
            const raw = await evalIn(
              cdp,
              `(() => {
                const b = document.querySelector('#slideBg')
                const key = b ? getComputedStyle(b).backgroundImage || '' : ''
                const txt = document.querySelector('#instructionText')?.textContent || ''
                return JSON.stringify({ key, txt })
              })()`,
              sid,
            )
            const st = raw ? JSON.parse(raw) : null
            if (st && st.txt && String(st.txt).trim() && st.key && st.key !== prevKey) {
              return { sid, txt: String(st.txt), key: String(st.key) }
            }
          } catch {}
        }
        try {
          const raw = await evalIn(cdp, `JSON.stringify(window.__capRes)`)
          const res = raw ? JSON.parse(raw) : null
          if (res) return { sid, txt: "", capres: res }
        } catch {}
        await sleep(200)
      }
      return { sid, txt: "" }
    }

    const deadline = Date.now() + deadlineMs
    for (let i = 0; i < maxOpens && Date.now() < deadline; i++) {
      const o = await openOnce()
      if (o.capres?.ret === 0 && o.capres.ticket) return { ticket: o.capres.ticket, randstr: o.capres.randstr }
      if (!/滑块|拼图|拖动/.test(o.txt || "")) {
        log(`open ${i}: skip (${String(o.txt || "").slice(0, 12)})`)
        continue
      }
      log(`open ${i}: slide`)
      const res = await solveSlide(cdp, o.sid, log)
      log(`open ${i}: slide ret=${res?.ret === undefined ? "null" : res.ret}`)
      if (res?.ret === 0 && res.ticket) return { ticket: res.ticket, randstr: res.randstr }
    }
    return null
  } finally {
    try {
      cdp?.close()
    } catch {}
    await win.close().catch(() => {})
  }
}

let verifyQueue = Promise.resolve()

/**
 * 给 api.mjs 用的验证入口：返回 { name, value }（请求头），无需验证返回 null；
 * 自动完成失败时抛错（调用方转成 captcha 错误）。串行执行，避免并发起多个浏览器。
 */
export function verifyRequest(opts = {}) {
  const run = verifyQueue.then(
    () => doVerifyRequest(opts),
    () => doVerifyRequest(opts),
  )
  verifyQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function doVerifyRequest({ path, action, deps = {} } = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch
  const config = await fetchVerificationConfig({ fetchImpl, ...(deps.configOpts || {}) })
  const cfg = config || { enabled: true, provider: "tencent", captchaAppId: "" }
  if (cfg.enabled === false) return null
  if (cfg.provider !== "tencent") {
    throw new Error(`站点当前使用 ${cfg.provider} 人机验证，暂不支持自动完成`)
  }
  const act = action || verificationActionForPath(path) || ""
  let appId = cfg.captchaAppId
  if (!appId) appId = await fetchChallengeAppId(act, { fetchImpl })
  if (!appId) throw new Error("站点没有返回验证码 appId")
  const solver = deps.solver ?? solveTencentCaptcha
  const res = await solver({ appId, log: deps.log ?? (() => {}), ...(deps.solverOpts || {}) })
  if (!res?.ticket) throw new Error("浏览器自动完成人机验证未成功")
  return { name: "X-Risk-Tcaptcha", value: `${res.ticket}|${res.randstr}` }
}
