import { randomUUID } from "node:crypto"

export const SITE = "https://gogo.aiqingxiang.xyz"
export const CODEX_CLIENT_VERSION = "0.158.0"
export const CLIENTS = {
  codex: { npm: "@ai-sdk/openai", userAgent: `codex_cli_rs/${CODEX_CLIENT_VERSION} (${process.platform}; ${process.arch})` },
  "claude-code": { npm: "@ai-sdk/anthropic", userAgent: "claude-cli/2.1.327 (external, cli)" },
}

export function clientHeaders(client, source, options = {}) {
  const headers = new Headers(source)
  headers.set("user-agent", options[client === "codex" ? "codexUserAgent" : "claudeUserAgent"] ?? CLIENTS[client].userAgent)
  if (client === "codex") {
    headers.set("originator", "codex_cli_rs")
    if (!headers.has("x-codex-window-id")) headers.set("x-codex-window-id", randomUUID())
    headers.delete("x-app")
  }
  if (client === "claude-code") {
    headers.delete("originator")
    headers.set("x-app", "cli")
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
    const beta = headers.get("anthropic-beta")?.split(",").map(value => value.trim()) ?? []
    if (!beta.includes("claude-code-20250219")) beta.push("claude-code-20250219")
    headers.set("anthropic-beta", beta.join(","))
  }
  return headers
}

export class SiteError extends Error {
  constructor(message, status, code, retryAfter) {
    super(message)
    this.name = "SiteError"
    this.status = status
    this.code = code
    this.reason = typeof code === "string" ? code : undefined
    this.retryAfter = Number(retryAfter) > 0 ? Number(retryAfter) : undefined
  }
}

export function parseSession(raw, refresh = "") {
  const text = String(raw ?? "").trim()
  const session = text.startsWith("{") ? JSON.parse(text) : { access_token: text }
  if (typeof session.access_token !== "string" || !session.access_token.trim()) {
    throw new Error("请填写轻享AI网页 access_token，或包含 access_token 的 JSON")
  }
  const accessToken = session.access_token.trim()
  let expiresAt = Number(session.expires_at) || 0
  if (!expiresAt) {
    try {
      const jwt = JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString())
      expiresAt = Number(jwt.exp) * 1000 || 0
    } catch {}
  }
  return { accessToken, refreshToken: String(session.refresh_token ?? refresh).trim(), expiresAt }
}

export function createSiteClient(panelBase, baseUrl, options = {}) {
  async function request(url, { token, apiKey, method = "GET", body, signal, headers: extras } = {}) {
    const headers = new Headers(extras)
    headers.set("accept", "application/json")
    if (token) headers.set("authorization", `Bearer ${token}`)
    if (apiKey) headers.set("authorization", `Bearer ${apiKey}`)
    if (body !== undefined) headers.set("content-type", "application/json")

    const response = await fetch(url, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
      redirect: "error",
    })
    const payload = await response.json().catch(() => {
      throw new SiteError(`轻享AI 返回了非 JSON 响应（HTTP ${response.status}）`, response.status)
    })
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new SiteError("轻享AI 返回的数据格式异常", response.status)
    }
    if (!response.ok || typeof payload.code === "number" && payload.code !== 0) {
      throw new SiteError(payload.message ?? payload.error?.message ?? `轻享AI HTTP ${response.status}`,
        response.status, payload.reason ?? payload.error?.code ?? payload.code, response.headers.get("retry-after"))
    }
    return payload.code === 0 ? payload.data : payload
  }

  const panel = (path, token, signal) => request(`${panelBase}/api/v1${path}`, {
    token, signal, headers: { "X-User-UI-Request": "1" },
  })

  return {
    async profile(token, signal) {
      const data = await panel("/auth/me", token, signal)
      const id = Number(data.id)
      if (!Number.isSafeInteger(id) || id < 1 || typeof data.email !== "string" || !data.email) {
        throw new Error("轻享AI 未返回有效的账号标识")
      }
      return { id, email: data.email }
    },

    async groups(token, signal) {
      const data = await panel("/groups/available", token, signal)
      if (!Array.isArray(data)) throw new Error("轻享AI 分组目录格式异常")
      return data.filter(group => group.status === undefined || group.status === "active")
        .map(group => ({
          id: Number(group.id), name: String(group.name ?? group.id), platform: String(group.platform ?? ""),
          rate: group.rate_multiplier != null && Number.isFinite(Number(group.rate_multiplier))
            ? Number(group.rate_multiplier) : undefined,
          maxEffort: group.max_reasoning_effort,
        })).filter(group => Number.isSafeInteger(group.id) && group.id > 0)
    },

    async keys(token, signal) {
      const keys = []
      const seen = new Set()
      let snapshot
      for (let page = 1; ; page++) {
        const data = await panel(`/keys?page=${page}&page_size=${snapshot?.size ?? 100}`, token, signal)
        if (!Array.isArray(data.items)) throw new Error("轻享AI API Key 列表格式异常")
        const total = Number(data.total)
        const size = Number(data.page_size)
        if (!Number.isSafeInteger(total) || total < 0 || !Number.isSafeInteger(size) || size < 1 ||
            Number(data.page) !== page || Number(data.pages) !== Math.max(1, Math.ceil(total / size)) ||
            data.items.length !== Math.min(size, total - keys.length) ||
            snapshot && (snapshot.total !== total || snapshot.size !== size)) {
          throw new Error("轻享AI API Key 未完整读取，请稍后重试")
        }
        snapshot ??= { total, size }
        for (const item of data.items) {
          const id = Number(item.id)
          const groupId = item.group_id === null ? null : Number(item.group_id ?? item.group?.id)
          if (!Number.isSafeInteger(id) || id < 1 || seen.has(id) || typeof item.key !== "string" ||
              groupId !== null && (!Number.isSafeInteger(groupId) || groupId < 1)) {
            throw new Error("轻享AI API Key 列表格式异常")
          }
          seen.add(id)
          keys.push({ id, key: item.key, groupId, active: item.status === "active" })
        }
        if (keys.length === total) return keys
      }
    },

    async createKey(token, name, groupId, idempotencyKey, signal) {
      const data = await request(`${panelBase}/api/v1/keys`, {
        token, method: "POST", body: { name, group_id: groupId }, signal,
        headers: { "X-User-UI-Request": "1", "Idempotency-Key": idempotencyKey },
      })
      const id = Number(data.id)
      if (!Number.isSafeInteger(id) || id < 1 || typeof data.key !== "string" || !data.key ||
          typeof data.status !== "string") {
        throw new Error("轻享AI 创建 Key 后未返回有效结果")
      }
      return { id, key: data.key, status: data.status }
    },

    async models(key, client, signal) {
      const url = client === "codex"
        ? `${baseUrl}/models?client_version=${CODEX_CLIENT_VERSION}` : `${baseUrl}/models`
      const data = await request(url, { apiKey: key, signal, headers: clientHeaders(client, undefined, options) })
      const values = client === "codex" ? data.models : data.data ?? data.models
      if (!Array.isArray(values)) throw new Error(`轻享AI ${client} 模型目录格式异常`)
      return values.map(value => ({
        id: String(client === "codex" ? value.slug ?? "" : value.id ?? value.slug ?? ""),
        name: String(client === "codex" ? value.display_name ?? value.slug ?? "" : value.display_name ?? value.name ?? value.id ?? ""),
        reasoningLevels: Array.isArray(value.supported_reasoning_levels)
          ? value.supported_reasoning_levels.map(level => String(level.effort ?? level)).filter(Boolean)
          : [],
      })).filter(value => value.id)
    },

    async usage(key, signal) {
      const data = await request(`${baseUrl}/usage?timezone=Asia%2FShanghai`, { apiKey: key, signal })
      const balance = Number(data.balance)
      const todayCost = Number(data.usage?.today?.actual_cost)
      const todayRequests = Number(data.usage?.today?.requests)
      const todayTokens = Number(data.usage?.today?.total_tokens)
      if (!Number.isFinite(balance) || !Number.isFinite(todayCost) || todayCost < 0 ||
          !Number.isSafeInteger(todayRequests) || todayRequests < 0 ||
          !Number.isSafeInteger(todayTokens) || todayTokens < 0) {
        throw new Error("轻享AI 额度或用量格式异常")
      }
      return { balance, todayCost, todayRequests, todayTokens, unit: data.unit ?? "USD", plan: data.planName ?? "钱包余额" }
    },

    async refresh(refreshToken, signal) {
      const data = await request(`${panelBase}/api/v1/auth/refresh`, {
        method: "POST", body: { refresh_token: refreshToken }, signal,
      })
      if (typeof data.access_token !== "string" || !data.access_token ||
          typeof data.refresh_token !== "string" || !data.refresh_token) {
        throw new Error("轻享AI 未返回有效的续期令牌")
      }
      const seconds = Number(data.expires_in)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("轻享AI 续期有效期无效")
      return { panelToken: data.access_token, refresh: data.refresh_token, expires: Date.now() + seconds * 1000 }
    },

    async checkInStatus(token, signal) {
      const data = await panel("/check-in/status", token, signal)
      if (typeof data.enabled !== "boolean" || typeof data.checked_in_today !== "boolean") {
        throw new Error("轻享AI 签到状态格式异常")
      }
      const streak = Number(data.current_streak)
      if (!Number.isSafeInteger(streak) || streak < 0) throw new Error("轻享AI 连续签到天数无效")
      return { enabled: data.enabled, claimed: data.checked_in_today, streak }
    },

    async checkIn(token, signal) {
      const data = await request(`${panelBase}/api/v1/check-in`, {
        token, method: "POST", signal, headers: { "X-User-UI-Request": "1" },
      })
      if (typeof data.already_checked_in !== "boolean") throw new Error("轻享AI 签到结果格式异常，请刷新签到状态")
      const credit = Number(data.reward_amount)
      if (!Number.isFinite(credit) || credit < 0) throw new Error("轻享AI 签到奖励无效，请刷新签到状态")
      return { claimed: !data.already_checked_in, credit }
    },
  }
}
