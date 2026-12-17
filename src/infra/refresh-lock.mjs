// src/infra/refresh-lock.mjs —— 续期/探测的并发单飞锁（照 marvis src/marvis/refresh-lock.mjs）
//
// 同一个账号（key 必须来自凭据哈希，不能用 provider id）的并发 refresh 只探一次；
// 第二个调用拿到同一个 in-flight Promise。成功结果短时回放；失败不缓存。
// 失败不缓存：下一次调用必须重新探测，不能让一次网络抖动把账号钉死。

const DEFAULT_REPLAY_MS = 60_000

export function createRefreshLock({ replayMs = DEFAULT_REPLAY_MS } = {}) {
  if (typeof replayMs !== "number" || !Number.isFinite(replayMs) || replayMs < 0) {
    throw new TypeError(`createRefreshLock: replayMs 必须是非负有限数字，收到 ${replayMs}`)
  }
  /** @type {Map<string, Promise<unknown>>} */
  const inflight = new Map()
  /** @type {Map<string, { value: unknown, expiresAt: number }>} */
  const replay = new Map()

  function assertKey(key) {
    if (typeof key !== "string" || key.trim() === "") {
      throw new TypeError("refresh lock 的 key 必须是非空字符串（来自凭据哈希，不能用 provider id）")
    }
  }

  function sweep() {
    const at = Date.now()
    let removed = 0
    for (const [key, entry] of replay) {
      if (entry.expiresAt <= at) {
        replay.delete(key)
        removed += 1
      }
    }
    return removed
  }

  return {
    run(key, fn) {
      assertKey(key)
      if (typeof fn !== "function") throw new TypeError("refresh lock 的 fn 必须是函数")
      sweep()
      const cached = replay.get(key)
      if (cached) {
        if (cached.expiresAt > Date.now()) return Promise.resolve(cached.value)
        replay.delete(key)
      }
      const pending = inflight.get(key)
      if (pending) return pending
      const task = Promise.resolve()
        .then(fn)
        .then((value) => {
          replay.set(key, { value, expiresAt: Date.now() + replayMs })
          return value
        })
        .finally(() => {
          if (inflight.get(key) === task) inflight.delete(key)
        })
      inflight.set(key, task)
      return task
    },
    clear(key) {
      assertKey(key)
      replay.delete(key)
    },
    sweep,
    get size() {
      return replay.size
    },
    get pending() {
      return inflight.size
    },
  }
}
