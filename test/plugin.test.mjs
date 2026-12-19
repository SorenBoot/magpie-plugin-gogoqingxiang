import assert from "node:assert/strict"
import { createServer } from "node:http"
import { test } from "node:test"
import { GogoQingxiangPlugin } from "../index.mjs"

async function fixture(t) {
  const calls = []
  const state = {
    token: "web-valid", claimed: false, enabled: true, claims: 0, refreshes: 0, failClaim: false, balance: 40.25,
    createDenied: false,
    groups: [
      { id: 1, name: "GPT", platform: "openai", status: "active" },
      { id: 2, name: "Claude", platform: "anthropic", status: "active", claude_code_only: true },
    ],
    keys: [
      { id: 1, key: "sk-openai", group_id: 1, status: "active" },
      { id: 2, key: "sk-anthropic", group_id: 2, status: "active" },
    ],
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    const body = raw ? JSON.parse(raw) : undefined
    const url = new URL(request.url, "http://localhost")
    calls.push({ path: url.pathname, query: url.searchParams, method: request.method, headers: request.headers, raw, body })
    const json = (data, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(data))
    }
    const panel = data => json({ code: 0, data })
    if (url.pathname === "/api/v1/auth/refresh") {
      state.refreshes++
      await new Promise(done => setTimeout(done, 15))
      state.token = "web-new"
      return panel({ access_token: state.token, refresh_token: "refresh-new", expires_in: 3600 })
    }
    if (url.pathname.startsWith("/api/") && request.headers.authorization !== `Bearer ${state.token}`) {
      return json({ code: "UNAUTHORIZED", message: "Expired session" }, 401)
    }
    if (url.pathname === "/api/v1/auth/me") return panel({ id: 7, email: "gogo@example.test" })
    if (url.pathname === "/api/v1/groups/available") return panel(state.groups)
    if (url.pathname === "/api/v1/keys" && request.method === "GET") return panel({
      page: 1, page_size: 100, total: state.keys.length, pages: 1, items: state.keys,
    })
    if (url.pathname === "/api/v1/keys" && request.method === "POST") {
      if (state.createDenied) return json({ code: "FORBIDDEN", message: "Key creation is disabled" }, 403)
      await new Promise(done => setTimeout(done, 15))
      const created = { id: state.keys.length + 1, key: `sk-group-${body.group_id}`, group_id: body.group_id, status: "active" }
      state.keys.push(created)
      return panel(created)
    }
    if (url.pathname === "/api/v1/check-in/status") return panel({
      enabled: state.enabled, checked_in_today: state.claimed, current_streak: state.claimed ? 2 : 1,
    })
    if (url.pathname === "/api/v1/check-in") {
      state.claims++
      if (state.failClaim) return json({ code: "INTERNAL_ERROR", message: "Claim failed" }, 500)
      const already = state.claimed
      state.claimed = true
      return panel({ already_checked_in: already, reward_amount: 5 })
    }
    if (url.pathname === "/v1/usage") return json({
      balance: state.balance, unit: "USD", planName: "钱包余额",
      usage: { today: { actual_cost: 0.125, requests: 3, total_tokens: 256 } },
    })
    if (url.pathname === "/v1/models") {
      const token = request.headers.authorization?.slice(7)
      const createdGroup = Number(/^sk-group-(\d+)$/.exec(token ?? "")?.[1])
      const group = state.groups.find(group => group.id === createdGroup)
      if (token === "sk-openai" || group?.platform === "openai") return json({ models: [{
        slug: "gpt-test", display_name: "GPT Test", supported_reasoning_levels: [{ effort: "high" }],
      }] })
      if (token === "sk-anthropic" || group?.platform === "anthropic") return json({ data: [{ id: "claude-test", display_name: "Claude Test" }] })
      return json({ error: { message: "Invalid key" } }, 401)
    }
    if (body?.stream) {
      response.writeHead(200, { "content-type": "text/event-stream", "x-passthrough": "yes" })
      response.end('event: test\ndata: {"text":"first"}\n\ndata: [DONE]\n\n')
      return
    }
    return json({ received: body })
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const auth = {}
  const plugin = await GogoQingxiangPlugin({ client: { auth: {
    async set({ body }) { Object.assign(auth, body) },
  } } }, { baseUrl: origin + "/v1" })
  const signed = await plugin.auth.methods[2].authorize({ accessToken: JSON.stringify({
    access_token: "web-valid", refresh_token: "refresh-valid",
  }) })
  assert.equal(signed.type, "success", signed.error)
  Object.assign(auth, signed)
  const loader = await plugin.auth.loader(async () => auth)
  return { origin, auth, plugin, loader, calls, state }
}

test("网页登录复用现有分组密钥，按真实分组选择 Responses 与 Messages", async t => {
  const f = await fixture(t)
  const models = await f.plugin.provider.models({ models: {} }, { auth: f.auth })
  assert.equal(f.auth.accountId, "gogo@example.test")
  assert.equal(models["gpt-test--g1"].api.npm, "@ai-sdk/openai")
  assert.equal(models["gpt-test--g1"].name, "GPT Test · GPT")
  assert.equal(models["claude-test--g2"].api.npm, "@ai-sdk/anthropic")
  assert.equal(models["claude-test--g2"].name, "Claude Test · Claude")
  assert.deepEqual(models["gpt-test--g1"].variants, { high: { reasoningEffort: "high" } })
  assert.ok(f.calls.some(call => call.query.get("client_version") === "0.158.0"))
  assert.ok(!f.calls.some(call => call.path === "/api/v1/keys" && call.method !== "GET"))
})

test("并发刷新同一账号不会重复创建分组密钥", async t => {
  const f = await fixture(t)
  f.state.keys = []
  f.calls.length = 0
  await Promise.all([
    f.plugin.provider.models({ models: {} }, { auth: f.auth, refresh: true }),
    f.plugin.provider.models({ models: {} }, { auth: f.auth, refresh: true }),
  ])
  assert.deepEqual(f.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST")
    .map(call => call.body.group_id), [1, 2])
})

test("零 Key 账号自动覆盖动态分组，刷新复用密钥且模型使用所属分组", async t => {
  const f = await fixture(t)
  f.state.keys = []
  f.state.groups = [
    { id: 1, name: "GPT", platform: "openai", status: "active" },
    { id: 2, name: "Claude", platform: "anthropic", status: "active" },
    { id: 3, name: "GPT 特惠", platform: "openai", status: "active" },
    { id: 4, name: "Claude 特惠", platform: "anthropic", status: "active" },
    { id: 5, name: "GPT 备用", platform: "openai", status: "active" },
  ]
  f.calls.length = 0
  const auth = await f.plugin.auth.methods[2].authorize({ accessToken: f.state.token })
  assert.equal(auth.type, "success", auth.error)
  assert.equal(auth.metadata.routes.length, 5)
  assert.equal(auth.metadata.keyPinned, undefined)
  assert.deepEqual(f.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST")
    .map(call => call.body), [
    { name: "Magpie · GPT", group_id: 1 },
    { name: "Magpie · Claude", group_id: 2 },
    { name: "Magpie · GPT 特惠", group_id: 3 },
    { name: "Magpie · Claude 特惠", group_id: 4 },
    { name: "Magpie · GPT 备用", group_id: 5 },
  ])
  const models = await f.plugin.provider.models({ models: {} }, { auth, refresh: true })
  assert.deepEqual(Object.keys(models), [
    "gpt-test--g1", "claude-test--g2", "gpt-test--g3", "claude-test--g4", "gpt-test--g5",
  ])
  assert.equal(f.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST").length, 5)
  const loader = await f.plugin.auth.loader(async () => auth)
  for (const [model, group] of [["gpt-test--g3", 3], ["claude-test--g4", 4]]) {
    await loader.fetch(f.origin + (model.startsWith("claude") ? "/v1/messages" : "/v1/responses"), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, input: "hello" }),
    })
    assert.equal(f.calls.at(-1).headers.authorization, `Bearer sk-group-${group}`)
  }
})

test("失效的分组不能回退到默认密钥", async t => {
  const f = await fixture(t)
  await assert.rejects(f.loader.fetch(f.origin + "/v1/responses", {
    method: "POST", body: JSON.stringify({ model: "gpt-test--g99", input: "hello" }),
  }), /没有此分组模型/)
  assert.ok(!f.calls.some(call => call.path === "/v1/responses"))
})

test("网页登录和 API Key 均可读取余额与今日用量，不提交签到", async t => {
  const f = await fixture(t)
  for (const auth of [f.auth, { type: "api", key: "sk-openai" }]) {
    const result = await f.plugin.auth.usage(async () => auth)
    assert.equal(result.balance, "40.25 USD")
    assert.deepEqual(result.windows, [
      { name: "账户余额", balance: 40.25, unit: "USD" },
      { name: "今日消费", aside: true, display: "0.1250 USD · 3 次请求 · 256 tokens" },
    ])
    assert.equal(f.calls.at(-1).headers.authorization, "Bearer sk-openai")
    assert.equal(f.calls.at(-1).query.get("timezone"), "Asia/Shanghai")
  }
  assert.equal(f.state.claims, 0)
  f.state.balance = 0
  assert.equal((await f.plugin.auth.usage(async () => f.auth)).balance, "0.00 USD")
  f.state.balance = "invalid"
  assert.deepEqual(await f.plugin.auth.usage(async () => f.auth), { error: "轻享AI 额度或用量格式异常", windows: [] })
})

test("Responses 注入 Codex 身份并使用 OpenAI 分组密钥，保留完整请求", async t => {
  const f = await fixture(t)
  const payload = { model: "gpt-test", input: [{ role: "user", content: "hello" }], tools: [], store: false }
  const body = JSON.stringify(payload, null, 2)
  const response = await f.loader.fetch(f.origin + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer stale", "x-api-key": "stale" }, body,
  })
  assert.equal(response.status, 200)
  const call = f.calls.at(-1)
  assert.equal(call.headers.authorization, "Bearer sk-openai")
  assert.equal(call.headers["x-api-key"], undefined)
  assert.match(call.headers["user-agent"], /^codex_cli_rs\//)
  assert.equal(call.headers.originator, "codex_cli_rs")
  assert.match(call.headers["x-codex-window-id"], /^[a-f0-9-]{36}$/)
  assert.equal(call.raw, body)
})

test("Messages 补齐 Claude Code 身份并保留用户系统指令与 beta", async t => {
  const f = await fixture(t)
  const payload = { model: "claude-test", system: "custom system", messages: [{ role: "user", content: "hello" }], max_tokens: 40 }
  await f.loader.fetch(new Request(f.origin + "/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", "anthropic-beta": "test-beta" }, body: JSON.stringify(payload),
  }))
  const call = f.calls.at(-1)
  assert.equal(call.headers.authorization, "Bearer sk-anthropic")
  assert.match(call.headers["user-agent"], /^claude-cli\//)
  assert.equal(call.headers["x-app"], "cli")
  assert.equal(call.headers["anthropic-version"], "2023-06-01")
  assert.equal(call.headers["anthropic-beta"], "test-beta,claude-code-20250219")
  assert.equal(call.body.system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.")
  assert.equal(call.body.system[1].text, payload.system)
  assert.deepEqual(call.body.messages, payload.messages)
  assert.equal(call.body.max_tokens, payload.max_tokens)
  const metadata = JSON.parse(call.body.metadata.user_id)
  assert.match(metadata.device_id, /^[a-f0-9]{64}$/)
  assert.match(metadata.session_id, /^[a-f0-9-]{36}$/)
})

test("流式响应原样透传，不重试或改写输出", async t => {
  const f = await fixture(t)
  const response = await f.loader.fetch(f.origin + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-test", input: "hello", stream: true }),
  })
  assert.equal(response.headers.get("x-passthrough"), "yes")
  assert.equal(await response.text(), 'event: test\ndata: {"text":"first"}\n\ndata: [DONE]\n\n')
  assert.equal(f.calls.filter(call => call.path === "/v1/responses").length, 1)
})

test("跨源请求不携带模型密钥或网页令牌", async t => {
  const f = await fixture(t)
  const foreign = createServer((request, response) => {
    assert.equal(request.headers.authorization, undefined)
    assert.equal(request.headers["x-api-key"], undefined)
    assert.equal(request.headers["x-openai-actor-authorization"], undefined)
    response.end("ok")
  })
  await new Promise(done => foreign.listen(0, "127.0.0.1", done))
  t.after(() => { foreign.closeAllConnections(); foreign.close() })
  const response = await f.loader.fetch(`http://127.0.0.1:${foreign.address().port}/other`, {
    headers: { authorization: "secret", "x-api-key": "secret", "x-openai-actor-authorization": "secret" },
  })
  assert.equal(await response.text(), "ok")
})

test("并发签到只提交一次 POST，再次签到只读状态", async t => {
  const f = await fixture(t)
  const getAuth = async () => f.auth
  const results = await Promise.all([f.plugin.auth.checkin(getAuth), f.plugin.auth.checkin(getAuth)])
  assert.ok(results.every(result => result.outcome === "claimed" && result.credit === 5))
  assert.equal(results[0].streak, 2)
  assert.equal(f.state.claims, 1)
  assert.equal(f.calls.find(call => call.path === "/api/v1/check-in").raw, "")
  assert.equal((await f.plugin.auth.checkin(getAuth)).outcome, "done")
  assert.equal(f.state.claims, 1)
})

test("签到暂停与失败分别处理，失败不重发领取请求", async t => {
  const f = await fixture(t)
  f.state.enabled = false
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, "inactive")
  assert.equal(f.state.claims, 0)
  f.state.enabled = true
  f.state.failClaim = true
  assert.equal((await f.plugin.auth.checkin(async () => f.auth)).outcome, "failed")
  assert.equal(f.state.claims, 1)
})

test("并发刷新只续期一次并保存到当前账号", async t => {
  const f = await fixture(t)
  f.state.token = "web-expired"
  await Promise.all([f.plugin.auth.checkin(async () => f.auth), f.plugin.auth.checkin(async () => f.auth)])
  assert.equal(f.state.refreshes, 1)
  assert.equal(f.auth.panelToken, "web-new")
  assert.equal(f.auth.refresh, "refresh-new")
})

test("手动刷新模型不会覆盖刚续期的网页会话", async t => {
  const f = await fixture(t)
  const snapshot = { ...f.auth }
  f.state.token = "web-expired"
  await f.plugin.provider.models({ models: {} }, { auth: snapshot, refresh: true })
  assert.equal(f.state.refreshes, 1)
  assert.equal(f.auth.panelToken, "web-new")
  assert.equal(f.auth.refresh, "refresh-new")
})

test("密钥分页中重复 ID 不被当作完整目录", async t => {
  const f = await fixture(t)
  f.state.keys[1] = { ...f.state.keys[1], id: f.state.keys[0].id }
  const result = await f.plugin.auth.methods[2].authorize({ accessToken: f.state.token })
  assert.equal(result.type, "failed")
  assert.match(result.error, /密钥|Key/)
})

test("错误协议不发送请求，已有 Codex 窗口标识保持不变", async t => {
  const f = await fixture(t)
  await assert.rejects(f.loader.fetch(f.origin + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-test", input: "hello" }),
  }), /不支持当前请求协议/)
  assert.equal(f.calls.filter(call => call.path === "/v1/responses").length, 0)
  await f.loader.fetch(f.origin + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", "x-codex-window-id": "existing-window" },
    body: JSON.stringify({ model: "gpt-test", input: "hello" }),
  })
  assert.equal(f.calls.at(-1).headers["x-codex-window-id"], "existing-window")
})

test("API Key 登录验证所选协议，缺少网页会话不能签到", async t => {
  const f = await fixture(t)
  const signed = await f.plugin.auth.methods[1].authorize({ apiKey: "sk-anthropic", client: "claude-code" })
  assert.equal(signed.type, "success")
  assert.equal((await f.plugin.auth.checkin(async () => signed)).outcome, "ineligible")
  assert.equal((await f.plugin.auth.methods[1].authorize({ apiKey: "bad", client: "codex" })).type, "failed")
})

test("网页令牌没有可用分组且不能创建时登录失败", async t => {
  const f = await fixture(t)
  f.state.keys = []
  f.state.createDenied = true
  const result = await f.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })
  assert.equal(result.type, "failed")
  assert.match(result.error, /分组「GPT」.*Key 数量或每小时创建限制/)
})
