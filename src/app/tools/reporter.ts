/** Reporter DSH Session 的只读观察、仿真和报告工具。 */
import { z } from 'zod'
import type { LocalReporter } from '../../reporter/local-reporter.ts'
import { ReporterBrowserActionSchema } from '../../reporter/browser.ts'
import { ReporterBrowserProbeSchema } from '../../reporter/browser-probe.ts'
import type { ReporterAutonomousRuns, ReporterSessionContext } from '../../reporter/autonomous.ts'
import { ReporterActionSchema, ReporterFindingSchema } from '../../reporter/protocol.ts'
import { tool, type Tool } from './tool.ts'

const ProbeSchema = z.enum(['state', 'overview', 'sources', 'tickets', 'threads', 'decisions'])
export type ReporterReadOnlyProbe = z.infer<typeof ProbeSchema>

export interface ReporterToolsHost {
  readonly reporter: Pick<LocalReporter, 'simulatorFeedback' | 'submit'>
  readonly runs: Pick<ReporterAutonomousRuns, 'candidate' | 'submitFinding' | 'submitReport' | 'browserDriver'>
  waitForTarget(scenarioId: string, signal: AbortSignal): Promise<void>
  probeReadOnly(probe: z.infer<typeof ProbeSchema>, signal: AbortSignal): Promise<{ probe_id: string; status: number; body: string; json: boolean }>
}

export function reporterTools(host: ReporterToolsHost, sessionId: string, context: ReporterSessionContext): Tool[] {
  const { request, view, scenario_id: scenarioId } = context
  const tools: Tool[] = []

  if (request.permissions.simulation && scenarioId) {
    tools.push(tool({
      name: 'reporter_simulator_feedback',
      description: '按需读取当前运行的仿真场景向你公开的信息、允许的用户身份、已有对话和下一序号。不含隐藏预期结果；场景由当前 Session 固定，不能选择其他场景。',
      schema: z.object({}).strict(),
      execute: async () => {
        const feedback = host.reporter.simulatorFeedback(scenarioId)
        if (!feedback) throw new Error('Reporter scenario is unavailable')
        return { visible: feedback.scenario.visible, actors: feedback.scenario.actors, last_sequence: feedback.last_sequence,
          next_sequence: feedback.last_sequence + 1, conversation: feedback.conversation }
      },
    }))
    tools.push(tool({
      name: 'reporter_simulate_user_action',
      description: '作为目标 ProjectSource 中的一个已授权用户执行一条真实本地仿真动作。每次调用先读取上一条反馈中的 next_sequence；动作经 Runtime/Engine，随后等待 Superagent 的真实处理结果。',
      schema: z.object({
        actor_id: z.string().min(1).max(160),
        sequence: z.number().int().positive(),
        action: ReporterActionSchema,
      }).strict(),
      execute: async (args, signal) => {
        const feedback = host.reporter.simulatorFeedback(scenarioId)
        if (!feedback) throw new Error('Reporter scenario is unavailable')
        if (!feedback.scenario.actors.some(actor => actor.id === args.actor_id)) throw new Error('Reporter actor is not authorized for this ProjectSource')
        const expected = feedback.last_sequence + 1
        if (args.sequence !== expected) throw new Error(`Expected the next Reporter sequence to be ${expected}`)
        const ack = host.reporter.submit({ scenario_id: scenarioId, scenario_version: feedback.scenario.version, sequence: args.sequence,
          idempotency_key: `${view.id}:${args.sequence}`, simulated_at: new Date().toISOString(), actor_id: args.actor_id,
          project_source_id: request.project_source_id, thread_id: feedback.scenario.thread_id, action: args.action })
        await host.waitForTarget(scenarioId, signal)
        const next = host.reporter.simulatorFeedback(scenarioId)
        return { accepted: ack.disposition, duplicate: ack.duplicate, next_sequence: (next?.last_sequence ?? args.sequence) + 1,
          conversation: next?.conversation ?? [] }
      },
    }))
  }

  if (request.permissions.read_only_service) {
    tools.push(tool({
      name: 'reporter_probe_read_only_service',
      description: '读取当前 Superagent 实例的一个固定只读管理接口。不能访问自定义 URL、发送请求体或改变服务状态。',
      schema: z.object({ probe_id: ProbeSchema }).strict(),
      execute: async (args, signal) => host.probeReadOnly(args.probe_id, signal),
    }))
  }

  if (request.permissions.browser) {
    tools.push(tool({
      name: 'reporter_browser_observe',
      description: '打开或观察本地 Superagent 管理页（含顶栏、主区与 Portal 弹窗/提示），返回带 `@ref` 的交互控件列表、无障碍快照、增量 diff、增量 DevTools 遥测（JS 异常原文、控制台错误、同源 API 状态码与错误体、横向溢出/裁切/弹窗焦点告警）和视口截图。只有当前模型路由支持图像且附件已保存时才会附图。',
      schema: z.object({}).strict(),
      execute: async (_args, signal) => (await host.runs.browserDriver(sessionId, signal)).observe(signal),
    }))
    tools.push(tool({
      name: 'reporter_browser_act',
      description: '在本地 Superagent 面板执行单步或最多 15 步的批量 GUI 动作并返回最新观察与增量遥测。支持按 `@ref` 或语义控件执行 click（含 button/tab/switch/checkbox/link）、fill（含 spinbutton）、select、hover、press（含 ArrowLeft/ArrowRight/Tab/Escape 等）、wait、页内 evaluate（JavaScript 表达式或函数）、坐标 click_at/scroll 与 set_viewport。跨页面切换的 batch 中请用语义定位或 wait。不能导航到外站或访问 /orchestrator/reporter/。',
      schema: z.object({ action: ReporterBrowserActionSchema }).strict(),
      execute: async (args, signal) => (await host.runs.browserDriver(sessionId, signal)).act(args.action, signal),
    }))
    tools.push(tool({
      name: 'reporter_browser_run_probe',
      description: '在受限沙盒中运行面向管理页的 Playwright 异步探测脚本（注入同源受控 `page`、`sleep`、`audit`、`log`、`telemetry`），用于一次循环遍历列表多行、所有开关/下拉框、表单校验保存闭环与多视口布局检测；支持 `fresh_page: true` 在当前认证上下文的新隔离页运行以避免前序弹窗/遮罩污染，提供 `audit()` 一键检查视口溢出/控件裁切/Portal 越界/弹窗焦点/无弹窗滚动锁死（`scroll_lock_warning`）、完整 `locator` 查询与状态检查（`all`/`isChecked`/`getByTitle`/`evaluate` 等）、`page.waitForResponse`、`page.unroute()`，以及 `page.route` 支持 glob/`RegExp`/函数与双风格回调（声明式 `{ method, pathname }` 或 Playwright 原生 `route.request().method()` + `route.fulfill()`）对 `/orchestrator/api/*` 注入延迟和 400/500 故障；脚本运行期报错时仍保留已采集日志与遥测。严禁访问宿主机对象或外站。',
      schema: ReporterBrowserProbeSchema,
      execute: async (args, signal) => (await host.runs.browserDriver(sessionId, signal)).runProbe(args, signal),
    }))
  }

  tools.push(tool({
    name: 'reporter_candidate',
    description: '把尚未确认的调查疑点，或缺少同项目源码/需要运行命令等真实执行依赖，作为协作请求即时 relay 给 Orchestrator。执行请求要说明目的和希望 Worker 返回的实际结果。成功后返回稳定 candidate_id 和 investigating 状态；你必须继续在当前 Reporter Session 做所有仍可行的调查，不能因已 relay 就等待用户、要求用户重发、改查无关方向或结束审查。它不是最终问题、Trigger、用户授权或工单；只有确认问题后才能调用 reporter_submit_finding。Orchestrator 可基于原始人类 Trigger 用现有路由创建有明确目的的真实 Worker 任务，并通过现有回信返回 Worker 结果；不能把 Worker 目录说成已直接挂载给你。',
    schema: z.object({ text: z.string().trim().min(1).max(8_000) }).strict(),
    execute: async args => ({ forwarded: true, run_id: view.id, ...host.runs.candidate(sessionId, args.text) }),
  }))
  tools.push(tool({
    name: 'reporter_submit_finding',
    description: '提交一个已经确认的问题，让它作为 Reporter observation 进入目标 ProjectSource 的正常 Runtime/Engine/Policy/Eval/Decision/Ticket 链路。只有证据和影响已经明确时才能调用；不要提交不确定、可能或待验证的问题。相同 finding_id 可安全重试，不同内容会被拒绝。',
    schema: ReporterFindingSchema,
    execute: async args => host.runs.submitFinding(sessionId, args),
  }))
  tools.push(tool({
    name: 'reporter_submit_report',
    description: '提交一段简短摘要和自由文本完整报告到 Superagent 页面，并将报告本地转交给 Orchestrator。报告不需要 JSON，也没有固定模板。',
    schema: z.object({ summary: z.string().trim().min(1).max(4_000), full_report: z.string().trim().min(1).max(50_000) }).strict(),
    execute: async args => {
      await host.runs.submitReport(sessionId, args.summary, args.full_report)
      return { recorded: true, run_id: view.id }
    },
  }))

  return tools
}
