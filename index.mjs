import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { CLIENTS, SITE, clientHeaders, createSiteClient, parseSession } from "./api.mjs"
import { openBrowserSession } from "./browser.mjs"

const PROVIDER = "gogoqingxiang"
const keyOf = auth => auth?.key ?? auth?.access
const CLAUDE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const effortOrder = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]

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
      if (error.status !== 401) throw error
      const updated = await renew({ ...auth, ...current }, signal)
      await save(updated)
      return run(updated.panelToken)
    }
  }

  async function syncRoutes(token, signal) {
    const [groups, keys] = await Promise.all([api.groups(token, signal), api.keys(token, signal)])
    const supported = groups.filter(group => group.platform === "openai" || group.platform === "anthropic")
    const missing = supported.filter(group => !keys.some(key => key.groupId === group.id && key.active))
    for (const group of missing) {
      await api.createKey(token, `Magpie · ${group.name}`, group.id, signal).catch(error => {
        throw new Error(`轻享AI 无法为分组「${group.name}」创建 Key：${error.message}。请检查该分组的 Key 数量或每小时创建限制`)
      })
    }
    const latest = missing.length ? await api.keys(token, signal) : keys
    return supported.flatMap(group => {
      const selected = latest.find(key => key.groupId === group.id && key.active)
      if (!selected) return []
      return [{
        key: selected.key, client: group.platform === "openai" ? "codex" : "claude-code",
        group: group.name, groupId: group.id, rate: group.rate, maxEffort: group.maxEffort,
      }]
    })
  }

  async function routes(token, signal) {
    const pending = routeSyncs.get(token) ?? syncRoutes(token, signal)
    routeSyncs.set(token, pending)
    try {
      return await pending
    } finally {
      if (routeSyncs.get(token) === pending) routeSyncs.delete(token)
    }
  }

  async function catalog(available, signal) {
    const models = {}
    const modelRoutes = {}
    for (const route of available) {
      for (const model of await api.models(route.key, route.client, signal)) {
        const id = route.groupId ? `${model.id}--g${route.groupId}` : model.id
        const group = route.group ?? (route.client === "codex" ? "Codex" : "Claude Code")
        const levels = reasoningLevels(model, route)
        models[id] = {
          id, name: `${model.name} · ${group}`,
          api: { id, url: baseUrl, npm: CLIENTS[route.client].npm },
          rate: route.rate,
          ...(id !== model.id && !modelRoutes[model.id] ? { former: [model.id] } : {}),
          limit: { context: 128000, output: 32768 },
          ...(levels.length ? {
            reasoning: true,
            variants: Object.fromEntries(levels.map(effort => [effort, { reasoningEffort: effort }])),
          } : {}),
        }
        modelRoutes[id] = { ...route, model: model.id }
        modelRoutes[model.id] ??= modelRoutes[id]
      }
    }
    return { models, modelRoutes }
  }

  async function signIn(session, signal) {
    const profile = await api.profile(session.accessToken, signal)
    const available = await routes(session.accessToken, signal)
    if (!available.length) throw new Error("轻享AI未返回可接入的 OpenAI 或 Anthropic 分组")
    const listed = await catalog(available, signal)
    if (!Object.keys(listed.models).length) throw new Error("轻享AI未返回可用模型，请检查密钥分组")
    return {
      type: "success", access: available[0].key, panelToken: session.accessToken,
      refresh: session.refreshToken, expires: session.expiresAt, accountId: profile.email,
      metadata: {
        userId: profile.id, email: profile.email,
        routes: available, modelRoutes: listed.modelRoutes,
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
        if (!route && /--g\d+$/.test(body?.model)) throw new Error("当前账号没有此分组模型，请刷新轻享AI模型列表")
        const grouped = route?.model && route.model !== body.model
        if (grouped) body.model = route.model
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
        if (grouped) {
          identityHeaders.delete("content-length")
          return fetch(request, { headers: identityHeaders, body: JSON.stringify(body), redirect: "manual" })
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
        const available = refresh && auth.panelToken
          ? await withSession(auth, token => routes(token, signal), signal) : auth.metadata.routes
        const listed = await catalog(available, signal)
        const updated = { ...auth, ...sessions.get(auth.refresh), metadata: { ...auth.metadata, routes: available, modelRoutes: listed.modelRoutes } }
        await save(updated)
        return listed.models
      },
    },
  }
}
