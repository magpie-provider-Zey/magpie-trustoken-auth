// tests/redact.test.mjs —— 凭据脱敏与错误出口断言（2026-12-17）

import test from "node:test"
import assert from "node:assert/strict"

import { redactText, redactHeaders, redactError } from "../src/infra/redact.mjs"
import { ApiError, read } from "../src/api.mjs"
import { usageErrorText } from "../src/hooks/usage.mjs"
import { readJsonBody } from "../src/oauth.mjs"
import { createAipyTask } from "../src/aipy-local.mjs"

const SECRET_KEY = "UaylSECRETKEY1234567890"
const SECRET_BEARER = "Bearer abcdefghijklmnop123456"
const SECRET_COOKIE = "session=SESSIONSECRET999999"

test("redact: Bearer / cookie / access_token / api_key / sk- / Uayl / JWT 都会被抹掉", () => {
  const raw = [
    `Authorization: ${SECRET_BEARER}`,
    `cookie: ${SECRET_COOKIE}`,
    `{"access_token":"accSECRET123456","refresh_token":"refSECRET123456","api_key":"apiSECRET123456"}`,
    `apiKey=${SECRET_KEY} key=sk-abcdefghijklmnop123456`,
    `jwt=eyJhbGciOiJfake.abcdefghijklmnop123456.qrstuvwxyz012345`,
  ].join(" | ")
  const out = redactText(raw)
  for (const needle of ["abcdefghijklmnop123456", "SESSIONSECRET999999", "accSECRET123456", "refSECRET123456", "apiSECRET123456", SECRET_KEY, "eyJhbGciOiJfake"]) {
    assert.ok(!out.includes(needle), `脱敏后仍包含 ${needle}`)
  }
  assert.ok(out.includes("[REDACTED]"))
  assert.equal(redactText("普通错误：模型不存在"), "普通错误：模型不存在")
})

test("redact: redactHeaders 只抹敏感头，保留普通头", () => {
  const out = redactHeaders({ Authorization: SECRET_BEARER, cookie: SECRET_COOKIE, "content-type": "application/json", "x-trace": "Bearer zzzzzzzzzz" })
  assert.equal(out.Authorization, "[REDACTED]")
  assert.equal(out.cookie, "[REDACTED]")
  assert.equal(out["content-type"], "application/json")
  assert.ok(!out["x-trace"].includes("zzzzzzzzzz"))
})

test("redact: ApiError 消息与 api.read 坏 JSON 错误不含 token", async () => {
  const e = new ApiError(`上游说 ${SECRET_BEARER} ${SECRET_COOKIE}`)
  assert.ok(!e.message.includes("abcdefghijklmnop123456"))
  assert.ok(!e.message.includes("SESSIONSECRET999999"))

  const res = new Response(`not json ${SECRET_BEARER} ${SECRET_COOKIE}`, { status: 500 })
  await assert.rejects(
    () => read(res, "https://example/api"),
    (err) => {
      assert.ok(!err.message.includes("abcdefghijklmnop123456"), err.message)
      assert.ok(!err.message.includes("SESSIONSECRET999999"))
      return true
    },
  )
})

test("redact: usage / oauth / aipy-local 的错误出口不含 token", async () => {
  const usageMsg = usageErrorText(new Error(`boom ${SECRET_BEARER} access_token=abcdefghijkl`))
  assert.ok(!usageMsg.includes("abcdefghijklmnop123456"))
  assert.ok(!usageMsg.includes("abcdefghijkl"))

  await assert.rejects(
    () => readJsonBody({ text: async () => `oops ${SECRET_BEARER}` }),
    (err) => {
      assert.ok(!err.message.includes("abcdefghijklmnop123456"))
      return true
    },
  )

  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(`html ${SECRET_BEARER} ${SECRET_COOKIE}`, { status: 200 })
  try {
    await assert.rejects(
      () => createAipyTask({ port: 1, apiKey: SECRET_KEY, title: "t", instruction: "i", model: "m" }),
      (err) => {
        assert.ok(!err.message.includes("abcdefghijklmnop123456"))
        assert.ok(!err.message.includes("SESSIONSECRET999999"))
        assert.ok(!err.message.includes(SECRET_KEY))
        return true
      },
    )
  } finally {
    globalThis.fetch = realFetch
  }
  assert.ok(!redactError(new Error(SECRET_BEARER)).includes("abcdefghijklmnop123456"))
})
