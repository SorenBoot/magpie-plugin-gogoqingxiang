import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { openBrowserSession } from "../browser.mjs"

test("真实浏览器登录隔离、令牌读取、关闭与取消清理", { skip: process.env.GOGOQINGXIANG_BROWSER_TEST !== "1", timeout: 120000 }, async context => {
  const root = fileURLToPath(new URL("../.local/", import.meta.url))
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, "browser-test-"))
  const previous = process.env.GOGOQINGXIANG_PROFILE
  process.env.GOGOQINGXIANG_PROFILE = directory
  const seen = []
  const cancelledPage = Promise.withResolvers()
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost")
    if (url.pathname === "/capture") {
      seen.push(url.searchParams.get("previous"))
      response.end("OK")
      if (url.searchParams.get("mode") === "cancel") cancelledPage.resolve()
      return
    }
    if (url.pathname === "/favicon.ico") { response.end(); return }
    const cancel = url.pathname === "/cancel"
    response.setHeader("content-type", "text/html")
    response.end(`<!doctype html><title>轻享AI本地浏览器验证</title><p>仅验证本地登录会话</p><script>fetch("/capture?previous="+Boolean(localStorage.getItem("auth_token"))+"&mode=${cancel ? "cancel" : "login"}").then(()=>{${cancel ? "" : 'localStorage.setItem("auth_token","local-test-token");localStorage.setItem("refresh_token","local-test-refresh");localStorage.setItem("token_expires_at","4102444800000")'}})</script>`)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const baseURL = `http://127.0.0.1:${server.address().port}`

  try {
    for (const attempt of [1, 2]) {
      const browser = await openBrowserSession(`${baseURL}/login?attempt=${attempt}`)
      try {
        assert.deepEqual(await browser.session(20000), {
          access_token: "local-test-token",
          refresh_token: "local-test-refresh",
          expires_at: 4102444800000,
        })
      } finally { await browser.close() }
      assert.deepEqual(await readdir(directory), [])
      context.diagnostic(`第 ${attempt} 次登录与目录清理完成`)
    }

    const controller = new AbortController()
    const browser = await openBrowserSession(`${baseURL}/cancel`, { signal: controller.signal })
    try {
      const session = browser.session(20000)
      const rejection = assert.rejects(session)
      await cancelledPage.promise
      context.diagnostic("取消验证页面已打开")
      controller.abort()
      await rejection
      await browser.close()
      assert.deepEqual(await readdir(directory), [])
      context.diagnostic("取消后的目录清理完成")
    } finally { await browser.close() }
    assert.deepEqual(seen, ["false", "false", "false"])
  } finally {
    if (previous === undefined) delete process.env.GOGOQINGXIANG_PROFILE
    if (previous !== undefined) process.env.GOGOQINGXIANG_PROFILE = previous
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    const target = await realpath(directory)
    assert.equal(dirname(target), await realpath(root))
    assert.ok(basename(target).startsWith("browser-test-"))
    await rm(target, { recursive: true, force: true })
  }
})
