import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

test("真实 Magpie 宿主升级旧账号、补齐动态分组并在重启后恢复", {
  skip: !process.env.MAGPIE_HOST || !process.env.MAGPIE_BUN,
}, async t => {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "host-test-"))
  const authPath = join(directory, "accounts.json")
  const unexpected = []
  const state = {
    claimed: false, claims: 0, modelCalls: [], keyCreations: [], idempotency: new Map(),
    panelToken: "web-host-test", unavailable: new Set(),
    groups: [
      { id: 1, name: "OpenAI", platform: "openai", status: "active", rate_multiplier: 1, max_reasoning_effort: "high" },
      { id: 2, name: "Anthropic", platform: "anthropic", status: "active" },
      { id: 34, name: "特惠", platform: "openai", status: "active", rate_multiplier: 0.07 },
      { id: 35, name: "OpenAI 备用", platform: "openai", status: "active", rate_multiplier: 0.8 },
      { id: 36, name: "Anthropic 备用", platform: "anthropic", status: "active", rate_multiplier: 0.9 },
    ],
  }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost")
    const token = request.headers.authorization?.slice(7)
    const json = value => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify(value))
    }
    const panel = data => json({ code: 0, data })
    if (url.pathname.startsWith("/api/v1/") && token !== state.panelToken) {
      response.statusCode = 401
      return json({ code: "UNAUTHORIZED", message: url.pathname.endsWith("/refresh") ? "invalid refresh token" : "Invalid test session" })
    }
    if (url.pathname === "/api/v1/auth/me") return panel({ id: 1, email: "account@gogoqingxiang.test" })
    if (url.pathname === "/api/v1/groups/available") return panel(state.groups)
    if (url.pathname === "/api/v1/keys" && request.method === "GET") return panel({
      page: 1, page_size: 100, total: state.keyCreations.length, pages: 1, items: state.keyCreations,
    })
    if (url.pathname === "/api/v1/keys" && request.method === "POST") {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const idempotencyKey = request.headers["idempotency-key"]
      const replay = state.idempotency.get(idempotencyKey)
      if (replay) return panel(replay)
      const created = { id: state.keyCreations.length + 1, group_id: body.group_id, key: `sk-group-${body.group_id}-host-test`, status: "active" }
      state.keyCreations.push({ ...created, name: body.name })
      state.idempotency.set(idempotencyKey, created)
      return panel(created)
    }
    if (url.pathname === "/v1/usage" && (token === "sk-group-1-host-test" || token === "sk-legacy-host-test")) return json({
      balance: 40.25, unit: "USD", planName: "钱包余额",
      usage: { today: { actual_cost: 0, requests: 0, total_tokens: 0 } },
    })
    if (url.pathname === "/v1/models" && state.unavailable.has(token)) {
      response.statusCode = 503
      return json({ error: { message: "No available OpenAI accounts" } })
    }
    if (url.pathname === "/v1/models" && token === "sk-group-1-host-test") return json({ models: [
      { slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", supported_reasoning_levels: [{ effort: "high" }, { effort: "max" }] },
    ] })
    if (url.pathname === "/v1/models" && token === "sk-group-34-host-test") return json({ models: [
      { slug: "gpt-6.3-astra", supported_reasoning_levels: [{ effort: "none" }] },
    ] })
    if (url.pathname === "/v1/models" && token === "sk-legacy-host-test") return json({ models: [
      { slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", supported_reasoning_levels: [{ effort: "high" }, { effort: "max" }] },
    ] })
    if (url.pathname === "/v1/models" && token === "sk-group-35-host-test") return json({ models: [
      { slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra", supported_reasoning_levels: [{ effort: "high" }] },
    ] })
    if (url.pathname === "/v1/models" && token === "sk-group-2-host-test") return json({ data: [
      { id: "claude-test", display_name: "Claude Test" },
    ] })
    if (url.pathname === "/v1/models" && token === "sk-group-36-host-test") return json({ data: [
      { id: "claude-test", display_name: "Claude Test" },
    ] })
    if (url.pathname === "/v1/responses" || url.pathname === "/v1/messages") {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      state.modelCalls.push({ path: url.pathname, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()) })
      return json({ id: url.pathname === "/v1/responses" ? "codex-response" : "claude-response" })
    }
    if (url.pathname === "/api/v1/check-in/status") return panel({
      enabled: true, checked_in_today: state.claimed, current_streak: state.claimed ? 1 : 0,
    })
    if (url.pathname === "/api/v1/check-in" && request.method === "POST") {
      state.claims++
      state.claimed = true
      return panel({ already_checked_in: false, reward_amount: 5 })
    }
    unexpected.push(`${request.method} ${url.pathname}`)
    response.statusCode = 404
    return json({ code: "NOT_FOUND", message: "Unexpected test request" })
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const pending = new Map()
  const logs = []
  let host
  let serial = 0
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Magpie ${method} 超时\n${logs.join("")}`))
    }, 20000)
    pending.set(id, { resolve, reject, timer, chunks: [] })
    host.stdin.write(JSON.stringify({ id, method, params }) + "\n")
  })
  const stop = async () => {
    if (!host || host.exitCode !== null) return
    const done = new Promise(resolve => host.once("exit", resolve))
    host.stdin.end()
    await done
  }
  const start = async () => {
    host = spawn(process.env.MAGPIE_BUN, ["run", process.env.MAGPIE_HOST], {
      cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    })
    host.stderr.on("data", chunk => logs.push(chunk.toString()))
    createInterface({ input: host.stdout }).on("line", line => {
      const message = JSON.parse(line)
      const call = pending.get(message.id)
      if (!call) return
      if (message.event === "head") { call.head = message; return }
      if (message.event === "chunk") { call.chunks.push(Buffer.from(message.data, "base64")); return }
      clearTimeout(call.timer)
      pending.delete(message.id)
      if (message.error) return call.reject(new Error(message.error.message))
      call.resolve(call.head ? { status: call.head.status, body: Buffer.concat(call.chunks).toString() } : message.result)
    })
    const plugin = fileURLToPath(new URL("../", import.meta.url))
    const result = await rpc("init", { directory, authPath, plugins: [{ spec: plugin, target: plugin,
      options: { baseUrl: origin + "/v1", panelBaseUrl: origin } }] })
    assert.equal(result.plugins.length, 1)
    assert.equal(result.plugins[0].error, undefined, logs.join(""))
  }
  t.after(async () => {
    await stop()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    assert.equal(dirname(await realpath(directory)), await realpath(root))
    await rm(directory, { recursive: true, force: true })
  })

  await writeFile(authPath, JSON.stringify({
    gogoqingxiang: {
      type: "oauth",
      access: "sk-legacy-host-test",
      refresh: "refresh-legacy-host-test",
      expires: Date.now() + 3600000,
      accountId: "account@gogoqingxiang.test",
      panelToken: "web-host-test",
      metadata: {
        userId: 1,
        keyPinned: true,
        routes: [{ key: "sk-legacy-host-test", client: "codex", group: "OpenAI", groupId: 1 }],
        modelRoutes: {
          "gpt-6.3-astra": {
            key: "sk-legacy-host-test", client: "codex",
            group: "OpenAI", groupId: 1, model: "gpt-6.3-astra",
          },
        },
      },
    },
  }, null, 2), "utf8")
  await start()
  const initial = (await rpc("providers")).find(provider => provider.id === "gogoqingxiang")
  assert.equal(initial.signedIn, true)
  const signedIn = (await rpc("providers", { refresh: ["gogoqingxiang"] }))
    .find(provider => provider.id === "gogoqingxiang")
  assert.equal(signedIn.signedIn, true)
  const standard = signedIn.models.find(model => model.id === "gpt-6.3-astra")
  assert.equal(standard.npm, "@ai-sdk/openai")
  assert.equal(standard.name, "GPT 6.3 Astra · OpenAI · 1×")
  assert.deepEqual(standard.variants, ["high"])
  assert.equal(signedIn.models.filter(model => model.id === "gpt-6.3-astra").length, 1)
  assert.equal(signedIn.models.find(model => model.id === "claude-test").npm, "@ai-sdk/anthropic")
  const wallet = await rpc("usage", { provider: "gogoqingxiang", account: "gogoqingxiang" })
  assert.equal(wallet.balance, "40.25 USD")
  assert.equal(wallet.windows[0].balance, 40.25)
  for (const [id, path, payload, responseId] of [
    [standard.id, "/responses", { model: standard.id, input: "hello", store: false }, "codex-response"],
    ["claude-test", "/messages", { model: "claude-test", system: "Keep the user's instructions", messages: [{ role: "user", content: "hello" }], max_tokens: 16 }, "claude-response"],
  ]) {
    const model = signedIn.models.find(model => model.id === id)
    const reply = await rpc("fetch", {
      provider: "gogoqingxiang", account: "gogoqingxiang", model: id, npm: model.npm,
      url: model.url + path, method: "POST", headers: { "content-type": "application/json" },
      body: Buffer.from(JSON.stringify(payload)).toString("base64"),
    })
    assert.equal(reply.status, 200)
    assert.equal(JSON.parse(reply.body).id, responseId)
  }
  assert.deepEqual(state.modelCalls.map(call => call.path), ["/v1/responses", "/v1/messages"])
  const [codexCall, claudeCall] = state.modelCalls
  assert.equal(codexCall.body.model, "gpt-6.3-astra")
  assert.equal(claudeCall.body.model, "claude-test")
  assert.equal(codexCall.headers.authorization, "Bearer sk-group-1-host-test")
  assert.equal(codexCall.headers.originator, "codex_cli_rs")
  assert.match(codexCall.headers["user-agent"], /^codex_cli_rs\//)
  assert.equal(claudeCall.headers.authorization, "Bearer sk-group-2-host-test")
  assert.equal(claudeCall.headers["x-api-key"], undefined)
  assert.equal(claudeCall.headers["x-app"], "cli")
  assert.match(claudeCall.headers["user-agent"], /^claude-cli\//)
  assert.match(claudeCall.headers["anthropic-beta"], /claude-code-20250219/)
  assert.equal(claudeCall.body.system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.")
  assert.equal(claudeCall.body.system[1].text, "Keep the user's instructions")
  assert.ok(JSON.parse(claudeCall.body.metadata.user_id).session_id)
  const claim = await rpc("checkin", { provider: "gogoqingxiang", account: "gogoqingxiang" })
  assert.equal(claim.outcome, "claimed")
  assert.equal(claim.credit, 5)
  await stop()

  const saved = JSON.parse(await readFile(authPath, "utf8"))
  assert.equal(saved.gogoqingxiang.type, "oauth")
  assert.equal(saved.gogoqingxiang.accountId, "account@gogoqingxiang.test")
  assert.equal(saved.gogoqingxiang.panelToken, "web-host-test")
  assert.equal(saved.gogoqingxiang.metadata.modelRoutes["claude-test"].key, "sk-group-2-host-test")
  assert.deepEqual(state.keyCreations.map(key => key.name),
    ["Magpie · OpenAI", "Magpie · Anthropic", "Magpie · 特惠", "Magpie · OpenAI 备用", "Magpie · Anthropic 备用"])
  assert.equal(state.keyCreations.length, 5)
  await start()
  const restored = (await rpc("providers")).find(provider => provider.id === "gogoqingxiang")
  assert.equal(restored.signedIn, true)
  assert.deepEqual(restored.models.map(model => model.id).sort(), ["claude-test", "gpt-6.3-astra"])
  assert.equal((await rpc("usage", { provider: "gogoqingxiang", account: "gogoqingxiang" })).balance, "40.25 USD")
  assert.equal((await rpc("checkin", { provider: "gogoqingxiang", account: "gogoqingxiang" })).outcome, "done")
  assert.equal(state.claims, 1)

  state.panelToken = "web-relogin-test"
  state.unavailable.add("sk-group-35-host-test")
  const partial = (await rpc("providers", { refresh: ["gogoqingxiang"] })).find(provider => provider.id === "gogoqingxiang")
  assert.deepEqual(partial.models.map(model => model.id).sort(), ["claude-test", "gpt-6.3-astra"], partial.listError)
  assert.equal(partial.fellBack, true)
  assert.equal((await rpc("checkin", { provider: "gogoqingxiang" })).outcome, "failed")

  state.unavailable = new Set(state.keyCreations.map(key => key.key))
  const login = await rpc("apiKey", { provider: "gogoqingxiang", method: 2, inputs: {
    accessToken: state.panelToken, refreshToken: "refresh-relogin-test",
  } })
  assert.equal(login.ok, true, login.error)
  assert.equal(login.account, "gogoqingxiang")
  await stop()
  await start()
  const offline = (await rpc("providers")).find(provider => provider.id === "gogoqingxiang")
  assert.match(offline.listError, /No available OpenAI accounts/)
  await assert.rejects(rpc("fetch", {
    provider: "gogoqingxiang", model: standard.id, npm: standard.npm, url: standard.url + "/responses",
    method: "POST", body: Buffer.from(JSON.stringify({ model: standard.id })).toString("base64"),
  }), /没有该模型的可用分组/)
  assert.equal(state.modelCalls.length, 2)
  state.claimed = false
  assert.equal((await rpc("checkin", { provider: "gogoqingxiang" })).outcome, "claimed")
  assert.equal(state.claims, 2)
  assert.equal(state.keyCreations.length, 5)
  assert.deepEqual(unexpected, [])
})
