// src/pipeline/sse.mjs —— 逐行保留换行的 SSE 流转换
//
// 只按行处理，不把整条流读干：
//   · 跨 chunk 的半行留在 buffer 里，下一块拼上再吐；
//   · 原样保留 LF / CRLF 与空行；
//   · ensureDone=true 时，流结束前若没见过 `data: [DONE]` 就补一条；
//   · 见过 [DONE] 就停止读取上游（不把后面的垃圾读干）；
//   · idleMs 给定时，超过这么久没有新字节就报「SSE 空闲超时」。

export function transformSseStream(body, transformLine, { ensureDone = false, idleMs = 0, onIdle = null } = {}) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  if (!body) return body

  const reader = body.getReader()
  let buffer = ""
  let eof = false
  let sawDone = false
  let finished = false
  let pending = []
  let idleTimer = null
  let timedOut = false
  let ctrl = null

  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
  }
  const armIdle = () => {
    if (!idleMs || timedOut) return
    clearIdle()
    idleTimer = setTimeout(() => {
      timedOut = true
      const err = new Error(`SSE 空闲超时：${idleMs}ms 内没有收到新字节`)
      err.code = "sse_idle_timeout"
      try {
        onIdle?.(err)
      } catch {}
      try {
        reader.cancel(err).catch(() => {})
      } catch {}
      try {
        ctrl?.error(err)
      } catch {}
    }, idleMs)
  }

  const emitLine = (raw, ending) => {
    pending.push(encoder.encode(transformLine(raw) + ending))
  }

  const isDoneLine = (line) => {
    const m = /^data:[ \t]?(.*)$/.exec(line)
    return !!m && m[1].trim() === "[DONE]"
  }

  const drainLines = () => {
    for (;;) {
      const cut = buffer.indexOf("\n")
      if (cut < 0) break
      const raw = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 1)
      if (raw.endsWith("\r")) {
        const line = raw.slice(0, -1)
        emitLine(line, "\r\n")
        if (isDoneLine(line)) {
          sawDone = true
          eof = true
          try {
            reader.cancel().catch(() => {})
          } catch {}
          break
        }
      } else {
        emitLine(raw, "\n")
        if (isDoneLine(raw)) {
          sawDone = true
          eof = true
          try {
            reader.cancel().catch(() => {})
          } catch {}
          break
        }
      }
    }
  }

  const finish = () => {
    if (finished) return
    finished = true
    clearIdle()
    if (buffer) {
      emitLine(buffer, "")
      if (isDoneLine(buffer)) sawDone = true
      buffer = ""
    }
    if (ensureDone && !sawDone) {
      pending.push(encoder.encode("data: [DONE]\n\n"))
      sawDone = true
    }
  }

  return new ReadableStream({
    start(controller) {
      ctrl = controller
    },
    async pull(controller) {
      try {
        for (;;) {
          if (pending.length) {
            controller.enqueue(pending.shift())
            return
          }
          if (finished) {
            controller.close()
            return
          }
          if (eof) {
            finish()
            if (pending.length) {
              controller.enqueue(pending.shift())
              return
            }
            controller.close()
            return
          }
          armIdle()
          const { value, done } = await reader.read()
          if (timedOut) return
          if (done) {
            buffer += decoder.decode()
            eof = true
            continue
          }
          buffer += decoder.decode(value, { stream: true })
          drainLines()
        }
      } catch (e) {
        clearIdle()
        finished = true
        if (!timedOut) {
          try {
            controller.error(e)
          } catch {}
        }
      }
    },
    cancel(reason) {
      clearIdle()
      finished = true
      try {
        return reader.cancel(reason)
      } catch {}
      return undefined
    },
  })
}
