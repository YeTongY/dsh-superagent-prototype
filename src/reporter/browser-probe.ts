/** 受限的 Playwright 探测执行器：在无宿主机能力的安全沙盒中运行前端探索与故障注入脚本。 */
import type { Locator, Page, Route } from 'playwright'
import { types } from 'node:util'
import { createContext, Script } from 'node:vm'
import { z } from 'zod'

export const ReporterBrowserProbeSchema = z.object({
  script: z.string().trim().min(1).max(30_000),
  timeout_ms: z.number().int().min(1_000).max(45_000).default(25_000),
  capture_screenshot: z.boolean().default(true),
  fresh_page: z.boolean().default(false),
}).strict()

export type ReporterBrowserProbeInput = z.input<typeof ReporterBrowserProbeSchema>
export type ReporterBrowserProbeParsed = z.infer<typeof ReporterBrowserProbeSchema>

export interface ReporterProbeNetworkEntry {
  method: string
  path: string
  status: number
  duration_ms: number
  error_body?: string
}

export interface ReporterProbePageError {
  message: string
  stack_head?: string
}

export interface ReporterBrowserProbeResult {
  ok: boolean
  error?: string
  result: unknown
  logs: string[]
  page_errors: ReporterProbePageError[]
  console_errors: string[]
  network: ReporterProbeNetworkEntry[]
}

export type ReporterProbeErrorCode = 'browser_probe_rejected' | 'browser_probe_failed' | 'browser_probe_timeout'

const FORBIDDEN_PROBE_PATTERNS: readonly { pattern: RegExp; reason: string }[] = [
  { pattern: /\b(process|require|module|exports|globalThis|__dirname|__filename|Buffer)\b/, reason: '禁止访问宿主机运行环境对象' },
  { pattern: /\b(child_process|node:fs|node:vm|node:http|node:net|node:child_process)\b/, reason: '禁止访问宿主机内置模块' },
  { pattern: /\b(__proto__|constructor|prototype)\b/, reason: '禁止访问原型链反射属性' },
  { pattern: /\bFunction\b|\beval\s*\(|\bimport\s*\(/, reason: '禁止动态代码生成或模块导入' },
]

const MAX_LOGS = 100
const MAX_LOG_CHARS = 16_000
const MAX_RESULT_CHARS = 24_000
const MAX_ERRORS = 40
const MAX_NETWORK = 80
const LOCATOR_TIMEOUT_MS = 3_000

const isBenignRouteLifecycleError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error)
  return /Route is already handled|Target page, context or browser has been closed|Target closed|has been closed|Invalid InterceptionId/i.test(message)
}

const safeRouteAction = async (action: () => Promise<void>): Promise<void> => {
  try {
    await action()
  } catch (error) {
    if (!isBenignRouteLifecycleError(error)) throw error
  }
}

const sanitizePath = (rawUrl: string, expectedOrigin: string): string => {
  try {
    const parsed = new URL(rawUrl)
    return parsed.origin === expectedOrigin ? parsed.pathname + parsed.search : '/[external-origin]'
  } catch {
    return '/[invalid-url]'
  }
}

const clonePlain = (value: unknown, limit = MAX_RESULT_CHARS): unknown => {
  if (value === undefined) return null
  let encoded: string
  try {
    encoded = JSON.stringify(value) ?? 'null'
  } catch {
    return String(value).slice(0, limit)
  }
  if (encoded.length <= limit) return JSON.parse(encoded) as unknown
  return { truncated: true, preview: encoded.slice(0, limit) }
}

const formatLogArgs = (args: unknown[]): string => args.map(arg => {
  if (typeof arg === 'string') return arg
  try { return JSON.stringify(arg) } catch { return String(arg) }
}).join(' ').slice(0, 1_000)

function toGlobRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

function compilePathMatcher(pattern: unknown): { key: string; test: (pathname: string, fullPath: string) => boolean } {
  if (types.isRegExp(pattern)) {
    const safeFlags = pattern.flags.replace(/[gy]/g, '')
    const re = new RegExp(pattern.source, safeFlags)
    return {
      key: `re:/${pattern.source}/${safeFlags}`,
      test: (pathname, fullPath) => re.test(pathname) || re.test(fullPath),
    }
  }
  if (typeof pattern === 'function') {
    const fn = pattern as (url: string) => unknown
    return {
      key: `fn:${fn.toString().slice(0, 120)}`,
      test: (pathname, fullPath) => {
        try { return Boolean(fn(fullPath) || fn(pathname)) } catch { return false }
      },
    }
  }
  const raw = String(pattern || '/orchestrator/api/**')
  const re = toGlobRegex(raw)
  return {
    key: `glob:${raw}`,
    test: (pathname, fullPath) => re.test(pathname) || re.test(fullPath),
  }
}

const cloneTextMatcher = (value: unknown): string | RegExp =>
  types.isRegExp(value) ? new RegExp(value.source, value.flags) : String(value)

const cloneExactOption = (options?: { exact?: boolean }): { exact?: boolean } | undefined =>
  options && typeof options === 'object' ? { ...(options.exact !== undefined ? { exact: Boolean(options.exact) } : {}) } : undefined

const cloneRoleOptions = (options?: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (!options || typeof options !== 'object') return undefined
  const out: Record<string, unknown> = {}
  if (options.name !== undefined) out.name = cloneTextMatcher(options.name)
  for (const key of ['checked', 'disabled', 'exact', 'expanded', 'includeHidden', 'pressed', 'selected'] as const) {
    if (options[key] !== undefined) out[key] = Boolean(options[key])
  }
  if (options.level !== undefined) out.level = Number(options.level)
  return out
}

function createLocatorQueries(root: Page | Locator, remainingMs: () => number, signal: AbortSignal) {
  return {
    locator: (selector: string) => wrapLocator(root.locator(String(selector)), remainingMs, signal),
    getByRole: (role: string, options?: Record<string, unknown>) =>
      wrapLocator(root.getByRole(role as never, cloneRoleOptions(options) as never), remainingMs, signal),
    getByLabel: (text: unknown, options?: { exact?: boolean }) =>
      wrapLocator(root.getByLabel(cloneTextMatcher(text), cloneExactOption(options)), remainingMs, signal),
    getByText: (text: unknown, options?: { exact?: boolean }) =>
      wrapLocator(root.getByText(cloneTextMatcher(text), cloneExactOption(options)), remainingMs, signal),
    getByPlaceholder: (text: unknown, options?: { exact?: boolean }) =>
      wrapLocator(root.getByPlaceholder(cloneTextMatcher(text), cloneExactOption(options)), remainingMs, signal),
    getByTitle: (text: unknown, options?: { exact?: boolean }) =>
      wrapLocator(root.getByTitle(cloneTextMatcher(text), cloneExactOption(options)), remainingMs, signal),
    getByTestId: (id: string) => wrapLocator(root.getByTestId(String(id)), remainingMs, signal),
  }
}

function wrapLocator(locator: Locator, remainingMs: () => number, signal: AbortSignal) {
  const timeout = () => Math.max(200, Math.min(LOCATOR_TIMEOUT_MS, remainingMs()))
  const check = () => {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  }
  return {
    ...createLocatorQueries(locator, remainingMs, signal),
    nth: (index: number) => wrapLocator(locator.nth(index), remainingMs, signal),
    first: () => wrapLocator(locator.first(), remainingMs, signal),
    last: () => wrapLocator(locator.last(), remainingMs, signal),
    all: async () => {
      check()
      const items = await locator.all()
      return items.slice(0, 200).map(item => wrapLocator(item, remainingMs, signal))
    },
    filter: (options?: { hasText?: unknown; hasNotText?: unknown }) => wrapLocator(locator.filter({
      ...(options?.hasText !== undefined ? { hasText: cloneTextMatcher(options.hasText) } : {}),
      ...(options?.hasNotText !== undefined ? { hasNotText: cloneTextMatcher(options.hasNotText) } : {}),
    }), remainingMs, signal),
    count: async () => { check(); return locator.count() },
    click: async (options?: { force?: boolean; position?: { x: number; y: number } }) => {
      check()
      await locator.click({
        timeout: timeout(),
        ...(options?.force ? { force: true } : {}),
        ...(options?.position ? { position: { x: Number(options.position.x), y: Number(options.position.y) } } : {}),
      })
    },
    dblclick: async () => { check(); await locator.dblclick({ timeout: timeout() }) },
    fill: async (value: string) => { check(); await locator.fill(String(value), { timeout: timeout() }) },
    clear: async () => { check(); await locator.clear({ timeout: timeout() }) },
    type: async (text: string, options?: { delay?: number }) => {
      check()
      await locator.pressSequentially(String(text), {
        timeout: timeout(),
        ...(options?.delay !== undefined ? { delay: Math.min(200, Math.max(0, Number(options.delay))) } : {}),
      })
    },
    check: async (options?: { force?: boolean }) => {
      check()
      await locator.check({ timeout: timeout(), ...(options?.force ? { force: true } : {}) })
    },
    uncheck: async (options?: { force?: boolean }) => {
      check()
      await locator.uncheck({ timeout: timeout(), ...(options?.force ? { force: true } : {}) })
    },
    selectOption: async (value: string | string[]) => {
      check()
      return clonePlain(await locator.selectOption(typeof value === 'string' ? value : value.map(String), { timeout: timeout() }), 2000)
    },
    hover: async () => { check(); await locator.hover({ timeout: timeout() }) },
    focus: async () => { check(); await locator.focus({ timeout: timeout() }) },
    press: async (key: string) => { check(); await locator.press(String(key), { timeout: timeout() }) },
    dispatchEvent: async (type: string, eventInit?: unknown) => {
      check()
      await locator.dispatchEvent(String(type), (eventInit === undefined ? undefined : clonePlain(eventInit, 2000)) as never, { timeout: timeout() })
    },
    scrollIntoViewIfNeeded: async () => { check(); await locator.scrollIntoViewIfNeeded({ timeout: timeout() }) },
    innerText: async () => { check(); return locator.innerText({ timeout: timeout() }) },
    textContent: async () => { check(); return locator.textContent({ timeout: timeout() }) },
    allInnerTexts: async () => { check(); return clonePlain(await locator.allInnerTexts(), 16_000) },
    allTextContents: async () => { check(); return clonePlain(await locator.allTextContents(), 16_000) },
    inputValue: async () => { check(); return locator.inputValue({ timeout: timeout() }) },
    getAttribute: async (name: string) => { check(); return locator.getAttribute(String(name), { timeout: timeout() }) },
    isVisible: async () => { check(); return locator.isVisible() },
    isHidden: async () => { check(); return locator.isHidden() },
    isEnabled: async () => { check(); return locator.isEnabled({ timeout: timeout() }) },
    isDisabled: async () => { check(); return locator.isDisabled({ timeout: timeout() }) },
    isChecked: async () => { check(); return locator.isChecked({ timeout: timeout() }) },
    isEditable: async () => { check(); return locator.isEditable({ timeout: timeout() }) },
    boundingBox: async () => { check(); return clonePlain(await locator.boundingBox({ timeout: timeout() }), 512) },
    ariaSnapshot: async () => { check(); return locator.ariaSnapshot({ timeout: timeout() }) },
    evaluate: async (fnOrExpr: unknown, arg?: unknown) => {
      check()
      const source = typeof fnOrExpr === 'function' ? fnOrExpr.toString() : String(fnOrExpr)
      const evaluated = await locator.evaluate((el, { body, payload, isFn }) => {
        if (isFn) {
          const fn = (0, eval)(`(${body})`) as (node: Element, value: unknown) => unknown
          return fn(el, payload)
        }
        return (0, eval)(body)
      }, { body: source, payload: arg === undefined ? undefined : clonePlain(arg, 8_000), isFn: typeof fnOrExpr === 'function' }, { timeout: timeout() })
      return clonePlain(evaluated, 16_000)
    },
    evaluateAll: async (fnOrExpr: unknown, arg?: unknown) => {
      check()
      const source = typeof fnOrExpr === 'function' ? fnOrExpr.toString() : String(fnOrExpr)
      const evaluated = await locator.evaluateAll((els, { body, payload, isFn }) => {
        if (isFn) {
          const fn = (0, eval)(`(${body})`) as (nodes: Element[], value: unknown) => unknown
          return fn(els, payload)
        }
        return (0, eval)(body)
      }, { body: source, payload: arg === undefined ? undefined : clonePlain(arg, 8_000), isFn: typeof fnOrExpr === 'function' })
      return clonePlain(evaluated, 16_000)
    },
    waitFor: async (options?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }) => {
      check()
      const requested = options?.timeout ? Math.min(options.timeout, remainingMs()) : timeout()
      await locator.waitFor({ ...(options?.state ? { state: options.state } : {}), timeout: Math.max(200, requested) })
    },
  }
}

/** 验证探测脚本静态语法与禁用标识，拒绝明显试图逃逸沙盒的代码。 */
export function validateReporterProbeScript(script: string): void {
  for (const rule of FORBIDDEN_PROBE_PATTERNS) {
    if (rule.pattern.test(script)) throw new Error(rule.reason)
  }
}

/** 在受限 `node:vm` 沙盒内运行面向当前测试页的 Playwright 探测脚本，自动隔离并清理临时路由和监听器。 */
export async function runReporterBrowserProbe(options: {
  page: Page
  expectedOrigin: string
  input: ReporterBrowserProbeParsed
  signal: AbortSignal
  createError: (code: ReporterProbeErrorCode, message?: string) => Error
}): Promise<ReporterBrowserProbeResult> {
  const { page, expectedOrigin, input, signal, createError } = options
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
  try {
    validateReporterProbeScript(input.script)
  } catch (error) {
    throw createError('browser_probe_rejected', error instanceof Error ? error.message : String(error))
  }

  const deadline = Date.now() + input.timeout_ms
  const remainingMs = () => Math.max(0, deadline - Date.now())
  const probeController = new AbortController()
  const onParentAbort = () => probeController.abort(signal.reason)
  signal.addEventListener('abort', onParentAbort, { once: true })

  const logs: string[] = []
  let logChars = 0
  const pushLog = (...args: unknown[]) => {
    if (logs.length >= MAX_LOGS || logChars >= MAX_LOG_CHARS) return
    const line = formatLogArgs(args)
    logs.push(line)
    logChars += line.length
  }
  const pageErrors: ReporterProbePageError[] = []
  const consoleErrors: string[] = []
  const network: ReporterProbeNetworkEntry[] = []
  const timings = new Map<object, number>()
  const registeredRoutes: { pattern: string; rawPattern: string; handler: (route: Route) => Promise<void> }[] = []

  const onPageError = (error: Error) => {
    if (pageErrors.length >= MAX_ERRORS) return
    pageErrors.push({
      message: error.message.slice(0, 400),
      stack_head: (error.stack || '').split('\n').slice(0, 2).join(' | ').slice(0, 400),
    })
  }
  const onConsole = (message: { type(): string; text(): string }) => {
    if (message.type() !== 'error') return
    const text = message.text()
    if (text.includes('ERR_BLOCKED_BY_CLIENT')) return
    if (consoleErrors.length < MAX_ERRORS) consoleErrors.push(text.slice(0, 400))
  }
  const onRequest = (request: object) => { timings.set(request, Date.now()) }
  const onResponse = async (response: { request(): { url(): string; method(): string }; status(): number; text(): Promise<string> }) => {
    const req = response.request()
    let parsed: URL
    try { parsed = new URL(req.url()) } catch { return }
    if (parsed.origin !== expectedOrigin || !parsed.pathname.startsWith('/orchestrator/api/')) return
    let errorBody: string | undefined
    if (response.status() >= 400) {
      try { errorBody = (await response.text()).slice(0, 300) } catch { /* 忽略无法读取的响应体 */ }
    }
    if (network.length < MAX_NETWORK) {
      network.push({
        method: req.method(),
        path: parsed.pathname + parsed.search,
        status: response.status(),
        duration_ms: Date.now() - (timings.get(req) ?? Date.now()),
        ...(errorBody ? { error_body: errorBody } : {}),
      })
    }
  }

  page.on('pageerror', onPageError)
  page.on('console', onConsole)
  page.on('request', onRequest)
  page.on('response', onResponse as never)

  const checkAlive = () => {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
    if (probeController.signal.aborted) throw createError('browser_probe_timeout', `探测脚本超出 ${input.timeout_ms}ms 时限`)
  }

  const sleep = async (ms: number) => {
    checkAlive()
    const capped = Math.max(0, Math.min(5_000, Number(ms) || 0, remainingMs()))
    await page.waitForTimeout(capped)
    checkAlive()
  }

  const runAudit = async () => {
    checkAlive()
    const audited = await page.evaluate(() => {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const scrollWidth = document.documentElement.scrollWidth
      const clientWidth = document.documentElement.clientWidth
      const clippedPortals = []
      for (const portal of document.querySelectorAll('[role="dialog"], [role="tooltip"]')) {
        const r = portal.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) continue
        if (r.right > vw || r.left < 0 || r.bottom > vh || r.top < 0) {
          clippedPortals.push({
            role: portal.getAttribute('role') || 'portal',
            left: Math.round(r.left),
            right: Math.round(r.right),
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            viewportWidth: vw,
            viewportHeight: vh,
          })
        }
      }
      const clippedControls = []
      for (const el of document.querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], input, select, textarea, a[href]')) {
        const s = window.getComputedStyle(el)
        const r = el.getBoundingClientRect()
        if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || r.height === 0) continue
        if (r.right > vw + 2 || r.left < -2) {
          clippedControls.push({
            role: el.getAttribute('role') || el.tagName.toLowerCase(),
            label: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 60),
            left: Math.round(r.left),
            right: Math.round(r.right),
          })
          if (clippedControls.length >= 20) break
        }
      }
      const visibleOverlays = []
      for (const ov of document.querySelectorAll('[role="dialog"], [role="tooltip"], [role="region"][aria-label]')) {
        const s = window.getComputedStyle(ov)
        const r = ov.getBoundingClientRect()
        if (s.display === 'none' || s.visibility === 'hidden' || r.width === 0 || r.height === 0) continue
        visibleOverlays.push({
          role: ov.getAttribute('role') || 'overlay',
          label: (ov.getAttribute('aria-label') || '').slice(0, 60),
          text: ((ov as HTMLElement).innerText || '').trim().replace(/\s+/g, ' ').slice(0, 120),
        })
        if (visibleOverlays.length >= 10) break
      }
      const openDialog = document.querySelector('[role="dialog"]')
      const active = document.activeElement
      const modalFocusWarning = openDialog && (!active || !openDialog.contains(active))
        ? { active_tag: active?.tagName || 'NONE', message: '模态弹窗打开时，焦点仍停留在弹窗外部' }
        : null
      const bodyOverflow = window.getComputedStyle(document.body).overflowY
      const htmlOverflow = window.getComputedStyle(document.documentElement).overflowY
      const scrollLockWarning = !openDialog && (bodyOverflow === 'hidden' || htmlOverflow === 'hidden')
        ? { body_overflow: bodyOverflow, html_overflow: htmlOverflow, message: '当前无模态弹窗或抽屉打开，但页面滚动仍被 overflow:hidden 锁死' }
        : null
      return {
        viewport: { width: vw, height: vh },
        horizontal_overflow: scrollWidth > clientWidth ? { scrollWidth, clientWidth } : false,
        clipped_portals: clippedPortals,
        clipped_controls: clippedControls,
        visible_overlays: visibleOverlays,
        modal_focus_warning: modalFocusWarning,
        scroll_lock_warning: scrollLockWarning,
        active_element: active ? {
          tag: active.tagName,
          role: active.getAttribute('role'),
          label: (active.getAttribute('aria-label') || active.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
          inDialog: Boolean(openDialog && openDialog.contains(active)),
        } : null,
      }
    })
    return clonePlain(audited, 16_000)
  }

  const pageFacade = {
    ...createLocatorQueries(page, remainingMs, probeController.signal),
    keyboard: {
      press: async (key: string) => { checkAlive(); await page.keyboard.press(String(key)) },
      type: async (text: string) => { checkAlive(); await page.keyboard.type(String(text), { delay: 10 }) },
    },
    mouse: {
      click: async (x: number, y: number) => { checkAlive(); await page.mouse.click(Number(x), Number(y)) },
      move: async (x: number, y: number) => { checkAlive(); await page.mouse.move(Number(x), Number(y)) },
      wheel: async (dx: number, dy: number) => { checkAlive(); await page.mouse.wheel(Number(dx), Number(dy)) },
    },
    setViewportSize: async (size: { width: number; height: number }) => {
      checkAlive()
      const width = Math.max(320, Math.min(1_920, Math.trunc(Number(size?.width))))
      const height = Math.max(320, Math.min(1_440, Math.trunc(Number(size?.height))))
      await page.setViewportSize({ width, height })
    },
    viewportSize: () => clonePlain(page.viewportSize(), 256),
    waitForTimeout: sleep,
    waitForSelector: async (selector: string, options?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }) => {
      checkAlive()
      const requested = options?.timeout ? Math.min(options.timeout, remainingMs()) : Math.min(LOCATOR_TIMEOUT_MS, remainingMs())
      await page.locator(String(selector)).first().waitFor({
        ...(options?.state ? { state: options.state } : {}),
        timeout: Math.max(200, requested),
      })
    },
    waitForResponse: async (patternOrPredicate: unknown, options?: { timeout?: number }) => {
      checkAlive()
      const requested = options?.timeout ? Math.min(options.timeout, remainingMs()) : Math.min(5_000, remainingMs())
      const isFn = typeof patternOrPredicate === 'function'
      const matcher = isFn ? undefined : compilePathMatcher(patternOrPredicate)
      const res = await page.waitForResponse(response => {
        let parsed: URL
        try { parsed = new URL(response.url()) } catch { return false }
        if (parsed.origin !== expectedOrigin || !parsed.pathname.startsWith('/orchestrator/api/')) return false
        const fullPath = parsed.pathname + parsed.search
        if (isFn) {
          try {
            return Boolean((patternOrPredicate as (info: unknown) => unknown)({
              method: response.request().method(),
              pathname: parsed.pathname,
              search: parsed.search,
              path: fullPath,
              url: fullPath,
              status: response.status(),
              ok: response.status() >= 200 && response.status() < 300,
            }))
          } catch (error) {
            pushLog('[waitForResponse predicate error]', error instanceof Error ? error.message : String(error))
            return false
          }
        }
        return Boolean(matcher?.test(parsed.pathname, fullPath))
      }, { timeout: Math.max(200, requested) })
      checkAlive()
      const parsed = new URL(res.url())
      const fullPath = parsed.pathname + parsed.search
      let text = ''
      try { text = (await res.text()).slice(0, 4_000) } catch { /* 忽略无法读取的响应体 */ }
      let json: unknown = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      return clonePlain({
        method: res.request().method(),
        pathname: parsed.pathname,
        search: parsed.search,
        path: fullPath,
        status: res.status(),
        ok: res.status() >= 200 && res.status() < 300,
        text,
        json,
      }, 12_000)
    },
    audit: runAudit,
    title: async () => { checkAlive(); return page.title() },
    url: () => sanitizePath(page.url(), expectedOrigin),
    reload: async () => {
      checkAlive()
      await page.goto(`${expectedOrigin}/`, { waitUntil: 'domcontentloaded', timeout: Math.max(1000, remainingMs()) })
      if (new URL(page.url()).origin !== expectedOrigin) throw createError('browser_probe_failed', '探测重载超出同源边界')
    },
    evaluate: async (fnOrExpr: unknown, arg?: unknown) => {
      checkAlive()
      const source = typeof fnOrExpr === 'function' ? fnOrExpr.toString() : String(fnOrExpr)
      const evaluated = typeof fnOrExpr === 'function'
        ? await page.evaluate(({ body, payload }) => {
          const fn = (0, eval)(`(${body})`) as (value: unknown) => unknown
          return fn(payload)
        }, { body: source, payload: arg === undefined ? undefined : clonePlain(arg, 8_000) })
        : await page.evaluate(expr => (0, eval)(expr), source)
      return clonePlain(evaluated, 16_000)
    },
    route: async (pathPattern: unknown, userHandler: (req: unknown) => unknown) => {
      checkAlive()
      const matcher = compilePathMatcher(pathPattern)
      const routeHandler = async (route: Route) => {
        if (probeController.signal.aborted) {
          await safeRouteAction(() => route.fallback())
          return
        }
        const req = route.request()
        let parsed: URL
        try { parsed = new URL(req.url()) } catch { await safeRouteAction(() => route.fallback()); return }
        if (parsed.origin !== expectedOrigin || !parsed.pathname.startsWith('/orchestrator/api/')) {
          await safeRouteAction(() => route.fallback())
          return
        }
        if (!matcher.test(parsed.pathname, parsed.pathname + parsed.search)) {
          await safeRouteAction(() => route.fallback())
          return
        }
        let handled = false
        const doContinue = async () => {
          if (handled) return
          handled = true
          await safeRouteAction(() => route.fallback())
        }
        const doAbort = async () => {
          if (handled) return
          handled = true
          await safeRouteAction(() => route.abort('failed'))
        }
        const doDelay = async (ms?: number) => {
          const delayMs = Math.max(0, Math.min(5_000, Number(ms ?? 300)))
          if (probeController.signal.aborted || delayMs <= 0) return
          await new Promise<void>(resolve => {
            let timerId: NodeJS.Timeout | undefined
            const onAbort = () => {
              if (timerId) clearTimeout(timerId)
              resolve()
            }
            probeController.signal.addEventListener('abort', onAbort, { once: true })
            timerId = setTimeout(() => {
              probeController.signal.removeEventListener('abort', onAbort)
              resolve()
            }, delayMs)
          })
        }
        const doFulfill = async (opts?: { status?: number; body?: unknown; contentType?: string }) => {
          if (handled || probeController.signal.aborted) return
          handled = true
          const bodyText = typeof opts?.body === 'string' ? opts.body : JSON.stringify(opts?.body ?? {})
          await safeRouteAction(() => route.fulfill({
            status: Number(opts?.status ?? 200),
            contentType: opts?.contentType || 'application/json; charset=utf-8',
            body: bodyText,
          }))
        }
        try {
          const decision = await userHandler({
            method: req.method(),
            pathname: parsed.pathname,
            search: parsed.search,
            url: parsed.pathname + parsed.search,
            postData: req.postData(),
            request: () => ({
              method: () => req.method(),
              url: () => parsed.pathname + parsed.search,
              pathname: () => parsed.pathname,
              postData: () => req.postData(),
            }),
            fulfill: doFulfill,
            abort: doAbort,
            continue: doContinue,
            fallback: doContinue,
            delay: doDelay,
          }) as { action?: string; ms?: number; status?: number; body?: unknown; contentType?: string } | undefined
          if (handled) return
          if (probeController.signal.aborted) { await doContinue(); return }
          if (!decision || decision.action === 'continue') { await doContinue(); return }
          if (decision.action === 'abort') { await doAbort(); return }
          if (decision.action === 'delay') {
            await doDelay(decision.ms)
            await doContinue()
            return
          }
          if (decision.action === 'fulfill') {
            await doFulfill(decision)
            return
          }
          await doContinue()
        } catch (error) {
          if (!probeController.signal.aborted) {
            pushLog('[route error]', error instanceof Error ? error.message : String(error))
          }
          await doContinue()
        }
      }
      registeredRoutes.push({ pattern: '**/*', rawPattern: matcher.key, handler: routeHandler })
      await page.route('**/*', routeHandler)
    },
    unroute: async (pathPattern?: unknown) => {
      checkAlive()
      const targetKey = pathPattern !== undefined ? compilePathMatcher(pathPattern).key : undefined
      for (let i = registeredRoutes.length - 1; i >= 0; i--) {
        const entry = registeredRoutes[i]
        if (!entry) continue
        if (!targetKey || entry.rawPattern === targetKey) {
          registeredRoutes.splice(i, 1)
          await page.unroute(entry.pattern, entry.handler).catch(() => {})
        }
      }
    },
  }

  const sandbox = createContext(Object.assign(Object.create(null), {
    page: pageFacade,
    sleep,
    audit: runAudit,
    log: pushLog,
    telemetry: () => clonePlain({ page_errors: pageErrors, console_errors: consoleErrors, network }, 16_000),
    JSON,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    Promise,
    Error,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
  }), { codeGeneration: { strings: false, wasm: false } })

  const wrapped = `(async () => {\n${input.script}\n})()`
  let timer: NodeJS.Timeout | undefined
  try {
    const compiled = new Script(wrapped, { filename: 'reporter-probe.js' })
    const runPromise = Promise.resolve(compiled.runInContext(sandbox))
    runPromise.catch(() => {})
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        probeController.abort()
        reject(createError('browser_probe_timeout', `探测脚本超出 ${input.timeout_ms}ms 时限`))
      }, input.timeout_ms)
    })
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')), { once: true })
    })
    const rawResult = await Promise.race([runPromise, timeoutPromise, abortPromise])
    return {
      ok: true,
      result: clonePlain(rawResult),
      logs,
      page_errors: clonePlain(pageErrors, 8_000) as ReporterProbePageError[],
      console_errors: clonePlain(consoleErrors, 8_000) as string[],
      network: clonePlain(network, 12_000) as ReporterProbeNetworkEntry[],
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
    if (error instanceof Error && 'code' in error && (error as { code?: string }).code === 'browser_probe_rejected') throw error
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      result: null,
      logs,
      page_errors: clonePlain(pageErrors, 8_000) as ReporterProbePageError[],
      console_errors: clonePlain(consoleErrors, 8_000) as string[],
      network: clonePlain(network, 12_000) as ReporterProbeNetworkEntry[],
    }
  } finally {
    probeController.abort()
    if (timer) clearTimeout(timer)
    signal.removeEventListener('abort', onParentAbort)
    page.off('pageerror', onPageError)
    page.off('console', onConsole)
    page.off('request', onRequest)
    page.off('response', onResponse as never)
    for (const entry of registeredRoutes.reverse()) {
      await page.unroute(entry.pattern, entry.handler).catch(() => {})
    }
  }
}
