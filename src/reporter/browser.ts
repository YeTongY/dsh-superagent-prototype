/** 受限但具备完整交互与诊断能力的本地 Reporter 管理页浏览器驱动。 */
import type { Browser, BrowserContext, Locator, Page } from 'playwright'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { z } from 'zod'
import {
  ReporterBrowserProbeSchema,
  runReporterBrowserProbe,
  type ReporterBrowserProbeInput,
  type ReporterBrowserProbeResult,
  type ReporterProbeNetworkEntry,
  type ReporterProbePageError,
} from './browser-probe.ts'

const fieldRole = z.enum(['textbox', 'searchbox', 'combobox', 'spinbutton'])
const clickRole = z.enum(['button', 'tab', 'switch', 'checkbox', 'radio', 'menuitem', 'link'])
const pressRole = z.enum(['textbox', 'searchbox', 'combobox', 'spinbutton', 'tab', 'button', 'switch', 'checkbox', 'link'])
const hoverRole = z.enum(['button', 'tab', 'switch', 'checkbox', 'link', 'textbox', 'searchbox', 'combobox'])
const pressKey = z.enum([
  'Enter', 'Escape', 'Tab', 'Shift+Tab', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'Space', 'Backspace', 'Control+a', 'Meta+a',
])
const name = z.string().trim().min(1).max(160)
const refId = z.string().regex(/^e[1-9]\d{0,3}$/)
const nth = z.number().int().nonnegative().max(200)
const coordinate = z.number().int().nonnegative()
const scrollDelta = z.number().int().min(-1_200).max(1_200)

/** 单步浏览器动作，支持 `@ref` 句柄、语义控件、坐标兜底、`select`、`hover`、`wait` 与页内 `evaluate`。 */
export const ReporterBrowserSingleActionSchema = z.union([
  z.object({ kind: z.literal('snapshot') }).strict(),
  z.object({ kind: z.literal('click'), ref: refId }).strict(),
  z.object({ kind: z.literal('click'), role: clickRole, name, nth: nth.optional() }).strict(),
  z.object({ kind: z.literal('click_at'), x: coordinate, y: coordinate }).strict(),
  z.object({ kind: z.literal('fill'), ref: refId, value: z.string().max(2_000) }).strict(),
  z.object({ kind: z.literal('fill'), role: fieldRole, name, value: z.string().max(2_000), nth: nth.optional() }).strict(),
  z.object({ kind: z.literal('select'), ref: refId, value: z.string().max(500) }).strict(),
  z.object({ kind: z.literal('select'), name, value: z.string().max(500), nth: nth.optional() }).strict(),
  z.object({ kind: z.literal('hover'), ref: refId }).strict(),
  z.object({ kind: z.literal('hover'), role: hoverRole, name, nth: nth.optional() }).strict(),
  z.object({ kind: z.literal('hover'), x: coordinate, y: coordinate }).strict(),
  z.object({ kind: z.literal('press'), key: pressKey }).strict(),
  z.object({ kind: z.literal('press'), ref: refId, key: pressKey }).strict(),
  z.object({ kind: z.literal('press'), role: pressRole, name, key: pressKey, nth: nth.optional() }).strict(),
  z.object({ kind: z.literal('scroll'), x: coordinate.optional(), y: coordinate.optional(), delta_x: scrollDelta.default(0),
    delta_y: scrollDelta.refine(value => value !== 0, '滚动必须有非零的纵向位移') }).strict()
    .superRefine((action, context) => {
      if ((action.x === undefined) !== (action.y === undefined)) context.addIssue({ code: 'custom', message: '滚动坐标必须同时提供 x 和 y' })
    }),
  z.object({ kind: z.literal('set_viewport'), width: z.number().int().min(320).max(1_920), height: z.number().int().min(320).max(1_440) }).strict(),
  z.object({ kind: z.literal('wait'), ms: z.number().int().min(50).max(5_000) }).strict(),
  z.object({ kind: z.literal('evaluate'), expression: z.string().trim().min(1).max(4_000) }).strict(),
  z.object({ kind: z.literal('show_superagent') }).strict(),
  z.object({ kind: z.literal('back') }).strict(),
])
export type ReporterBrowserSingleAction = z.infer<typeof ReporterBrowserSingleActionSchema>

/** 模型可执行的浏览器动作（单步动作或最多 15 步的受控 `batch` 序列）。 */
export const ReporterBrowserActionSchema = z.union([
  ReporterBrowserSingleActionSchema,
  z.object({
    kind: z.literal('batch'),
    actions: z.array(ReporterBrowserSingleActionSchema).min(1).max(15),
    stop_on_error: z.boolean().default(true),
  }).strict(),
])
export type ReporterBrowserAction = z.infer<typeof ReporterBrowserActionSchema>
export type ReporterBrowserActionInput = z.input<typeof ReporterBrowserActionSchema>

export type ReporterScreenshotStatus = 'attached' | 'unsupported' | 'unknown' | 'unavailable' | 'too_large' | 'attachment_failed'

export interface ReporterScreenshotAttachment {
  status: ReporterScreenshotStatus
  reason?: string
  image?: ImageAttachmentRef
}

export type ReporterScreenshotAttacher = (data: Uint8Array, signal: AbortSignal) => Promise<ReporterScreenshotAttachment>

export interface ReporterInteractiveRef {
  ref: string
  region: 'header' | 'tabs' | 'main' | 'portal' | 'shell'
  role: string
  label: string
  state: string
}

export interface ReporterClippedPortal {
  role: string
  left: number
  right: number
  top: number
  bottom: number
  viewportWidth: number
  viewportHeight: number
}

export interface ReporterLayoutAlerts {
  horizontal_overflow: false | { scrollWidth: number; clientWidth: number }
  clipped_portals: ReporterClippedPortal[]
  modal_focus_warning: null | { active_tag: string; message: string }
  scroll_lock_warning?: null | { body_overflow: string; html_overflow: string; message: string }
}

export interface ReporterBrowserObservation {
  /** 只有路径会交给模型；query、hash、cookie 和完整 origin 不会进入观察结果。 */
  path: string
  title: string
  accessibility_snapshot: string
  snapshot_truncated: boolean
  interactive_refs: ReporterInteractiveRef[]
  refs_truncated: boolean
  snapshot_diff?: { added_lines: string[]; removed_lines: string[] }
  panel_status: 'active' | 'inactive' | 'unknown'
  viewport: { width: number; height: number }
  screenshot: { status: ReporterScreenshotStatus; reason?: string }
  page_errors: number
  /** 被安全边界拦截的唯一路径摘要，不含 host、query、body、header。 */
  blocked_requests: { method: string; pathname: string }[]
  /** 排除浏览器自身报告的 ERR_BLOCKED_BY_CLIENT 后的控制台错误数。 */
  console_errors: number
  blocked_console_errors: number
  delta_telemetry: {
    new_page_errors: ReporterProbePageError[]
    new_console_errors: string[]
    new_network: ReporterProbeNetworkEntry[]
    layout_alerts: ReporterLayoutAlerts
  }
}

export interface ReporterBrowserBatchStepResult {
  step: number
  kind: ReporterBrowserSingleAction['kind']
  ok: boolean
  error?: string
  evaluate_result?: unknown
}

export interface ReporterBrowserDriver {
  observe(signal: AbortSignal): Promise<{ observation: ReporterBrowserObservation; image?: ImageAttachmentRef }>
  act(action: ReporterBrowserActionInput, signal: AbortSignal): Promise<{
    result: 'completed'
    observation: ReporterBrowserObservation
    image?: ImageAttachmentRef
    evaluate_result?: unknown
    batch_results?: ReporterBrowserBatchStepResult[]
  }>
  runProbe(input: ReporterBrowserProbeInput, signal: AbortSignal): Promise<{
    result: 'completed' | 'failed'
    probe: ReporterBrowserProbeResult
    observation: ReporterBrowserObservation
    image?: ImageAttachmentRef
  }>
  close(): Promise<void>
}

export type ReporterBrowserErrorCode = 'browser_unavailable' | 'browser_auth_url_invalid' | 'browser_navigation_failed'
  | 'browser_panel_not_found' | 'browser_observation_failed' | 'browser_action_invalid' | 'browser_action_not_unique'
  | 'browser_action_failed' | 'browser_ref_stale' | 'browser_origin_changed' | 'browser_screenshot_failed'
  | 'browser_visual_unavailable' | 'browser_panel_not_active'
  | 'browser_probe_rejected' | 'browser_probe_failed' | 'browser_probe_timeout'

/** 将管理页浏览器的安全边界和操作失败转换为稳定错误代码。 */
export class ReporterBrowserError extends Error {
  constructor(readonly code: ReporterBrowserErrorCode, message?: string) {
    super(message ? `${code}: ${message}` : code)
    this.name = 'ReporterBrowserError'
  }
}

const MAX_SNAPSHOT_CHARS = 16_000
const MAX_REFS = 150
const MAX_EVALUATE_CHARS = 12_000
const ACTION_TIMEOUT_MS = 3_000
const NAVIGATION_TIMEOUT_MS = 20_000
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const READ_ONLY_RPC_ENDPOINTS = new Set([
  'session/list', 'session/page', 'session/modelCatalog', 'settings/describe', 'credentials/describe',
  'llm/listProviders', 'llm/listConfigurableProviders',
])
const APP_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export interface ReporterBrowserRequestFacts {
  url: string
  method: string
  resourceType: string
  body?: unknown
}

function isKnownPreviewAcknowledgement(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const message = body as { type?: unknown; method?: unknown; payload?: { args?: { ns?: unknown; ops?: unknown; expectedRevision?: unknown } } }
  const args = message.payload?.args
  if (message.type !== 'client-request' || message.method !== 'settings/mutate' || args?.ns !== 'ui-settings-general' || !Array.isArray(args.ops)
    || args.ops.length !== 1 || (args.expectedRevision !== undefined
      && (!Number.isSafeInteger(args.expectedRevision) || (args.expectedRevision as number) < 0))) return false
  const [operation] = args.ops as { op?: unknown; path?: unknown; value?: unknown }[]
  return operation?.op === 'set' && Array.isArray(operation.path) && operation.path.length === 1
    && operation.path[0] === 'welcomeNoticeVersion' && operation.value === '2026-09-28.1'
}

/**
 * 守卫浏览器网络流量：永远拦截外站、`/orchestrator/reporter/` 与非白名单 DSH `/api/` 写 RPC。
 * 默认在隔离测试实例中放行同源 `/orchestrator/api/*` 写操作，使表单校验与设置保存闭环可测；
 * 传 `{ allowAppWrites: false }` 可切回严格只读模式。
 */
export function reporterBrowserRequestAllowed(facts: ReporterBrowserRequestFacts, expectedOrigin: string,
  options?: { allowAppWrites?: boolean }): boolean {
  let url: URL
  try { url = new URL(facts.url) } catch { return false }
  if (url.origin !== expectedOrigin || url.pathname.startsWith('/orchestrator/reporter/')) return false
  const method = facts.method.toUpperCase()
  const allowAppWrites = options?.allowAppWrites ?? true
  if (method === 'GET' || method === 'HEAD') {
    if (url.pathname.startsWith('/api/')) return false
    if (facts.resourceType === 'document' && url.pathname !== '/') return false
    return true
  }
  if (allowAppWrites && APP_WRITE_METHODS.has(method) && url.pathname.startsWith('/orchestrator/api/')) {
    return true
  }
  if (method !== 'POST' || !url.pathname.startsWith('/api/')) return false
  const endpoint = url.pathname.slice('/api/'.length)
  if (READ_ONLY_RPC_ENDPOINTS.has(endpoint)) {
    if (typeof facts.body !== 'object' || facts.body === null || (facts.body as { method?: unknown }).method !== endpoint) return false
    return true
  }
  return endpoint === 'settings/mutate' && isKnownPreviewAcknowledgement(facts.body)
}

/** 将认证参数和片段从模型可见的页面路径中移除。 */
export function reporterBrowserPath(input: string, expectedOrigin: string): string {
  try {
    const url = new URL(input)
    if (url.origin !== expectedOrigin) throw new ReporterBrowserError('browser_origin_changed')
    return url.pathname
  } catch (error) {
    if (error instanceof ReporterBrowserError) throw error
    throw new ReporterBrowserError('browser_observation_failed')
  }
}

/** 只接受具体本机 HTTP(S) origin，拒绝 userinfo、path、query 和远端主机。 */
export function reporterBrowserOrigin(input: string): string {
  let parsed: URL
  try { parsed = new URL(input) } catch { throw new ReporterBrowserError('browser_auth_url_invalid') }
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new ReporterBrowserError('browser_auth_url_invalid')
  }
  return parsed.origin
}

function checkedAuthUrl(input: string, expectedOrigin: string): string {
  let parsed: URL
  try { parsed = new URL(input) } catch { throw new ReporterBrowserError('browser_auth_url_invalid') }
  if (parsed.origin !== expectedOrigin || parsed.pathname !== '/' || parsed.username || parsed.password) {
    throw new ReporterBrowserError('browser_auth_url_invalid')
  }
  // 此 URL 含 DSH 短时登录令牌，仅传给 goto，不能写入错误、观察、模型输入或 Reporter 事件。
  return parsed.toString()
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
}

async function withSignal<T>(promise: Promise<T>, signal: AbortSignal, abort: () => Promise<void>): Promise<T> {
  throwIfAborted(signal)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      void abort().finally(() => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([promise, aborted]) }
  finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
}

async function resolveLocatorTarget(locator: Locator, index?: number): Promise<Locator> {
  const count = await locator.count()
  if (index !== undefined) {
    if (index >= count) throw new ReporterBrowserError('browser_action_not_unique')
    const picked = locator.nth(index)
    if (!await picked.isVisible() || !await picked.isEnabled()) throw new ReporterBrowserError('browser_action_not_unique')
    return picked
  }
  if (count !== 1 || !await locator.isVisible() || !await locator.isEnabled()) {
    throw new ReporterBrowserError('browser_action_not_unique')
  }
  return locator
}

type SemanticLocatorAction =
  | { kind: 'click'; role: z.infer<typeof clickRole>; name: string; nth?: number }
  | { kind: 'fill'; role: z.infer<typeof fieldRole>; name: string; value: string; nth?: number }
  | { kind: 'select'; name: string; value: string; nth?: number }
  | { kind: 'hover'; role: z.infer<typeof hoverRole>; name: string; nth?: number }
  | { kind: 'press'; role: z.infer<typeof pressRole>; name: string; key: z.infer<typeof pressKey>; nth?: number }

function productLocatorScope(page: Page): Locator {
  return page.locator('.dt-page, #dt-page, .dt-modal-root, #portal-root, [role="dialog"]')
}

function locatorFor(page: Page, action: SemanticLocatorAction): Locator {
  const scope = productLocatorScope(page)
  if (action.kind === 'click' && action.role === 'tab') {
    return page.locator('.dt-tabs').getByRole('tab', { name: action.name, exact: true })
  }
  if (action.kind === 'select') {
    return scope.getByRole('combobox', { name: action.name, exact: true })
  }
  return scope.getByRole(action.role, { name: action.name, exact: true })
}

function computeAriaDiff(previous: string[], current: string[]): { added_lines: string[]; removed_lines: string[] } {
  const prevSet = new Set(previous)
  const currSet = new Set(current)
  return {
    added_lines: current.filter(line => !prevSet.has(line)).slice(0, 25),
    removed_lines: previous.filter(line => !currSet.has(line)).slice(0, 25),
  }
}

function encodeEvaluateResult(value: unknown): unknown {
  if (value === undefined) return null
  let text: string
  try { text = JSON.stringify(value) ?? 'null' }
  catch { return String(value).slice(0, MAX_EVALUATE_CHARS) }
  if (text.length <= MAX_EVALUATE_CHARS) return JSON.parse(text) as unknown
  return { truncated: true, preview: text.slice(0, MAX_EVALUATE_CHARS) }
}

/** The screenshot uses CSS pixels from the current viewport; interactions stay inside the visible product panel. */
export function reporterBrowserPointAllowed(viewport: { width: number; height: number }, bounds: { x: number; y: number; width: number; height: number },
  point: { x: number; y: number }): boolean {
  return Number.isInteger(point.x) && Number.isInteger(point.y) && point.x >= 0 && point.y >= 0
    && point.x < viewport.width && point.y < viewport.height
    && point.x >= bounds.x && point.y >= bounds.y && point.x < bounds.x + bounds.width && point.y < bounds.y + bounds.height
}

/** Capture a real viewport PNG, then persist it through the caller's DSH attachment capability. */
export async function captureReporterScreenshot(page: Pick<Page, 'screenshot'>, attach: ReporterScreenshotAttacher | undefined,
  signal: AbortSignal): Promise<ReporterScreenshotAttachment> {
  signal.throwIfAborted()
  if (!attach) return { status: 'unavailable', reason: 'dsh_attachment_service_unavailable' }
  let data: Buffer
  try { data = await page.screenshot({ type: 'png', fullPage: false, animations: 'disabled', caret: 'hide' }) }
  catch {
    signal.throwIfAborted()
    throw new ReporterBrowserError('browser_screenshot_failed')
  }
  signal.throwIfAborted()
  return attach(data, signal)
}

/**
 * 启动隔离的 Chromium context。测试可以注入 launchBrowser；生产环境动态加载
 * Playwright，因此默认未安装浏览器的镜像仍可运行其他 Reporter 模式。
 */
export async function createReporterBrowserDriver(options: {
  expectedOrigin: string
  getAuthenticatedUrl: () => string
  attachScreenshot?: ReporterScreenshotAttacher
  signal?: AbortSignal
  launchBrowser?: () => Promise<Browser>
  executablePath?: string
  allowAppWrites?: boolean
}): Promise<ReporterBrowserDriver> {
  const expectedOrigin = reporterBrowserOrigin(options.expectedOrigin)
  const signal = options.signal ?? new AbortController().signal
  const allowAppWrites = options.allowAppWrites ?? true
  let browser: Browser | undefined
  let context: BrowserContext | undefined
  let page: Page | undefined
  let closed = false
  let pageErrors = 0, consoleErrors = 0, blockedConsoleErrors = 0
  let lastVisualViewport: { width: number; height: number } | undefined
  let prevAriaLines: string[] = []
  const refSelectors = new Map<string, string>()

  const recentPageErrors: ReporterProbePageError[] = []
  const recentConsoleErrors: string[] = []
  const recentNetwork: ReporterProbeNetworkEntry[] = []
  const reqTimings = new Map<object, number>()
  let errCursor = 0, consoleCursor = 0, netCursor = 0

  const blockedRequests: ReporterBrowserObservation['blocked_requests'] = []
  const blockedRequestKeys = new Set<string>()
  const recordBlockedRequest = (request: { url(): string; method(): string }) => {
    let pathname = '/[invalid-url]'
    try {
      const url = new URL(request.url())
      pathname = url.origin === expectedOrigin ? url.pathname : '/[external-origin]'
    } catch { /* 格式无效的请求只保留稳定且不含敏感信息的标记。 */ }
    const method = request.method().slice(0, 16).toUpperCase()
    const key = `${method} ${pathname}`
    if (!blockedRequestKeys.has(key) && blockedRequests.length < 20) {
      blockedRequestKeys.add(key)
      blockedRequests.push({ method, pathname })
    }
  }
  const close = async () => {
    if (closed) return
    closed = true
    await context?.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
    await context?.close().catch(() => {})
    await browser?.close().catch(() => {})
  }
  const attachPageGuards = (targetPage: Page) => {
    targetPage.on('dialog', dialog => { void dialog.dismiss().catch(() => {}) })
    targetPage.on('popup', popup => { void popup.close().catch(() => {}) })
    targetPage.on('download', download => { void download.cancel().catch(() => {}) })
  }
  const bootstrapPanel = async (targetPage: Page, url: string, bootstrapSignal: AbortSignal) => {
    await withSignal(targetPage.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS }), bootstrapSignal, close)
    // DSH 0.2.1-rc.3 在新配置下可能显示一个带版本号的预览说明。
    // 只关闭标题和按钮均匹配的该提示，不确认或保存其他界面提示。
    for (const [title, continueLabel] of [['Preview Notice', 'Continue'], ['预览版说明', '继续']] as const) {
      const notice = targetPage.getByRole('dialog', { name: title, exact: true })
      if (await notice.count() === 1 && await notice.isVisible()) {
        await withSignal(notice.getByRole('button', { name: continueLabel, exact: true }).click({ timeout: ACTION_TIMEOUT_MS }), bootstrapSignal, close)
        break
      }
    }
    const panel = targetPage.getByRole('button', { name: 'Superagent', exact: true })
    if (!await panel.count()) throw new ReporterBrowserError('browser_panel_not_found')
    // 打开本产品面板属于固定初始化步骤，不作为模型动作。
    if (await panel.getAttribute('aria-current') !== 'page') {
      await withSignal(panel.click({ timeout: ACTION_TIMEOUT_MS }), bootstrapSignal, close)
    }
    await withSignal(targetPage.locator('#dt-page').waitFor({ state: 'visible', timeout: NAVIGATION_TIMEOUT_MS }), bootstrapSignal, close)
    // DSH 会将一次性登录令牌交换为 HttpOnly Cookie，并重定向到根路径。
    // 立即清理残留查询参数，不读取或保留其中的值。
    await targetPage.evaluate(() => { if (location.search) history.replaceState(history.state, '', location.pathname) })
    if (new URL(targetPage.url()).origin !== expectedOrigin) throw new ReporterBrowserError('browser_origin_changed')
  }
  try {
    throwIfAborted(signal)
    if (options.launchBrowser) {
      const launching = options.launchBrowser()
      browser = await withSignal(launching, signal, async () => {
        void launching.then(instance => instance.close()).catch(() => {})
      })
    }
    else {
      try {
        const { chromium } = await import('playwright')
        const launchOptions = {
          headless: true,
          timeout: ACTION_TIMEOUT_MS,
          ...(options.executablePath ? { executablePath: options.executablePath } : {}),
        }
        const launching = chromium.launch(launchOptions)
        browser = await withSignal(launching, signal, async () => {
          void launching.then(instance => instance.close()).catch(() => {})
        })
      } catch {
        throwIfAborted(signal)
        throw new ReporterBrowserError('browser_unavailable')
      }
    }
    context = await withSignal(browser.newContext({ acceptDownloads: false, locale: 'zh-CN', serviceWorkers: 'block', viewport: { width: 1365, height: 900 } }),
      signal, close)
    await context.route('**/*', async route => {
      const request = route.request()
      let body: unknown
      let pathname = ''
      try {
        pathname = new URL(request.url()).pathname
      } catch {
        // 无效 URL 会在下方按拒绝处理。
      }
      if (request.method() === 'POST' && (pathname === '/api/settings/mutate' || pathname.startsWith('/api/'))) {
        try { body = request.postDataJSON() } catch { /* 格式错误的请求体会在下方按拒绝处理。 */ }
      }
      const allowed = reporterBrowserRequestAllowed({ url: request.url(), method: request.method(),
        resourceType: request.resourceType(), ...(body === undefined ? {} : { body }) }, expectedOrigin, { allowAppWrites })
      if (allowed) {
        try { await route.continue() } catch { /* 忽略路由已处理或页面/上下文已关闭的竞态错误。 */ }
      } else {
        recordBlockedRequest(request)
        try { await route.abort('blockedbyclient') } catch { /* 忽略路由已处理或页面/上下文已关闭的竞态错误。 */ }
      }
    })
    page = await context.newPage()
    page.on('pageerror', err => {
      pageErrors++
      recentPageErrors.push({
        message: err.message.slice(0, 400),
        stack_head: (err.stack || '').split('\n').slice(0, 2).join(' | ').slice(0, 400),
      })
      if (recentPageErrors.length > 200) { recentPageErrors.shift(); errCursor = Math.max(0, errCursor - 1) }
    })
    page.on('console', message => {
      if (message.type() !== 'error') return
      const text = message.text()
      if (text.includes('ERR_BLOCKED_BY_CLIENT')) blockedConsoleErrors++
      else {
        consoleErrors++
        recentConsoleErrors.push(text.slice(0, 400))
        if (recentConsoleErrors.length > 200) { recentConsoleErrors.shift(); consoleCursor = Math.max(0, consoleCursor - 1) }
      }
    })
    page.on('request', req => { reqTimings.set(req, Date.now()) })
    page.on('response', async res => {
      const req = res.request()
      let parsed: URL
      try { parsed = new URL(req.url()) } catch { return }
      if (parsed.origin !== expectedOrigin || !parsed.pathname.startsWith('/orchestrator/api/')) return
      let errorBody: string | undefined
      if (res.status() >= 400) {
        try { errorBody = (await res.text()).slice(0, 300) } catch { /* 忽略无法读取的错误体 */ }
      }
      recentNetwork.push({
        method: req.method(),
        path: parsed.pathname + parsed.search,
        status: res.status(),
        duration_ms: Date.now() - (reqTimings.get(req) ?? Date.now()),
        ...(errorBody ? { error_body: errorBody } : {}),
      })
      if (recentNetwork.length > 300) { recentNetwork.shift(); netCursor = Math.max(0, netCursor - 1) }
    })
    attachPageGuards(page)
    await context.addInitScript(() => {
      // 每次运行从管理概览页开始，不恢复其他操作者的上次页面。
      sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'overview' }, stack: [] }))
    })
    const authUrl = checkedAuthUrl(options.getAuthenticatedUrl(), expectedOrigin)
    try {
      await bootstrapPanel(page, authUrl, signal)
    } catch (error) {
      if (error instanceof ReporterBrowserError) throw error
      throw new ReporterBrowserError('browser_navigation_failed')
    }
  } catch (error) {
    await close()
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
    throw error instanceof ReporterBrowserError ? error : new ReporterBrowserError('browser_unavailable')
  }

  const ensureOpen = (signal: AbortSignal) => {
    throwIfAborted(signal)
    if (closed || !page) throw new ReporterBrowserError('browser_observation_failed')
    if (new URL(page.url()).origin !== expectedOrigin) throw new ReporterBrowserError('browser_origin_changed')
    return page
  }

  const isPanelActive = async (currentPage: Page): Promise<{ status: ReporterBrowserObservation['panel_status']; active: boolean }> => {
    const panel = currentPage.getByRole('button', { name: 'Superagent', exact: true })
    const panelCount = await panel.count()
    const sidebarVisible = panelCount === 1 && await panel.isVisible().catch(() => false)
    const dtPageVisible = await currentPage.locator('#dt-page').isVisible().catch(() => false)
    const dtShellVisible = await currentPage.locator('.dt-page').isVisible().catch(() => false)
    const sidebarInactive = sidebarVisible && await panel.getAttribute('aria-current') !== 'page'
    // 窄屏视口可能隐藏桌面侧边栏，因此以产品主体 `#dt-page` 可见且未切到其他侧栏页面作为活跃判定。
    const active = dtPageVisible && !sidebarInactive
    const status: ReporterBrowserObservation['panel_status'] = active ? 'active'
      : sidebarVisible || dtShellVisible ? 'inactive'
        : 'unknown'
    return { status, active }
  }

  const requireRefLocator = async (currentPage: Page, ref: string): Promise<Locator> => {
    const selector = refSelectors.get(ref)
    if (!selector) throw new ReporterBrowserError('browser_ref_stale', `引用 ${ref} 不存在或已过期，请先观察页面`)
    const target = currentPage.locator(selector)
    if (await target.count() !== 1 || !await target.isVisible()) {
      throw new ReporterBrowserError('browser_ref_stale', `引用 ${ref} 在页面重绘后已失效，请重新观察页面`)
    }
    return target
  }

  const productClickBounds = async (currentPage: Page, viewport: { width: number; height: number }) => {
    const hasModal = await currentPage.locator('.dt-modal-root, [role="dialog"]').first().isVisible().catch(() => false)
    if (hasModal) return { x: 0, y: 0, width: viewport.width, height: viewport.height }
    const boxes = (await Promise.all([
      currentPage.locator('.dt-page').first().boundingBox().catch(() => null),
      currentPage.locator('#dt-page').first().boundingBox().catch(() => null),
    ])).filter((box): box is { x: number; y: number; width: number; height: number } => !!box && box.width > 0 && box.height > 0)
    if (!boxes.length) return undefined
    const left = Math.min(...boxes.map(box => box.x))
    const top = Math.min(...boxes.map(box => box.y))
    const right = Math.max(...boxes.map(box => box.x + box.width))
    const bottom = Math.max(...boxes.map(box => box.y + box.height))
    return { x: left, y: top, width: right - left, height: bottom - top }
  }

  const observePage = async (currentPage: Page, signal: AbortSignal,
    optionsObserve?: { includeScreenshot?: boolean; ephemeral?: boolean }): Promise<{ observation: ReporterBrowserObservation; image?: ImageAttachmentRef }> => {
    const ephemeral = optionsObserve?.ephemeral === true
    try {
      const viewport = currentPage.viewportSize()
      if (!viewport) throw new ReporterBrowserError('browser_observation_failed')
      const { status: panelStatus, active: panelActive } = await isPanelActive(currentPage)
      const [ariaBody, title, domData] = await withSignal(Promise.all([
        panelActive
          ? Promise.all([
            currentPage.locator('.dt-page').first().ariaSnapshot().catch(() => ''),
            currentPage.locator('.dt-modal-root, #portal-root, [role="dialog"], [role="tooltip"]').first().ariaSnapshot().catch(() => ''),
          ]).then(([mainAria, portalAria]) => [mainAria, portalAria].filter(Boolean).join('\n'))
          : Promise.resolve('Superagent 面板当前不是活动面板。当前只提供视口截图和页面基础信息；可用 show_superagent 恢复后继续读取面板控件。'),
        currentPage.title(),
        currentPage.evaluate(({ maxRefs }) => {
          const allControls = [...document.querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="menuitem"], input, select, textarea, a[href]')]
          const refs: { ref: string; region: 'header' | 'tabs' | 'main' | 'portal' | 'shell'; role: string; label: string; state: string }[] = []
          let truncated = false
          for (const el of allControls) {
            const style = window.getComputedStyle(el)
            const rect = el.getBoundingClientRect()
            if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) continue
            if (refs.length >= maxRefs) { truncated = true; break }
            const ref = `e${refs.length + 1}`
            el.setAttribute('data-reporter-ref', ref)
            const tag = el.tagName.toLowerCase()
            const role = el.getAttribute('role') || (tag === 'button' ? 'button'
              : tag === 'select' ? 'combobox'
                : tag === 'a' ? 'link'
                  : tag === 'input' ? (el.getAttribute('type') === 'number' ? 'spinbutton' : el.getAttribute('type') === 'search' ? 'searchbox' : el.getAttribute('type') || 'textbox')
                    : tag)
            const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 80)
            const stateParts: string[] = []
            if (el.getAttribute('aria-selected') === 'true') stateParts.push('selected')
            if (el.getAttribute('aria-current')) stateParts.push(`current=${el.getAttribute('aria-current')}`)
            if (el.getAttribute('aria-checked') !== null) stateParts.push(`checked=${el.getAttribute('aria-checked')}`)
            if (el.getAttribute('aria-pressed') !== null) stateParts.push(`pressed=${el.getAttribute('aria-pressed')}`)
            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
              stateParts.push(`value=${JSON.stringify(el.value.slice(0, 80))}`)
              if (el.disabled) stateParts.push('disabled')
            } else if (el instanceof HTMLButtonElement && el.disabled) {
              stateParts.push('disabled')
            }
            const region = el.closest('.dt-modal-root, #portal-root, [role="dialog"], [role="tooltip"]') ? 'portal'
              : el.closest('.dt-head') ? 'header'
                : el.closest('.dt-tabs') ? 'tabs'
                  : el.closest('#dt-page') ? 'main'
                    : 'shell'
            refs.push({ ref, region, role, label, state: stateParts.join(', ') })
          }
          const scrollWidth = document.documentElement.scrollWidth
          const clientWidth = document.documentElement.clientWidth
          const clippedPortals: ReporterClippedPortal[] = []
          for (const portal of document.querySelectorAll('[role="dialog"], [role="tooltip"]')) {
            const r = portal.getBoundingClientRect()
            if (r.width === 0 || r.height === 0) continue
            if (r.right > window.innerWidth || r.left < 0 || r.bottom > window.innerHeight || r.top < 0) {
              clippedPortals.push({
                role: portal.getAttribute('role') || 'portal',
                left: Math.round(r.left),
                right: Math.round(r.right),
                top: Math.round(r.top),
                bottom: Math.round(r.bottom),
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
              })
            }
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
            refs,
            truncated,
            layout_alerts: {
              horizontal_overflow: scrollWidth > clientWidth ? { scrollWidth, clientWidth } : false as const,
              clipped_portals: clippedPortals,
              modal_focus_warning: modalFocusWarning,
              scroll_lock_warning: scrollLockWarning,
            },
          }
        }, { maxRefs: MAX_REFS }),
      ]), signal, close)

      if (!ephemeral) {
        refSelectors.clear()
        for (const item of domData.refs) refSelectors.set(item.ref, `[data-reporter-ref="${item.ref}"]`)
      }

      const ariaLines = ariaBody.split('\n')
      const snapshotDiff = !ephemeral && prevAriaLines.length ? computeAriaDiff(prevAriaLines, ariaLines) : undefined
      if (!ephemeral) prevAriaLines = ariaLines

      const deltaTelemetry = {
        new_page_errors: ephemeral ? [] : recentPageErrors.slice(errCursor, errCursor + 20),
        new_console_errors: ephemeral ? [] : recentConsoleErrors.slice(consoleCursor, consoleCursor + 20),
        new_network: ephemeral ? [] : recentNetwork.slice(netCursor, netCursor + 40),
        layout_alerts: domData.layout_alerts,
      }
      if (!ephemeral) {
        errCursor = recentPageErrors.length
        consoleCursor = recentConsoleErrors.length
        netCursor = recentNetwork.length
      }

      const path = reporterBrowserPath(currentPage.url(), expectedOrigin)
      const attachment = optionsObserve?.includeScreenshot === false
        ? { status: 'unavailable' as const, reason: 'screenshot_skipped_by_request' }
        : await withSignal(captureReporterScreenshot(currentPage, options.attachScreenshot, signal), signal, close)
      if (!ephemeral) lastVisualViewport = attachment.status === 'attached' && attachment.image ? viewport : undefined
      const observation: ReporterBrowserObservation = {
        path,
        title: title.slice(0, 160),
        accessibility_snapshot: ariaBody.slice(0, MAX_SNAPSHOT_CHARS),
        snapshot_truncated: ariaBody.length > MAX_SNAPSHOT_CHARS,
        interactive_refs: domData.refs,
        refs_truncated: domData.truncated,
        ...(snapshotDiff ? { snapshot_diff: snapshotDiff } : {}),
        panel_status: panelStatus,
        viewport,
        screenshot: { status: attachment.status, ...(attachment.reason ? { reason: attachment.reason } : {}) },
        page_errors: pageErrors,
        blocked_requests: blockedRequests.slice(),
        console_errors: consoleErrors,
        blocked_console_errors: blockedConsoleErrors,
        delta_telemetry: deltaTelemetry,
      }
      return { observation, ...(attachment.image ? { image: attachment.image } : {}) }
    } catch (error) {
      if (error instanceof ReporterBrowserError || signal.aborted) throw error
      throw new ReporterBrowserError('browser_observation_failed')
    }
  }
  const observe = (signal: AbortSignal, optionsObserve?: { includeScreenshot?: boolean }) =>
    observePage(ensureOpen(signal), signal, optionsObserve)

  const executeSingleAction = async (currentPage: Page, action: ReporterBrowserSingleAction, signal: AbortSignal): Promise<unknown> => {
    if (action.kind === 'snapshot') return undefined
    if (action.kind === 'show_superagent') {
      const dtVisible = await currentPage.locator('#dt-page').isVisible().catch(() => false)
      const panel = currentPage.getByRole('button', { name: 'Superagent', exact: true })
      if (await panel.count() === 1 && await panel.isVisible().catch(() => false)) {
        if (await panel.getAttribute('aria-current') !== 'page') {
          await withSignal(panel.click({ timeout: ACTION_TIMEOUT_MS }), signal, close)
          await withSignal(currentPage.locator('#dt-page').waitFor({ state: 'visible', timeout: NAVIGATION_TIMEOUT_MS }), signal, close)
        }
        return undefined
      }
      if (dtVisible) return undefined
      throw new ReporterBrowserError('browser_action_not_unique')
    }
    if (action.kind === 'set_viewport') {
      await withSignal(currentPage.setViewportSize({ width: action.width, height: action.height }), signal, close)
      await withSignal(currentPage.waitForTimeout(150), signal, close)
      return undefined
    }
    if (action.kind === 'wait') {
      await withSignal(currentPage.waitForTimeout(action.ms), signal, close)
      return undefined
    }
    if (action.kind === 'evaluate') {
      const evaluated = await withSignal(currentPage.evaluate(expr => {
        const value = (0, eval)(expr)
        return typeof value === 'function' ? value() : value
      }, action.expression), signal, close)
      return encodeEvaluateResult(evaluated)
    }
    if (action.kind === 'click_at' || action.kind === 'scroll' || (action.kind === 'hover' && 'x' in action)) {
      const viewport = currentPage.viewportSize()
      const { active } = await isPanelActive(currentPage)
      const bounds = active ? await productClickBounds(currentPage, viewport ?? { width: 0, height: 0 }) : undefined
      if (!viewport || !bounds || !active) throw new ReporterBrowserError('browser_panel_not_active')
      if (action.kind !== 'hover' && (!lastVisualViewport || lastVisualViewport.width !== viewport.width || lastVisualViewport.height !== viewport.height)) {
        throw new ReporterBrowserError('browser_visual_unavailable')
      }
      const point = action.kind === 'scroll'
        ? { x: action.x ?? Math.floor(bounds.x + bounds.width / 2), y: action.y ?? Math.floor(bounds.y + bounds.height / 2) }
        : { x: action.x, y: action.y }
      if (!reporterBrowserPointAllowed(viewport, bounds, point)) throw new ReporterBrowserError('browser_action_invalid')
      if (action.kind === 'click_at') {
        lastVisualViewport = undefined
        await withSignal(currentPage.mouse.click(point.x, point.y, { button: 'left', clickCount: 1, delay: 0 }), signal, close)
      } else if (action.kind === 'hover') {
        await withSignal(currentPage.mouse.move(point.x, point.y), signal, close)
      } else {
        lastVisualViewport = undefined
        await withSignal((async () => { await currentPage.mouse.move(point.x, point.y); await currentPage.mouse.wheel(action.delta_x, action.delta_y) })(), signal, close)
      }
      await withSignal(currentPage.waitForTimeout(150), signal, close)
      return undefined
    }
    if (action.kind === 'press' && !('ref' in action) && !('role' in action)) {
      await withSignal(currentPage.keyboard.press(action.key), signal, close)
      await withSignal(currentPage.waitForTimeout(150), signal, close)
      return undefined
    }
    if (action.kind === 'back') {
      const target = await resolveLocatorTarget(currentPage.locator('#dt-page .dt-page-head').getByRole('button').first())
      await withSignal(target.click({ timeout: ACTION_TIMEOUT_MS }), signal, close)
      await withSignal(currentPage.waitForTimeout(150), signal, close)
      return undefined
    }

    let target: Locator
    if ('ref' in action) target = await requireRefLocator(currentPage, action.ref)
    else target = await resolveLocatorTarget(locatorFor(currentPage, action), action.nth)

    if (action.kind === 'click') await withSignal(target.click({ timeout: ACTION_TIMEOUT_MS }), signal, close)
    else if (action.kind === 'fill') await withSignal(target.fill(action.value, { timeout: ACTION_TIMEOUT_MS }), signal, close)
    else if (action.kind === 'select') await withSignal(target.selectOption(action.value, { timeout: ACTION_TIMEOUT_MS }), signal, close)
    else if (action.kind === 'hover') await withSignal(target.hover({ timeout: ACTION_TIMEOUT_MS }), signal, close)
    else if (action.kind === 'press') {
      await withSignal(target.focus({ timeout: ACTION_TIMEOUT_MS }), signal, close)
      await withSignal(currentPage.keyboard.press(action.key), signal, close)
    }
    await withSignal(currentPage.waitForTimeout(150), signal, close)
    return undefined
  }

  const act = async (input: ReporterBrowserActionInput, signal: AbortSignal) => {
    const currentPage = ensureOpen(signal)
    const parsed = ReporterBrowserActionSchema.safeParse(input)
    if (!parsed.success) throw new ReporterBrowserError('browser_action_invalid')
    const action = parsed.data
    if (action.kind === 'snapshot') return { result: 'completed' as const, ...await observe(signal) }
    try {
      if (action.kind === 'batch') {
        const batchResults: ReporterBrowserBatchStepResult[] = []
        for (const [index, stepAction] of action.actions.entries()) {
          try {
            const evalOut = await executeSingleAction(currentPage, stepAction, signal)
            batchResults.push({ step: index + 1, kind: stepAction.kind, ok: true, ...(evalOut !== undefined ? { evaluate_result: evalOut } : {}) })
          } catch (error) {
            if (signal.aborted) throw error
            const msg = error instanceof ReporterBrowserError ? error.message : 'browser_action_failed'
            batchResults.push({ step: index + 1, kind: stepAction.kind, ok: false, error: msg })
            if (action.stop_on_error) break
          }
        }
        return { result: 'completed' as const, batch_results: batchResults, ...await observe(signal) }
      }
      const evalResult = await executeSingleAction(currentPage, action, signal)
      return {
        result: 'completed' as const,
        ...(evalResult !== undefined ? { evaluate_result: evalResult } : {}),
        ...await observe(signal),
      }
    } catch (error) {
      if (error instanceof ReporterBrowserError || signal.aborted) throw error
      throw new ReporterBrowserError('browser_action_failed')
    }
  }

  const runProbe = async (input: ReporterBrowserProbeInput, signal: AbortSignal) => {
    const currentPage = ensureOpen(signal)
    const parsed = ReporterBrowserProbeSchema.safeParse(input)
    if (!parsed.success) throw new ReporterBrowserError('browser_probe_rejected', '探测参数无效')
    const executeProbe = async (targetPage: Page, ephemeral: boolean) => {
      const probe = await runReporterBrowserProbe({
        page: targetPage,
        expectedOrigin,
        input: parsed.data,
        signal,
        createError: (code, message) => new ReporterBrowserError(code, message),
      })
      const observed = await observePage(targetPage, signal, { includeScreenshot: parsed.data.capture_screenshot, ephemeral })
      return { result: (probe.ok ? 'completed' : 'failed') as 'completed' | 'failed', probe, ...observed }
    }
    if (!parsed.data.fresh_page) return executeProbe(currentPage, false)
    if (!context) throw new ReporterBrowserError('browser_observation_failed')
    const tempPage = await withSignal(context.newPage(), signal, close)
    attachPageGuards(tempPage)
    try {
      try {
        await bootstrapPanel(tempPage, `${expectedOrigin}/`, signal)
      } catch (error) {
        if (error instanceof ReporterBrowserError || signal.aborted) throw error
        throw new ReporterBrowserError('browser_navigation_failed')
      }
      return await executeProbe(tempPage, true)
    } finally {
      await tempPage.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
      await tempPage.close().catch(() => {})
    }
  }

  return { observe, act, runProbe, close }
}
