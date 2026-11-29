import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { renderSessionToolOutput } from '../src/app/sessions.ts'
import { ReporterBrowserActionSchema, ReporterBrowserError, captureReporterScreenshot, createReporterBrowserDriver,
  reporterBrowserOrigin, reporterBrowserPath, reporterBrowserPointAllowed, reporterBrowserRequestAllowed } from '../src/reporter/browser.ts'
import { ReporterBrowserProbeSchema, runReporterBrowserProbe, validateReporterProbeScript } from '../src/reporter/browser-probe.ts'

const origin = 'http://127.0.0.1:3082'
const rpc = (method: string, args?: unknown) => ({ type: 'client-request', method, rpcId: 'test-id', payload: args === undefined ? {} : { args } })

describe('Reporter browser boundary', () => {
  it('accepts semantic, ref, batch, evaluate, and screenshot-coordinate UI actions while rejecting selectors or external navigation', () => {
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'snapshot' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click', role: 'tab', name: '来源' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click', role: 'switch', name: '样式修复' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click', ref: 'e12' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'fill', role: 'spinbutton', name: '最大并发数', value: '99' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'select', ref: 'e5', value: 'explicit' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'hover', role: 'button', name: '执行器说明' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'press', ref: 'e2', key: 'ArrowRight' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'press', key: 'Escape' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'wait', ms: 400 }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'evaluate', expression: 'document.documentElement.scrollWidth' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({
      kind: 'batch',
      actions: [{ kind: 'click', role: 'tab', name: '设置' }, { kind: 'wait', ms: 100 }],
    }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click_at', x: 20, y: 30 }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'scroll', x: 20, y: 30, delta_y: 240 }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'set_viewport', width: 375, height: 812 }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'show_superagent' }).success).toBe(true)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click', ref: 'bad' }).success).toBe(false)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click', role: 'button', name: '提交', selector: 'body' }).success).toBe(false)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'navigate', url: 'https://example.com' }).success).toBe(false)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'click_at', x: -1, y: 30 }).success).toBe(false)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'scroll', x: 20, delta_y: 240 }).success).toBe(false)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'fill', role: 'textbox', name: '查询', value: 'x'.repeat(2_001) }).success).toBe(false)
    expect(ReporterBrowserActionSchema.safeParse({ kind: 'batch', actions: [] }).success).toBe(false)
  })

  it('validates probe schema and rejects host-escape patterns in probe scripts', () => {
    expect(ReporterBrowserProbeSchema.safeParse({ script: 'return await page.title()' }).success).toBe(true)
    expect(ReporterBrowserProbeSchema.safeParse({ script: '' }).success).toBe(false)
    expect(ReporterBrowserProbeSchema.safeParse({ script: 'return 1', timeout_ms: 60_000 }).success).toBe(false)
    expect(() => validateReporterProbeScript('return process.env')).toThrow()
    expect(() => validateReporterProbeScript('const fs = require("node:fs")')).toThrow()
    expect(() => validateReporterProbeScript('return import("node:fs")')).toThrow()
    expect(() => validateReporterProbeScript('return ({}).__proto__')).toThrow()
    expect(() => validateReporterProbeScript('return globalThis')).toThrow()
    expect(() => validateReporterProbeScript('const x = await page.title(); return x')).not.toThrow()
  })

  it('keeps coordinate clicks inside the current viewport and visible product panel', () => {
    const viewport = { width: 800, height: 600 }, panel = { x: 120, y: 40, width: 640, height: 520 }
    expect(reporterBrowserPointAllowed(viewport, panel, { x: 120, y: 40 })).toBe(true)
    expect(reporterBrowserPointAllowed(viewport, panel, { x: 759, y: 559 })).toBe(true)
    expect(reporterBrowserPointAllowed(viewport, panel, { x: 119, y: 40 })).toBe(false)
    expect(reporterBrowserPointAllowed(viewport, panel, { x: 760, y: 559 })).toBe(false)
    expect(reporterBrowserPointAllowed(viewport, panel, { x: 800, y: 40 })).toBe(false)
    expect(reporterBrowserPointAllowed(viewport, panel, { x: 120.5, y: 40 })).toBe(false)
  })

  it('saves a viewport PNG through the supplied DSH attachment capability', async () => {
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
    const image = { attachmentId: 'reporter-image', mediaType: 'image/png', bytes: png.length, width: 1, height: 1 } as unknown as ImageAttachmentRef
    const screenshot = vi.fn(async (options: unknown) => {
      expect(options).toEqual({ type: 'png', fullPage: false, animations: 'disabled', caret: 'hide' })
      return png
    })
    const attach = vi.fn(async (data: Uint8Array) => {
      expect(Buffer.from(data)).toEqual(png)
      return { status: 'attached' as const, image }
    })
    const result = await captureReporterScreenshot({ screenshot }, attach, new AbortController().signal)
    expect(result).toEqual({ status: 'attached', image })
    expect(screenshot).toHaveBeenCalledOnce()
    expect(attach).toHaveBeenCalledOnce()

    expect(await captureReporterScreenshot({ screenshot }, undefined, new AbortController().signal))
      .toEqual({ status: 'unavailable', reason: 'dsh_attachment_service_unavailable' })

    const blocks = renderSessionToolOutput({ observation: { screenshot: { status: result.status } }, image })
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ type: 'text' })
    const textBlock = blocks.find(block => block.type === 'text')
    expect(textBlock).toBeDefined()
    if (!textBlock || textBlock.type !== 'text') throw new Error('DSH text tool output is missing')
    expect(textBlock.text).not.toContain(image.attachmentId)
    expect(blocks[1]).toEqual({ type: 'image', attachment: image })
  })

  it('reports screenshot capture errors and propagates cancellation', async () => {
    await expect(captureReporterScreenshot({ screenshot: vi.fn().mockRejectedValue(new Error('capture failed')) },
      async () => ({ status: 'unavailable' }), new AbortController().signal)).rejects.toMatchObject({ code: 'browser_screenshot_failed' })
    const controller = new AbortController()
    controller.abort(new DOMException('cancelled', 'AbortError'))
    const screenshot = vi.fn(async () => Buffer.from('png'))
    await expect(captureReporterScreenshot({ screenshot }, async () => ({ status: 'attached' }), controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(screenshot).not.toHaveBeenCalled()
  })

  it('requires a concrete loopback origin and returns only the clean page path', () => {
    expect(reporterBrowserOrigin(origin)).toBe(origin)
    expect(reporterBrowserOrigin('https://localhost:3082')).toBe('https://localhost:3082')
    expect(reporterBrowserOrigin('http://[::1]:3082')).toBe('http://[::1]:3082')
    expect(() => reporterBrowserOrigin('https://example.com')).toThrowError(ReporterBrowserError)
    expect(() => reporterBrowserOrigin('http://127.0.0.1:3082/admin')).toThrowError(ReporterBrowserError)
    expect(reporterBrowserPath(`${origin}/?token=private#secret`, origin)).toBe('/')
    expect(() => reporterBrowserPath('https://example.com/?token=private', origin)).toThrow('browser_origin_changed')
  })

  it('allows same-origin app API writes by default while strictly blocking external, Reporter-capability, and unknown DSH RPC traffic', () => {
    expect(reporterBrowserRequestAllowed({ url: `${origin}/assets/client.js`, method: 'GET', resourceType: 'script' }, origin)).toBe(true)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/orchestrator/api/overview`, method: 'GET', resourceType: 'fetch' }, origin)).toBe(true)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/orchestrator/api/settings/executor`, method: 'PUT', resourceType: 'fetch' }, origin)).toBe(true)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/orchestrator/api/tickets/t1/stop`, method: 'POST', resourceType: 'fetch' }, origin)).toBe(true)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/orchestrator/api/settings`, method: 'POST', resourceType: 'fetch' },
      origin, { allowAppWrites: false })).toBe(false)
    expect(reporterBrowserRequestAllowed({ url: 'https://example.com/', method: 'GET', resourceType: 'document' }, origin)).toBe(false)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/outside`, method: 'GET', resourceType: 'document' }, origin)).toBe(false)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/orchestrator/reporter/runs`, method: 'GET', resourceType: 'fetch' }, origin)).toBe(false)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/orchestrator/reporter/runs`, method: 'POST', resourceType: 'fetch' }, origin)).toBe(false)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/api/session/prompt`, method: 'POST', resourceType: 'fetch',
      body: rpc('session/prompt') }, origin)).toBe(false)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/api/session/list`, method: 'POST', resourceType: 'fetch',
      body: rpc('session/list') }, origin)).toBe(true)
    expect(reporterBrowserRequestAllowed({ url: `${origin}/api/session/list`, method: 'POST', resourceType: 'fetch',
      body: rpc('session/prompt') }, origin)).toBe(false)
  })

  it('allows only the exact DSH preview acknowledgement needed to open a new browser context', () => {
    const exact = rpc('settings/mutate', { ns: 'ui-settings-general', expectedRevision: 0,
      ops: [{ op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' }] })
    expect(reporterBrowserRequestAllowed({ url: `${origin}/api/settings/mutate`, method: 'POST', resourceType: 'fetch', body: exact }, origin)).toBe(true)
    const wrongValue = rpc('settings/mutate', { ns: 'ui-settings-general', expectedRevision: 0,
      ops: [{ op: 'set', path: ['welcomeNoticeVersion'], value: 'other' }] })
    expect(reporterBrowserRequestAllowed({ url: `${origin}/api/settings/mutate`, method: 'POST', resourceType: 'fetch', body: wrongValue }, origin)).toBe(false)
    const secondField = rpc('settings/mutate', { ns: 'ui-settings-general', expectedRevision: 0,
      ops: [{ op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1' }, { op: 'set', path: ['other'], value: true }] })
    expect(reporterBrowserRequestAllowed({ url: `${origin}/api/settings/mutate`, method: 'POST', resourceType: 'fetch', body: secondField }, origin)).toBe(false)
  })
})

describe('Reporter browser GUI', () => {
  it.runIf(process.env.DSH_REPORTER_BROWSER_E2E === '1')('captures full-container refs, portals, delta telemetry, narrow viewports, batch, evaluate, and sandboxed probes', async () => {
    let server: Server | undefined
    let driver: Awaited<ReturnType<typeof createReporterBrowserDriver>> | undefined
    const html = `<!doctype html><html><head><title>Superagent</title><style>
      body { margin: 0; font: 16px sans-serif; }
      .sidebar { position: fixed; left: 0; top: 0; width: 100px; height: 100%; }
      .dt-page { margin-left: 110px; padding: 12px; }
      .dt-head { display: flex; gap: 12px; margin-bottom: 10px; }
      #dt-page { width: 700px; min-height: 400px; background: white; }
      .dt-ticket-row { min-width: 560px; }
      .dt-tooltip { position: fixed; width: 320px; left: 1180px; top: 40px; background: #111; color: #fff; }
      @media (max-width: 600px) { .sidebar { display: none; } .dt-page { margin-left: 0; } }
    </style></head><body>
      <aside class="sidebar"><button id="superagent" aria-current="page">Superagent</button></aside>
      <div class="dt-page">
        <header class="dt-head">
          <div class="dt-search"><button id="click-target">Run visible action</button></div>
          <button id="open-glossary">术语说明</button>
        </header>
        <div class="dt-tabs" role="tablist">
          <button role="tab" aria-selected="true" id="tab-overview">Overview</button>
          <button role="tab" aria-selected="false" id="tab-settings">Settings</button>
        </div>
        <main id="dt-page">
          <div class="dt-ticket-row">
            <button class="stop-btn">停止</button>
            <button class="stop-btn">停止</button>
          </div>
          <button role="switch" aria-label="样式修复" aria-checked="true" id="broken-switch">样式修复</button>
          <select aria-label="策略" id="policy-select"><option value="ignore">忽略</option><option value="explicit">明确</option></select>
          <input type="number" aria-label="最大并发数" id="max-workers" value="3" />
          <button id="save-exec">保存</button>
          <button id="help-btn">执行器说明</button>
          <button id="leave-panel">Open Reporter Session</button>
          <div id="page-state">Before click</div>
        </main>
      </div>
      <div id="portal-root"></div>
      <script>
        document.querySelector('#click-target').addEventListener('click', () => { document.querySelector('#page-state').textContent = 'After coordinate click' })
        document.querySelector('#open-glossary').addEventListener('click', () => {
          document.querySelector('#portal-root').innerHTML = '<div class="dt-modal-root"><div role="dialog" aria-label="术语说明"><button id="close-modal">关闭</button></div></div>'
        })
        document.querySelector('#broken-switch').addEventListener('click', () => { const missing = undefined; void missing.enabled })
        document.querySelector('#save-exec').addEventListener('click', async () => {
          const val = Number(document.querySelector('#max-workers').value)
          await fetch('/orchestrator/api/settings/executor', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ maxWorkers: val }) })
        })
        document.querySelector('#help-btn').addEventListener('mouseenter', () => {
          document.querySelector('#portal-root').innerHTML = '<span role="tooltip" class="dt-tooltip">溢出提示</span>'
        })
        document.querySelector('#leave-panel').addEventListener('click', () => {
          document.querySelector('#dt-page').hidden = true; document.querySelector('#superagent').removeAttribute('aria-current'); document.title = 'DSH Session'
        })
        document.querySelector('#superagent').addEventListener('click', () => {
          document.querySelector('#dt-page').hidden = false; document.querySelector('#superagent').setAttribute('aria-current', 'page'); document.title = 'Superagent'
        })
        document.querySelector('#tab-overview').addEventListener('keydown', e => {
          if (e.key === 'ArrowRight') document.querySelector('#page-state').textContent = 'ArrowRight handled'
        })
      </script></body></html>`
    await new Promise<void>(resolve => {
      const httpServer = createServer((request, response) => {
        if (request.url === '/orchestrator/api/settings/executor' && request.method === 'PUT') {
          response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ error: 'out of range' }))
          return
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(html)
      })
      server = httpServer.listen(0, '127.0.0.1', resolve)
    })
    const activeServer = server!
    const address = activeServer.address() as AddressInfo
    const origin = `http://127.0.0.1:${address.port}`
    const attachments: { bytes: Uint8Array; image: object }[] = []
    const attachScreenshot = async (bytes: Uint8Array) => {
      const image = { attachmentId: `image-${attachments.length}`, mediaType: 'image/png', bytes: bytes.byteLength, width: 1365, height: 900 } as unknown as ImageAttachmentRef
      attachments.push({ bytes: Uint8Array.from(bytes), image })
      return { status: 'attached' as const, image }
    }
    const executablePath = process.env.DSH_REPORTER_BROWSER_EXECUTABLE_PATH
    try {
      driver = await createReporterBrowserDriver({
        expectedOrigin: origin,
        getAuthenticatedUrl: () => `${origin}/?token=private`,
        attachScreenshot,
        launchBrowser: () => chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) }),
      })

      const first = await driver.observe(new AbortController().signal)
      expect(first.observation).toMatchObject({ path: '/', panel_status: 'active', screenshot: { status: 'attached' } })
      expect(first.observation.interactive_refs.some(ref => ref.region === 'header' && ref.label === '术语说明')).toBe(true)

      // Opens Portal modal from .dt-head and surfaces modal_focus_warning in delta_telemetry
      const modalOpened = await driver.act({ kind: 'click', role: 'button', name: '术语说明' }, new AbortController().signal)
      expect(modalOpened.observation.interactive_refs.some(ref => ref.region === 'portal' && ref.label === '关闭')).toBe(true)
      expect(modalOpened.observation.delta_telemetry.layout_alerts.modal_focus_warning?.active_tag).toBeDefined()

      // Switch error + spinbutton + API 400 telemetry
      const switchErr = await driver.act({ kind: 'click', role: 'switch', name: '样式修复' }, new AbortController().signal)
      expect(switchErr.observation.delta_telemetry.new_page_errors[0]?.message).toContain('enabled')

      const batchSave = await driver.act({
        kind: 'batch',
        actions: [
          { kind: 'fill', role: 'spinbutton', name: '最大并发数', value: '99' },
          { kind: 'click', role: 'button', name: '保存' },
          { kind: 'select', name: '策略', value: 'explicit' },
          { kind: 'press', role: 'tab', name: 'Overview', key: 'ArrowRight' },
          { kind: 'evaluate', expression: 'document.querySelector("#policy-select").value' },
        ],
      }, new AbortController().signal)
      expect(batchSave.batch_results?.every(step => step.ok)).toBe(true)
      expect(batchSave.batch_results?.at(-1)?.evaluate_result).toBe('explicit')
      expect(batchSave.observation.accessibility_snapshot).toContain('ArrowRight handled')
      expect(batchSave.observation.delta_telemetry.new_network).toEqual([
        expect.objectContaining({ method: 'PUT', path: '/orchestrator/api/settings/executor', status: 400, error_body: expect.stringContaining('out of range') }),
      ])

      // Hover tooltip clipped outside viewport
      const hovered = await driver.act({ kind: 'hover', role: 'button', name: '执行器说明' }, new AbortController().signal)
      expect(hovered.observation.delta_telemetry.layout_alerts.clipped_portals.length).toBeGreaterThan(0)

      // Narrow viewport keeps panel_status active even when desktop sidebar hides and detects horizontal overflow
      const resized = await driver.act({ kind: 'set_viewport', width: 375, height: 812 }, new AbortController().signal)
      expect(resized.observation.panel_status).toBe('active')
      expect(resized.observation.delta_telemetry.layout_alerts.horizontal_overflow).toMatchObject({ clientWidth: 375 })

      // Restores viewport and runs sandboxed Playwright probe with RegExp route/unroute, waitForResponse, scroll_lock_warning, and rich helpers
      await driver.act({ kind: 'set_viewport', width: 1365, height: 900 }, new AbortController().signal)
      const probeOut = await driver.runProbe({
        script: `
          await page.route(/\\/orchestrator\\/api\\/settings\\/executor/, async route => {
            if (route.request().method() === 'PUT') {
              await route.fulfill({ status: 500, body: { error: 'injected-500' } })
              return
            }
            await route.continue()
          })
          const stopAll = await page.locator('.stop-btn').all()
          const switchChecked = await page.getByRole('switch', { name: '样式修复' }).isChecked()
          const selectTag = await page.locator('#policy-select').evaluate(el => el.tagName)
          const auditReport = await audit()
          const noOptBtnCount = await page.getByRole('button').count()
          const regexBtnCount = await page.getByRole('button', { name: /保存|执行器说明/ }).count()
          const [res500] = await Promise.all([
            page.waitForResponse(/\\/orchestrator\\/api\\/settings\\/executor/),
            page.getByRole('button', { name: '保存' }).click(),
          ])
          await page.unroute(/\\/orchestrator\\/api\\/settings\\/executor/)
          const [res400] = await Promise.all([
            page.waitForResponse(res => res.pathname === '/orchestrator/api/settings/executor' && res.status === 400),
            page.getByRole('button', { name: '保存' }).click(),
          ])
          await page.evaluate(() => { document.body.style.overflow = 'hidden' })
          const lockAudit = await audit()
          await page.evaluate(() => { document.body.style.overflow = '' })
          return {
            stopCount: stopAll.length,
            switchChecked,
            selectTag,
            noOptBtnCount,
            regexBtnCount,
            auditOverflow: auditReport.horizontal_overflow,
            res500Status: res500.status,
            res400Json: res400.json,
            scrollLocked: Boolean(lockAudit.scroll_lock_warning),
          }
        `,
        timeout_ms: 10_000,
        capture_screenshot: false,
      }, new AbortController().signal)
      expect(probeOut.result).toBe('completed')
      expect(probeOut.probe.ok).toBe(true)
      expect(probeOut.probe.result).toEqual({
        stopCount: 2,
        switchChecked: true,
        selectTag: 'SELECT',
        noOptBtnCount: 8,
        regexBtnCount: 2,
        auditOverflow: false,
        res500Status: 500,
        res400Json: { error: 'out of range' },
        scrollLocked: true,
      })
      expect(probeOut.probe.network).toEqual([
        expect.objectContaining({ method: 'PUT', status: 500, error_body: expect.stringContaining('injected-500') }),
        expect.objectContaining({ method: 'PUT', status: 400, error_body: expect.stringContaining('out of range') }),
      ])

      // Main page observe surfaces scroll_lock_warning when no modal is open but body overflow stays hidden
      const lockedObserve = await driver.act({ kind: 'evaluate', expression: 'document.body.style.overflow = "hidden"' }, new AbortController().signal)
      expect(lockedObserve.observation.delta_telemetry.layout_alerts.scroll_lock_warning?.body_overflow).toBe('hidden')
      const unlockedObserve = await driver.act({ kind: 'evaluate', expression: 'document.body.style.overflow = ""' }, new AbortController().signal)
      expect(unlockedObserve.observation.delta_telemetry.layout_alerts.scroll_lock_warning).toBeNull()

      // fresh_page runs in a clean isolated tab unaffected by the main page's open modal, without resetting main page state
      await driver.act({ kind: 'click', role: 'button', name: '术语说明' }, new AbortController().signal)
      const isolatedProbe = await driver.runProbe({
        fresh_page: true,
        capture_screenshot: false,
        script: 'return { dialogs: await page.getByRole("dialog").count(), tabs: await page.getByRole("tab").count() }',
      }, new AbortController().signal)
      expect(isolatedProbe.probe.result).toEqual({ dialogs: 0, tabs: 2 })
      const mainStillModal = await driver.observe(new AbortController().signal)
      expect(mainStillModal.observation.interactive_refs.some(ref => ref.region === 'portal' && ref.label === '关闭')).toBe(true)

      // Runtime failure preserves partial logs and page errors instead of dropping them
      const failedProbe = await driver.runProbe({
        fresh_page: true,
        capture_screenshot: false,
        script: 'log("before-boom"); await page.getByRole("switch", { name: "样式修复" }).click(); await sleep(50); throw new Error("boom-after-switch")',
      }, new AbortController().signal)
      expect(failedProbe.result).toBe('failed')
      expect(failedProbe.probe.ok).toBe(false)
      expect(failedProbe.probe.error).toContain('boom-after-switch')
      expect(failedProbe.probe.logs).toEqual(['before-boom'])
      expect(failedProbe.probe.page_errors[0]?.message).toContain('enabled')

      // Route injected inside probe is cleaned up after probe exits (real server returns 400 again)
      const afterProbe = await driver.act({ kind: 'click', role: 'button', name: '保存' }, new AbortController().signal)
      expect(afterProbe.observation.delta_telemetry.new_network).toEqual([
        expect.objectContaining({ status: 400 }),
      ])

      // Delayed route racing with unroute and fresh_page teardown does not emit unhandledRejection or break main page
      const unhandledRejections: unknown[] = []
      const onRejection = (reason: unknown) => { unhandledRejections.push(reason) }
      process.on('unhandledRejection', onRejection)
      try {
        const raceProbe = await driver.runProbe({
          fresh_page: true,
          capture_screenshot: false,
          script: `
            await page.route('/orchestrator/api/**', () => ({ action: 'delay', ms: 1500 }))
            await page.evaluate(() => {
              void fetch('/orchestrator/api/settings/executor', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {})
              void fetch('/orchestrator/api/settings/executor', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {})
            })
            await sleep(50)
            await page.unroute('/orchestrator/api/**')
            return { ok: true }
          `,
          timeout_ms: 10_000,
        }, new AbortController().signal)
        expect(raceProbe.result).toBe('completed')
        expect(raceProbe.probe.ok).toBe(true)
        await new Promise(resolve => setTimeout(resolve, 200))
        expect(unhandledRejections).toEqual([])
      } finally {
        process.off('unhandledRejection', onRejection)
      }

      const inactive = await driver.act({ kind: 'click', role: 'button', name: 'Open Reporter Session' }, new AbortController().signal)
      expect(inactive.observation.panel_status).toBe('inactive')
      const restored = await driver.act({ kind: 'show_superagent' }, new AbortController().signal)
      expect(restored.observation.panel_status).toBe('active')
    } finally {
      await driver?.close()
      await new Promise<void>((resolve, reject) => activeServer.close(error => error ? reject(error) : resolve()))
    }
  }, 20_000)

  it('rejects sandbox escape probes at runtime through createReporterBrowserDriver', async () => {
    const out = runReporterBrowserProbe({
      page: {} as never,
      expectedOrigin: origin,
      input: { script: 'return process.env', timeout_ms: 5_000, capture_screenshot: true, fresh_page: false },
      signal: new AbortController().signal,
      createError: (code, msg) => new ReporterBrowserError(code, msg),
    })
    await expect(out).rejects.toMatchObject({ code: 'browser_probe_rejected' })
  })
})
