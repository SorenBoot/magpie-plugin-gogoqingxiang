import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { CLIENTS, SITE, clientHeaders, createSiteClient, parseSession } from "./api.mjs"
import { openBrowserSession } from "./browser.mjs"

const PROVIDER = "gogoqingxiang"
const keyOf = auth => auth?.key ?? auth?.access
const CLAUDE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const effortOrder = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
const idempotencyKey = (accountKey, groupId, state) => createHash("sha256")
  .update(`gogoqingxiang:${accountKey}:${groupId}:${state}`).digest("hex")
const keyState = (keys, groupId) => keys.filter(key => key.groupId === groupId)
  .sort((left, right) => left.id - right.id)
  .map(key => `${key.id}:${key.active ? "active" : "inactive"}`)
  .join(",") || "none"
const creationError = (group, error) => {
  const detail = error.reason ?? error.code
  if (error.status === 401) return new Error(`轻享AI 网页会话已过期，无法为分组「${group.name}」创建 Key，请重新登录`)
  if (detail === "API_KEY_COUNT_EXCEEDED") {
    return new Error(`轻享AI 分组「${group.name}」的 Key 数量已达上限，请删除不用的 Key 后刷新模型`)
  }
  if (detail === "API_KEY_CREATE_RATE_LIMITED") {
    return new Error(`轻享AI 分组「${group.name}」的 Key 每小时创建次数已达上限，请稍后刷新模型`)
  }
  if (detail === "IDEMPOTENCY_STORE_UNAVAILABLE") {
    return new Error(`轻享AI 暂时无法安全创建分组「${group.name}」的 Key，请稍后刷新模型`)
  }
  return new Error(`轻享AI 无法为分组「${group.name}」创建 Key：${error.message}`)
}
const delay = milliseconds => new Promise(done => setTimeout(done, milliseconds))

function reasoningLevels(model, route) {
  const verified = route.client === "codex" && route.groupId === 34 && model.id === "gpt-6.3-astra"
    && model.reasoningLevels.every(level => level === "none")
  const levels = verified ? ["none", "low", "medium", "high", "xhigh", "max"] : model.reasoningLevels
  const maximum = effortOrder.indexOf(route.maxEffort)
  if (maximum < 0) return levels
  const allowed = effortOrder.slice(0, maximum + 1)
  return levels.filter(level => allowed.includes(level))
}

export const GogoQingxiangPlugin = async (input = {}, options = {}) => {
  const baseUrl = new URL(options.baseUrl ?? `${SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? new URL(baseUrl).origin).href.replace(/\/+$/, "")
  const api = createSiteClient(panelBase, baseUrl, options)
  const renewals = new Map()
  const sessions = new Map()
  const claims = new Map()
  const routeSyncs = new Map()
  const save = body => input.client?.auth?.set({ path: { id: PROVIDER }, body })

  async function renew(auth, signal) {
    if (!auth.refresh) throw new Error("网页会话已过期，请重新登录轻享AI")
    const known = sessions.get(auth.refresh)
    if (known?.expires > Date.now()) return { ...auth, ...known }
    const pending = renewals.get(auth.refresh) ?? api.refresh(auth.refresh, signal)
    renewals.set(auth.refresh, pending)
    try {
      const session = await pending
      sessions.set(auth.refresh, session)
      return { ...auth, ...session }
    } finally {
      renewals.delete(auth.refresh)
    }
  }

  async function withSession(auth, run, signal) {
    const current = sessions.get(auth.refresh) ?? auth
    try {
      return await run(current.panelToken)
    } catch (error) {
      if (error.status !== 401 || !auth.refresh) throw error
      const updated = await renew({ ...auth, ...current }, signal)
      await save(updated)
      return run(updated.panelToken)
    }
  }

  async function syncRoutes(token, accountKey, fallbackKey, signal) {
    const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
    const supported = groups.filter(group => group.platform === "openai" || group.platform === "anthropic")
    const active = keys.filter(key => key.active)
    const fallback = active.find(key => key.key === fallbackKey)
    const withKeys = new Set(active.map(key => key.groupId))
    if (fallback) withKeys.add(fallback.groupId)
    const missing = supported.filter(group => !withKeys.has(group.id)).map(group => ({
      group, state: keyState(keys, group.id), createdKey: String(keys.filter(key => key.groupId === group.id)
        .map(key => key.key).sort().join(",") || "missing"),
    }))

    const create = async item => {
      const { group, state, createdKey } = item
      const requestKey = idempotencyKey(accountKey, group.id, `${state}:${createdKey}`)
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await api.createKey(token, `Magpie · ${group.name}`, group.id, requestKey, signal)
          item.createdKey = result.key
          return
        } catch (error) {
          if (!["IDEMPOTENCY_IN_PROGRESS", "IDEMPOTENCY_RETRY_BACKOFF"].includes(error.reason) || attempt >= 5) {
            throw creationError(group, error)
          }
          const seconds = error.retryAfter ?? Math.min(1, (attempt + 1) / 10)
          await delay(Math.min(5000, Math.max(100, seconds * 1000)))
        }
      }
    }

    let latest = keys
    for (const item of missing) await create(item)
    if (missing.length) latest = await api.keys(token, signal)

    for (let recovery = 0; recovery < 3; recovery++) {
      const unresolved = missing.filter(item =>
        !latest.some(key => key.groupId === item.group.id && key.active) || !item.createdKey)
      if (!unresolved.length) break
      for (const item of unresolved) await create(item)
      latest = await api.keys(token, signal)
    }

    const routes = supported.map(group => {
      const selected = latest.find(key => key.groupId === group.id && key.active)
      if (!selected) throw new Error(`轻享AI 分组「${group.name}」的 Key 仍未恢复，请稍后刷新模型`)
      return {
        key: selected.key, client: group.platform === "openai" ? "codex" : "claude-code",
        group: group.name, groupId: group.id, rate: group.rate, maxEffort: group.maxEffort,
      }
    })
    if (!routes.length) throw new Error("轻享AI 当前没有可用的 OpenAI 或 Anthropic 分组 Key")
    return { routes }
  }

  async function routes(token, accountKey, fallbackKey, signal) {
    const scope = String(accountKey)
    const pending = routeSyncs.get(scope) ?? syncRoutes(
      token, accountKey, fallbackKey, signal)
    routeSyncs.set(scope, pending)
    try {
      return await pending
    } finally {
      if (routeSyncs.get(scope) === pending) routeSyncs.delete(scope)
    }
  }

  async function catalog(available, signal) {
    const models = {}
    const modelRoutes = {}
    const failures = []
    const results = await Promise.allSettled(available.map(route => api.models(route.key, route.client, signal)))
    signal?.throwIfAborted()
    for (const [index, result] of results.entries()) {
      const route = available[index]
      if (result.status === "rejected") {
        if (!route.groupId) throw result.reason
        failures.push(`「${route.group}」${result.reason.message}`)
        continue
      }
      for (const model of result.value) {
        if (models[model.id]) continue
        const group = route.group ?? (route.client === "codex" ? "Codex" : "Claude Code")
        const levels = reasoningLevels(model, route)
        models[model.id] = {
          id: model.id, name: `${model.name} · ${group}${route.rate == null ? "" : ` · ${route.rate}×`}`,
          api: { id: model.id, url: baseUrl, npm: CLIENTS[route.client].npm },
          rate: route.rate,
          limit: { context: 128000, output: 32768 },
          ...(levels.length ? {
            reasoning: true,
            variants: Object.fromEntries(levels.map(effort => [effort, { reasoningEffort: effort }])),
          } : {}),
        }
        modelRoutes[model.id] = route
      }
    }
    return { models, modelRoutes, failures }
  }

  async function signIn(session, signal) {
    const profile = await api.profile(session.accessToken, signal)
    const synced = await routes(session.accessToken, profile.id, "", signal)
    const { modelRoutes } = await catalog(synced.routes, signal)
    return {
      type: "success", access: synced.routes[0].key, panelToken: session.accessToken,
      refresh: session.refreshToken, expires: session.expiresAt, accountId: profile.email,
      metadata: {
        userId: profile.id, email: profile.email, routes: synced.routes, modelRoutes,
      },
    }
  }

  async function loader(getAuth) {
    const initial = await getAuth()
    if (!keyOf(initial)) return {}
    const sessionId = randomUUID()
    return {
      baseURL: baseUrl, apiKey: keyOf(initial),
      async fetch(target, init = {}) {
        const url = new URL(target instanceof Request ? target.url : target, baseUrl + "/")
        const request = target instanceof Request ? new Request(target, init) : new Request(url, init)
        const headers = new Headers(request.headers)
        headers.delete("authorization")
        headers.delete("x-api-key")
        headers.delete("x-goog-api-key")
        headers.delete("x-openai-actor-authorization")
        if (url.origin !== new URL(baseUrl).origin) return fetch(request, { headers, redirect: "manual" })

        const auth = await getAuth()
        const isModelRequest = request.method === "POST" && /\/(?:responses|messages|messages\/count_tokens)\/?$/.test(url.pathname)
        const body = isModelRequest ? await request.clone().json() : undefined
        const route = auth.metadata?.modelRoutes?.[body?.model]
        if (isModelRequest && auth.panelToken && !route) throw new Error("轻享AI 当前没有该模型的可用分组，请刷新模型列表")
        const client = /\/messages(?:\/count_tokens)?\/?$/.test(url.pathname) ? "claude-code" : "codex"
        if (route && route.client !== client) throw new Error("此模型的轻享AI分组不支持当前请求协议，请选择对应客户端的模型")
        const key = route?.key ?? keyOf(auth)
        if (client === "codex" && !headers.has("x-codex-window-id")) headers.set("x-codex-window-id", sessionId)
        const identityHeaders = clientHeaders(client, headers, options)
        identityHeaders.set("authorization", `Bearer ${key}`)
        if (client === "claude-code" && /\/messages\/?$/.test(url.pathname) && body) {
          const system = typeof body.system === "string" ? [{ type: "text", text: body.system }] : body.system ?? []
          const payload = {
            ...body,
            system: system.some(block => block.type === "text" && block.text.includes(CLAUDE_IDENTITY))
              ? system : [{ type: "text", text: CLAUDE_IDENTITY }, ...system],
            metadata: { ...body.metadata, user_id: body.metadata?.user_id ?? JSON.stringify({
              device_id: createHash("sha256").update(key).digest("hex"), account_uuid: "", session_id: sessionId,
            }) },
          }
          identityHeaders.delete("content-length")
          return fetch(request, { headers: identityHeaders, body: JSON.stringify(payload), redirect: "manual" })
        }
        return fetch(request, { headers: identityHeaders, redirect: "manual" })
      },
    }
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth()
    if (!keyOf(auth)) return { error: "账号未登录", windows: [] }
    try {
      const data = await api.usage(keyOf(auth), signal)
      return {
        user: auth.accountId, plan: data.plan, balance: `${data.balance.toFixed(2)} ${data.unit}`,
        windows: [
          { name: "账户余额", balance: data.balance, unit: data.unit },
          { name: "今日消费", aside: true,
            display: `${data.todayCost.toFixed(4)} ${data.unit} · ${data.todayRequests} 次请求 · ${data.todayTokens} tokens` },
        ],
      }
    } catch (error) { return { error: error.message, windows: [] } }
  }

  async function checkin(getAuth) {
    const auth = await getAuth()
    if (!auth.panelToken) return { outcome: "ineligible", message: "请使用浏览器或网页令牌登录后签到" }
    const scope = `${panelBase}:${auth.metadata.userId}`
    if (claims.has(scope)) return claims.get(scope)
    const pending = (async () => {
      try {
        const status = await withSession(auth, token => api.checkInStatus(token))
        if (!status.enabled) return { outcome: "inactive", message: "轻享AI签到已暂停" }
        if (status.claimed) return { outcome: "done", streak: status.streak, message: "今日已签到" }
        const result = await withSession(await getAuth(), token => api.checkIn(token))
        if (!result.claimed) return { outcome: "done", message: "今日已签到" }
        const confirmed = await withSession(await getAuth(), token => api.checkInStatus(token)).catch(() => undefined)
        return {
          outcome: "claimed", credit: result.credit,
          ...(confirmed ? { streak: confirmed.streak } : {}),
          message: `签到成功，获得 ${result.credit} 额度${confirmed?.claimed ? "" : "，签到状态待刷新"}`,
        }
      } catch (error) {
        if (/captcha|turnstile/i.test(String(error.code))) return { outcome: "captcha", message: "请在轻享AI网页完成验证后签到" }
        return { outcome: "failed", message: error.status === 401 ? "网页会话已过期，请重新登录轻享AI" : error.message }
      }
    })()
    claims.set(scope, pending)
    try { return await pending } finally { claims.delete(scope) }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = { ...config.provider[PROVIDER], name: "轻享AI", npm: "@ai-sdk/openai", api: baseUrl, models: {} }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/svg+xml;base64,${readFileSync(new URL("./icon.svg", import.meta.url)).toString("base64")}`,
      refreshLead: 300000,
      async refresh(auth) { return auth.refresh ? renew(auth) : {} },
      loader, usage, checkin,
      methods: [
        {
          type: "oauth", label: "轻享AI浏览器登录（支持签到）",
          async authorize(_values, { signal } = {}) {
            const browser = await openBrowserSession(`${panelBase}/login`, { signal })
            return {
              url: "", method: "auto", opened: true, instructions: "请在独立 Chrome / Edge 窗口登录轻享AI，完成后会自动保存账号。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const session = await browser.session(300000, callbackSignal ?? signal)
                  return await signIn(parseSession(JSON.stringify(session)), callbackSignal ?? signal)
                } catch (error) { return { type: "failed", error: error.message } }
                finally { await browser.close() }
              },
            }
          },
        },
        {
          type: "api", label: "轻享AI API Key",
          prompts: [
            { type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" },
            { type: "select", key: "client", message: "Key 所属分组", options: [
              { value: "codex", label: "OpenAI / Codex" }, { value: "claude-code", label: "Anthropic / Claude Code" },
            ] },
          ],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              if (!Object.hasOwn(CLIENTS, values.client)) throw new Error("请选择 Key 所属分组")
              const available = [{ key, client: values.client }]
              const listed = await catalog(available, signal)
              if (!Object.keys(listed.models).length) throw new Error("轻享AI未返回可用模型，请检查密钥分组")
              return { type: "success", key, metadata: { routes: available, modelRoutes: listed.modelRoutes } }
            } catch (error) { return { type: "failed", error: error.message } }
          },
        },
        {
          type: "api", label: "轻享AI网页令牌（支持签到）",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token 或 JSON", placeholder: "localStorage.auth_token" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选）" },
          ],
          async authorize(values, { signal } = {}) {
            try { return await signIn(parseSession(values.accessToken, values.refreshToken), signal) }
            catch (error) { return { type: "failed", error: error.message } }
          },
        },
      ],
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal, refresh } = {}) {
        if (!keyOf(auth)) return provider.models
        const { routes: available } = refresh && auth.panelToken
          ? await withSession(auth, token => routes(token, auth.metadata.userId, keyOf(auth), signal), signal)
            .catch(error => {
              if (error.status !== 401) throw error
              return auth.metadata
            })
          : auth.metadata
        if (!available.length) throw new Error("轻享AI 当前没有可用的 OpenAI 或 Anthropic 分组 Key")
        const listed = await catalog(available, signal)
        if (listed.failures.length) {
          if (!Object.keys(listed.models).length) throw new Error(`轻享AI 暂时无法获取模型：${listed.failures.join("；")}`)
          listed.models[Symbol.for("magpie.fellBack")] = true
        }
        const current = { ...auth, ...sessions.get(auth.refresh) }
        const master = keyOf(auth)
        const access = available.some(route => route.key === master) ? master : available[0].key
        const canRefreshKeys = auth.panelToken && (!auth.metadata.routes.some(route => route.key === master) ||
          !available.some(route => route.key === master))
        const next = canRefreshKeys ? { ...current, access } : current
        const updated = { ...next, metadata: {
          ...next.metadata, routes: available, modelRoutes: listed.modelRoutes,
        } }
        await save(updated)
        return listed.models
      },
    },
  }
}
