/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, UserError, key, reasonText, latestReport, liveTicket, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { gitlabMergeRequestEndNotices } from '../sources/gitlab-pull.ts'
import { createLocalReporter, type LocalReporter } from '../reporter/local-reporter.ts'
import { reporterTriggerId, type ReporterRuntimeSnapshot } from '../reporter/protocol.ts'
import { ReporterAutonomousRunError, ReporterAutonomousRuns, type ReporterAutonomousHost, type ReporterAutonomousRunStartRequest } from '../reporter/autonomous.ts'
import { createReporterBrowserDriver, ReporterBrowserError, type ReporterScreenshotAttacher } from '../reporter/browser.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { bindFeishuProject as bindFeishuProjectTrigger, feishuSettings } from '../sources/feishu.ts'
import { isFeishuSourceId } from '../core/index.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { projectOrchestratorSessionId, projectOrchestratorTitle, Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { reporterTools, type ReporterReadOnlyProbe } from './tools/reporter.ts'
import type { TriggerContext } from '../sources/kind.ts'
import { ticketProjectId, threadProjectId, triggerProjectId, type ProjectScopeHost } from './project-scope.ts'
import { attributeLegacyFeishuTriggers } from './project-migration.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/** 仅用于生成一次性浏览器登录 URL 的最小 DSH Host Connection 接口。 */
export interface ReporterBrowserConnection { authenticatedUrl(baseUrl: string): string }

/** Only attach a screenshot when DSH confirms that this Session's exact model route accepts images. */
export function reporterScreenshotAttacher(agent: Agent): ReporterScreenshotAttacher {
  return async (data, signal) => {
    const attachments = agent.ctx.get('attachments')
    if (!attachments) return { status: 'unavailable', reason: 'dsh_attachment_service_unavailable' }
    const route = agent.session.requestHeader()?.config
    const provider = route?.provider ?? agent.options.provider
    const model = route?.model ?? agent.options.model
    const llm = agent.ctx.get('llm')
    if (!llm || !provider || !model) return { status: 'unknown', reason: 'model_route_unresolved' }
    let info: Awaited<ReturnType<typeof llm.resolveModelInfo>>
    try { info = await llm.resolveModelInfo(provider, model, signal) }
    catch {
      signal.throwIfAborted()
      return { status: 'unknown', reason: 'model_image_capability_lookup_failed' }
    }
    if (!info.inputModalities) return { status: 'unknown', reason: 'model_image_capability_unknown' }
    if (!info.inputModalities.includes('image')) return { status: 'unsupported', reason: 'model_does_not_accept_images' }
    if (data.byteLength > Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)) {
      return { status: 'too_large', reason: 'screenshot_exceeds_attachment_limit' }
    }
    try {
      const image = await attachments.saveImage({ data, mediaType: 'image/png', name: `reporter-${randomUUID()}.png` })
      signal.throwIfAborted()
      return { status: 'attached', image }
    } catch {
      signal.throwIfAborted()
      return { status: 'attachment_failed', reason: 'dsh_image_attachment_failed' }
    }
  }
}

/** 启动时不要求浏览器认证服务；只有调用浏览器模式时才检查，并返回稳定错误码。 */
export function createRuntimeReporterBrowserFactory(webServer: { host: string; port: number; protocol: string; getOrigin?: () => string },
  getConnection: () => ReporterBrowserConnection | undefined, getAgent?: (sessionId: string) => Agent | undefined): NonNullable<ReporterAutonomousHost['browser']> {
  return { create: async (sessionId, signal) => {
    const connection = getConnection()
    if (!connection || typeof connection.authenticatedUrl !== 'function') throw new ReporterBrowserError('browser_unavailable')
    const agent = getAgent?.(sessionId)
    if (!agent) throw new ReporterBrowserError('browser_unavailable')
    const origin = webServer.getOrigin?.() ?? `${webServer.protocol}//${webServer.host}:${webServer.port}`
    return createReporterBrowserDriver({ expectedOrigin: origin, getAuthenticatedUrl: () => connection.authenticatedUrl(origin),
      attachScreenshot: reporterScreenshotAttacher(agent), signal })
  } }
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly reporter?: LocalReporter
  readonly reporterRuns?: ReporterAutonomousRuns
  private reporterConnection?: ReporterBrowserConnection
  private readonly reporterToken?: string
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  /** Live child-session ancestry from DSH's public SessionHeader, used to scope Reporter target-wait errors. */
  private readonly reporterSessionParents = new Map<string, string>()
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    this.disposers.push(ctx.on('agent/created', ({ agent }) => {
      const parent = agent.session.header.parentSession
      if (parent) this.reporterSessionParents.set(agent.id, parent)
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      if (!this.closing()) this.reporterRuns?.sessionFailed(agent.id, error)
    }))
    this.disposers.push(ctx.on('agent/disposed', ({ agent }) => {
      let current: string | undefined = agent.id
      while (current) {
        const parent = this.reporterSessionParents.get(current)
        if ([...this.reporterSessionParents.values()].includes(current)) break
        this.reporterSessionParents.delete(current)
        current = parent
      }
    }))
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && Object.keys(setup.deployment.feishuBots ?? (setup.deployment.feishu ? { feishu: setup.deployment.feishu } : {})).length > 0
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu,
        () => Object.entries(store.settings().sources).some(([id, source]) => (source.kind ?? id) === 'gitlab' && source.enabled))
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => Promise.all(this.settings.syncable()
          .filter(id => this.sources.kind(id)?.kind === kind.kind).map(id => this.settings.sync(id))))
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const projectSources = () => {
        const settings = store.settings(), deployment = setup.configured() ? setup.deployment : undefined
        return Object.entries(settings.sources).flatMap(([id, source]) => {
          const provider = source.kind ?? id
          if (provider !== 'github' && provider !== 'gitlab') return []
          const resolved = deployment?.projects?.[id]
          const legacy = !deployment?.projects && id === 'github' && !!deployment?.repository
          const repository = resolved?.project ?? (typeof source.config.repository === 'string' ? source.config.repository : '')
          const host = resolved?.host ?? (typeof source.config.host === 'string' ? source.config.host : provider === 'github' ? 'github.com' : undefined)
          return [{ id, enabled: source.enabled, ready: !!resolved || legacy, repository, ...(host ? { host } : {}) }]
        })
      }
      const projectIds = () => projectSources().filter(project => project.enabled && project.ready).map(project => project.id)
      // Keep project Session identity discoverable while disabled or unready so an old Session stays restricted.
      // Creation and message delivery still require `projectIds()` (enabled and ready).
      const projectIdForSession = (sessionId: string) => projectSources().find(project => projectOrchestratorSessionId(project.id) === sessionId)?.id
      const projectScope: ProjectScopeHost = { get deployment() { return setup.configured() ? setup.deployment : undefined }, store }
      const projectForTriggerId = (id: string): string | undefined => {
        const trigger = store.triggers.get(id)
        return triggerProjectId(projectScope.deployment, trigger, store)
      }
      const projectForTicketId = (id: string): string | undefined => {
        return ticketProjectId(projectScope, store.tickets.get(id))
      }
      const projectForThreadKey = (threadKey: string): string | undefined => {
        return threadProjectId(projectScope, store.threads.get(threadKey))
      }
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: (id = 'feishu') => feishuSettings(sources, id).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId, stateDir: machine.stateDir,
        projectIds, projectSources, projectIdForSession, projectForTrigger: projectForTriggerId, projectForTicket: projectForTicketId,
        projectForThread: projectForThreadKey, projectForReporter: runId => this.reporterRuns?.get(runId)?.project_source_id,
        lifetime: this.lifetime,
        closing: () => this.closing(), environment,
        reporter: sessionId => this.reporterRuns?.contextForSession(sessionId),
        tools: (agent, ticket, reporterContext, projectId) => reporterContext && this.reporter && this.reporterRuns
          ? reporterTools({ reporter: this.reporter, runs: this.reporterRuns,
            waitForTarget: (scenarioId, signal) => this.waitForReporterTarget(scenarioId, signal),
            probeReadOnly: (probe, signal) => this.probeReporterReadOnly(probe, signal) }, agent.id, reporterContext)
          : ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent, projectId) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        projectForTrigger: trigger => triggerProjectId(projectScope.deployment, trigger, store),
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => this.reporterThreadContext(trigger) ?? sources.threadContext(trigger),
        deliver: async (id, text, projectId) => {
          if (!projectId) throw new Error('Candidate has no verifiable ProjectSource; refusing global-session delivery')
          const project = projectSources().find(item => item.id === projectId)
          const label = project?.host && project.host !== 'github.com' ? `${project.host}/${project.repository}` : project?.repository ?? projectId
          await sessions.ensureProjectOrchestrator(projectId, machine.stateDir, projectOrchestratorTitle(label))
          await sessions.prompt(projectOrchestratorSessionId(projectId), id, text, 'steer')
        }, candidateCard: (candidate, projectId) => candidateCard(links, candidate, projectId) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        capture: message => this.reporter?.capture(message) ?? false })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          if (this.reporter) store.afterCommit(() => this.reporter?.observe(event))
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) {
            const eventProject = event.type === 'ticket.ended' ? projectForTicketId(event.data.ticketId)
              : event.type === 'trigger.requeued' ? projectForTriggerId(event.data.triggerId)
                : event.type === 'thread.unsubscribed' && event.data.ticketId ? projectForTicketId(event.data.ticketId)
                  : event.type === 'thread.unsubscribed' ? projectForThreadKey(event.data.threadKey) : undefined
            sessions.notify(...notice, eventProject ?? '__unresolved__')
          }
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followedTrigger = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
            ? event.data.triggerId : undefined
          const followup = followedTrigger ? followupNotice(store, sources, followedTrigger) : undefined
          if (followup && followedTrigger) sessions.relay(followup.id, followup.text, projectForTriggerId(followedTrigger) ?? '__unresolved__')
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            const follow = ended.follows?.filter(item => item.closed).sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
            const id = follow?.thread.split(':')[0] ?? sourceTrigger(this, ended)?.source ?? 'github'
            const project = setup.deployment.projects?.[id]
            if (project?.provider === 'gitlab') {
              for (const message of gitlabMergeRequestEndNotices(ended, request, id, project.host, project.project)) outbox.send(message)
            } else {
              const context = this.context({ kind: 'github', id, health: [] })
              const local = context.tickets.get(ended.id) ?? ended
              for (const message of pullEndNotices(local, request, context.deployment.repository)) context.notify(message)
            }
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      if (process.env.DSH_SUPERAGENT_REPORTER_ENABLED === '1') {
        const token = process.env.DSH_SUPERAGENT_REPORTER_TOKEN
        if (!token || token.length < 32) throw new Error('启用本地 Reporter 需要至少 32 字符的 DSH_SUPERAGENT_REPORTER_TOKEN')
        this.reporterToken = token
        this.reporter = createLocalReporter({ stateDir: machine.stateDir, enabled: true,
          resolveProject: id => {
            if (!setup.configured() || !sources.instance(id)?.enabled) return undefined
            const project = setup.deployment.projects?.[id]
            if (project) return project
            return id === 'github' ? { id, provider: 'github', host: 'github.com', project: setup.deployment.repository } : undefined
          }, receive: trigger => this.receive(trigger), lookup: id => {
            if (!store.triggers.get(id)) return undefined
            return store.triggers.disposition(id)?.filtered ? 'filtered' : 'stored'
          }, snapshot: (_scenario, ids) => this.reporterSnapshot(ids) })
        const resolveReporterProject: ReporterAutonomousHost['resolveProject'] = id => {
          if (!setup.configured() || !sources.instance(id)?.enabled) return undefined
          const project = setup.deployment.projects?.[id]
          if (project) return project
          return id === 'github' ? { id, provider: 'github', host: 'github.com', project: setup.deployment.repository } : undefined
        }
        const browserEnabled = process.env.DSH_SUPERAGENT_REPORTER_BROWSER === '1'
        // 安装浏览器驱动时不把可选 DSH Connection 变成启动依赖；仅当 Reporter 选择浏览器实验时才解析认证 URL。
        const browser = browserEnabled ? createRuntimeReporterBrowserFactory(this.ctx.webServer, () => this.reporterConnection,
          sessionId => this.ctx.agents.get(sessionId as SessionId)) : undefined
        this.reporterRuns = new ReporterAutonomousRuns({ store, reporter: this.reporter, enabled: true, stateDir: machine.stateDir,
          resolveProject: resolveReporterProject,
          allowedActors: id => resolveReporterProject(id) ? store.settings().policy.sources[id]?.allowed.map(actor => actor.id) ?? [] : [],
          resolveTicket: id => {
            const ticket = store.tickets.get(id)
            const directory = ticket?.execution?.directory
            if (!directory || !existsSync(directory)) return undefined
            try { if (!statSync(directory).isDirectory()) return undefined } catch { return undefined }
            const projectSourceId = projectForTicketId(id)
            if (!projectSourceId) return undefined
            return { id, projectSourceId, directory }
          },
          ensureSession: (sessionId, workspace, title) => sessions.ensureReporter(sessionId, workspace, title),
          promptSession: (sessionId, requestId, text, mode, authorize) => sessions.prompt(sessionId, requestId, text, mode, authorize),
          cancelSession: async sessionId => {
            const result = await ctx.sessionController.resolveAgent(sessionId as SessionId)
            if ('error' in result) throw result.error
            result.agent.cancel({ kind: 'user' }, { keepInbox: false })
            await result.agent.whenIdle()
            await ctx.sessionPersistence.flush()
          },
          sessionStatus: sessionId => ctx.agents.get(sessionId as SessionId)?.status ?? 'missing',
          relay: (requestId, text, projectId) => sessions.relay(requestId, text, projectId),
          submitFinding: trigger => this.receive(trigger),
          ...(browser ? { browser } : {}), lifetime: this.lifetime, now })
      }
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => this.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        sourceContext: ticket => {
          const id = projectForTicketId(ticket.id)
          const project = id ? setup.deployment.projects?.[id] : undefined
          return this.context({ kind: project?.provider ?? (id === 'gitlab' ? 'gitlab' : 'github'), id: id ?? 'github', health: [] })
        },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        ...(this.reporterRuns ? { replyReporter: async (runId: string, replyId: string, text: string, expectedProjectId?: string) => {
          const run = this.reporterRuns!.get(runId)
          if (!expectedProjectId || !run || run.project_source_id !== expectedProjectId || !projectIds().includes(expectedProjectId)) {
            throw new UserError('crossProject', { expected: expectedProjectId ?? '', actual: run?.project_source_id ?? '' })
          }
          await this.reporterRuns!.reply(runId, replyId, text)
        } } : {}),
        startReporter: async (triggerId: string, request: ReporterAutonomousRunStartRequest, expectedProjectId?: string) => {
          if (!this.reporterRuns) throw new ReporterAutonomousRunError(404, 'reporter_disabled', '自主 Reporter 未启用')
          const trigger = store.triggers.get(triggerId)
          if (!trigger) throw new UserError('unknownTrigger')
          engine.assertExplicitTrigger(triggerId)
          const projectSource = projectForTriggerId(triggerId)
          if (!expectedProjectId || projectSource !== expectedProjectId || !projectIds().includes(expectedProjectId)) {
            throw new UserError('crossProject', { expected: expectedProjectId ?? '', actual: projectSource ?? '' })
          }
          return this.reporterRuns!.start({ ...request, idempotency_key: key('reporter-review', triggerId), project_source_id: projectSource })
        },
        retryReporter: (originalId, retryId, projectId) => {
          if (!this.reporterRuns) throw new ReporterAutonomousRunError(404, 'reporter_disabled', '自主 Reporter 未启用')
          if (!projectId || !projectIds().includes(projectId)
            || projectForTriggerId(originalId) !== projectId || projectForTriggerId(retryId) !== projectId) throw new UserError('unknownTrigger')
          const retry = engine.reporterRetryRequest(originalId, retryId)
          return this.reporterRuns.retryReview(key('reporter-review', originalId), projectId, retry)
        },
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      for (const dispose of this.disposers.splice(0)) dispose()
      this.reporterSessionParents.clear()
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** 仅由 Cordis 的可选 `connection` 注入回调设置。 */
  provideReporterBrowserConnection(connection: ReporterBrowserConnection): void { this.reporterConnection = connection }
  /** Cordis 卸载或替换服务提供者时清除已注入的服务。 */
  clearReporterBrowserConnection(connection: ReporterBrowserConnection): void {
    if (this.reporterConnection === connection) this.reporterConnection = undefined
  }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[]; id?: string }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  get feishuProblems(): Record<string, SetupProblem> { return this.setup.feishuProblems }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}), feishuBots: resolved.feishuBots } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(this.bindProjectIdentity(trigger)) }
  /** Revalidates project attribution at Runtime ingress so every Feishu receive/replay path uses the same trusted binding. */
  private bindProjectIdentity(trigger: Trigger): Trigger {
    if (!isFeishuSourceId(trigger.source) || !this.setup.configured()) return trigger
    const config = feishuSettings(this.sources, trigger.source)
    return bindFeishuProjectTrigger(trigger, this.setup.deployment, config,
      this.context({ kind: 'feishu', id: trigger.source, health: [] }))
  }
  private reporterThreadContext(trigger: Trigger): TriggerContext | undefined {
    if (!this.reporter || trigger.channel?.source !== 'local-reporter') return undefined
    return { messageId: trigger.id, images: () => [], image: async () => { throw new Error('Reporter 没有图片附件') },
      read: async (_commands, part) => {
        const thread = trigger.threads[0]
        const history = thread ? this.store.read.threadTriggers(`${thread.source}:${thread.id}`, 100)
          .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)) : [trigger]
        const index = history.findIndex(item => item.id === trigger.id)
        const selected = part === 'root' ? history.slice(0, 1) : part === 'parent' ? (index > 0 ? history.slice(index - 1, index) : []) : history
        const messages = selected.map(item => ({ id: item.id, from: item.actor.id, at: item.at, text: item.text, ...!item.human ? { bot: true as const } : {} }))
        return { messages, body: { messages } }
      } }
  }
  private reporterSnapshot(ids: string[]): ReporterRuntimeSnapshot {
    const selected = new Set(ids)
    const triggers = ids.map(id => ({ id, disposition: this.store.triggers.disposition(id) }))
    const decisionIds = new Set(triggers.flatMap(trigger => trigger.disposition?.decisionId ?? []))
    const decisions = [...decisionIds].flatMap(id => {
      const decision = this.store.decisions.get(id)
      return decision ? [{ id, kind: decision.kind, triggerIds: decision.triggerIds, ...decision.ticketId ? { ticketId: decision.ticketId } : {} }] : []
    })
    const ticketIds = new Set(triggers.flatMap(trigger => trigger.disposition?.fanout ?? []))
    for (const decision of decisions) if (decision.ticketId) ticketIds.add(decision.ticketId)
    const tickets = this.store.tickets.list().filter(ticket => ticketIds.has(ticket.id) || ticket.origin.triggerIds.some(id => selected.has(id)))
      .map(ticket => ({ id: ticket.id, originTriggerIds: ticket.origin.triggerIds,
        state: ticket.ended ? 'ended' as const : 'open' as const,
        ...ticket.ended ? { outcome: ticket.ended.outcome } : {},
        ...latestReport(ticket) ? { reportState: latestReport(ticket)!.state } : {},
        ...ticket.attention ? { attention: { question: ticket.attention.question, ...ticket.attention.triggerId ? { triggerId: ticket.attention.triggerId } : {} } } : {} }))
    return { triggers, decisions, tickets }
  }
  /** Wait for Engine dispositions, effects, and the real DSH sessions touched by one Reporter scenario. */
  private async waitForReporterTarget(scenarioId: string, signal: AbortSignal): Promise<void> {
    const reporter = this.reporter
    if (!reporter) throw Object.assign(new Error('Reporter is disabled'), { code: 'reporter_disabled' })
    if (!reporter.scenario(scenarioId)) throw Object.assign(new Error('Reporter scenario is missing'), { code: 'scenario_not_found' })
    type TargetState = { scenario: NonNullable<ReturnType<LocalReporter['scenario']>>; triggerIds: Set<string>; evalIds: Set<string>; ticketIds: Set<string> }
    const readTargets = (): TargetState => {
      const scenario = reporter.scenario(scenarioId)
      if (!scenario) throw Object.assign(new Error('Reporter scenario is missing'), { code: 'scenario_not_found' })
      const triggerIds = new Set(scenario.inputs.map(input => input.trigger.id))
      // LocalReporter reserves/persists the next deterministic Trigger before Runtime.receive(); its
      // committed `trigger.received` event can therefore precede the accepted-input journal record.
      triggerIds.add(reporterTriggerId(scenarioId, (scenario.inputs.at(-1)?.envelope.sequence ?? 0) + 1))
      const evalIds = new Set<string>(), ticketIds = new Set<string>()
      for (const id of triggerIds) {
        const disposition = this.store.triggers.disposition(id)
        if (disposition?.evalId) evalIds.add(disposition.evalId)
        if (disposition?.decisionId) {
          const decision = this.store.decisions.get(disposition.decisionId)
          if (decision?.ticketId) ticketIds.add(decision.ticketId)
        }
        for (const id of [...disposition?.fanout ?? []].filter(id => !disposition?.context?.includes(id))) ticketIds.add(id)
        for (const id of disposition?.acked ?? []) ticketIds.add(id)
      }
      return { scenario, triggerIds, evalIds, ticketIds }
    }
    const projectId = readTargets().scenario.simulator.project_source_id
    const project = this.sessions.projectOrchestrators().find(item => item.project_source_id === projectId)
    const projectLabel = project?.host && project.host !== 'github.com' ? `${project.host}/${project.repository}` : project?.repository ?? projectId
    const orchestratorSessionId = projectOrchestratorSessionId(projectId)
    await this.sessions.ensureProjectOrchestrator(projectId, this.machine.stateDir, projectOrchestratorTitle(projectLabel))
    const targetWorkerSessions = (state: TargetState) => new Set([...state.ticketIds].map(id => workerSessionId(id)))
    const isChildOf = (sessionId: string, roots: ReadonlySet<string>): boolean => {
      let parent = this.reporterSessionParents.get(sessionId) ?? this.ctx.agents.get(sessionId as SessionId)?.session.header.parentSession
      for (let depth = 0; parent && depth < 16; depth++) {
        if (roots.has(parent)) return true
        parent = this.reporterSessionParents.get(parent)
      }
      return false
    }
    const candidateMessages = new Set<string>()
    const orchestratorChildren = new Set<string>(), orchestratorTurns = new Set<number>()
    let targetFailed = false
    const isTargetWorkerSession = (sessionId: string, state: TargetState) => targetWorkerSessions(state).has(sessionId)
    const isTargetWorkerChild = (sessionId: string, state: TargetState) => isChildOf(sessionId, targetWorkerSessions(state))
    const isTargetOrchestratorChild = (sessionId: string) => orchestratorChildren.has(sessionId)
    const disposers: (() => void)[] = []
    const candidatePromptIds = (state: TargetState) => {
      for (const evalId of state.evalIds) candidateMessages.add(this.sessions.promptedId(`candidate:${evalId}`))
    }
    const disposeClaimed = this.ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      try {
        candidatePromptIds(readTargets())
        if (agent.id === orchestratorSessionId && candidateMessages.has(message.id)) orchestratorTurns.add(turn)
      } catch { /* The scenario may be removed while a Session is claiming a message. */ }
    })
    disposers.push(disposeClaimed)
    const disposeSessionEvent = this.ctx.on('session/event', (session, event) => {
      if (session.id === orchestratorSessionId && event.type === 'turn/end') orchestratorTurns.delete(event.data.turn)
    })
    disposers.push(disposeSessionEvent)
    const disposeCreated = this.ctx.on('agent/created', ({ agent }) => {
      const parent = agent.session.header.parentSession
      if (parent && (parent === orchestratorSessionId && orchestratorTurns.size > 0 || isTargetOrchestratorChild(parent))) orchestratorChildren.add(agent.id)
    })
    disposers.push(disposeCreated)
    const disposeError = this.ctx.on('agent/error', ({ agent, turn }) => {
      try {
        const state = readTargets()
        if (isTargetWorkerSession(agent.id, state) || isTargetWorkerChild(agent.id, state)
          || (agent.id === orchestratorSessionId && orchestratorTurns.has(turn)) || isTargetOrchestratorChild(agent.id)) targetFailed = true
      } catch { /* Ignore failures that cannot be tied to this Reporter scenario. */ }
    })
    disposers.push(disposeError)
    const abortable = async <T>(promise: Promise<T>): Promise<T> => {
      signal.throwIfAborted()
      let onAbort: (() => void) | undefined
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      try { return await Promise.race([promise, aborted]) }
      finally { if (onAbort) signal.removeEventListener('abort', onAbort) }
    }
    const delay = (ms: number) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve() }, ms)
      const onAbort = () => { clearTimeout(timer); reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')) }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      let quietPasses = 0
      while (quietPasses < 2) {
        signal.throwIfAborted()
        if (targetFailed) throw Object.assign(new Error('A target DSH session failed'), { code: 'target_agent_error' })
        await abortable(this.passes.idle())
        await abortable(this.effects.idle())
        const state = readTargets(), { scenario, triggerIds: scenarioTriggerIds, ticketIds } = state
        candidatePromptIds(state)
        let pending = scenario.inputs.length === 0
        for (const input of scenario.inputs) {
          const disposition = this.store.triggers.disposition(input.trigger.id)
          if (!disposition) { pending = true; continue }
          if (disposition.filtered) continue
          const owners = [...new Set([...disposition.fanout.filter(id => !disposition.context?.includes(id)), ...(disposition.acked ?? [])])]
          for (const id of owners) ticketIds.add(id)
          if (disposition.decisionId) {
            const decision = this.store.decisions.get(disposition.decisionId)
            if (!decision) { pending = true; continue }
            if (decision.ticketId) ticketIds.add(decision.ticketId)
            if ((decision.kind === 'accept' || decision.kind === 'reopen') && !decision.ticketId && !owners.length) pending = true
          } else if (!owners.length) pending = true
        }
        for (const id of ticketIds) {
          const ticket = this.store.tickets.get(id)
          if (!ticket) { pending = true; continue }
          const sessionId = workerSessionId(id)
          const agent = this.ctx.agents.get(sessionId as SessionId)
          const ended = ticket.ended || ticket.assignments.at(-1)?.state === 'ended'
          if (ended) {
            // A domain terminal event can precede final DSH handling; a missing Agent is not proof that its Session finished.
            if (!agent || agent.status !== 'idle') pending = true
            continue
          }
          const assignment = ticket.assignments.at(-1)
          const report = assignment?.report
          const undelivered = ticket.inputs.some(input => input.kind === 'trigger' && scenarioTriggerIds.has(input.triggerId)
            && (ticket.undelivered.includes(input.id) || !input.deliveredTo))
          const reportPredatesDelivery = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
          if (undelivered || !report || report.state === 'progress' || reportPredatesDelivery || !agent || agent.status !== 'idle') pending = true
        }
        const orchestrator = this.ctx.agents.get(orchestratorSessionId as SessionId)
        if (!orchestrator || orchestrator.status !== 'idle') pending = true
        if (targetFailed) throw Object.assign(new Error('A target DSH session failed'), { code: 'target_agent_error' })
        if (pending) quietPasses = 0
        else quietPasses++
        if (quietPasses < 2) await delay(50)
      }
    } finally { for (const dispose of disposers.splice(0).reverse()) dispose() }
  }
  /** Fixed-path, bounded loopback probe; the model cannot supply a URL, method, or request headers. */
  private async probeReporterReadOnly(probe: ReporterReadOnlyProbe, signal: AbortSignal) {
    const paths: Record<ReporterReadOnlyProbe, string> = { state: 'state', overview: 'overview', sources: 'sources', tickets: 'tickets',
      threads: 'threads', decisions: 'decisions' }
    const server = this.ctx.webServer as typeof this.ctx.webServer & { getOrigin?: () => string }
    const origin = server.getOrigin?.() ?? `${server.protocol}//${server.host}:${server.port}`
    const response = await fetch(new URL(`/orchestrator/api/${paths[probe]}`, origin), { method: 'GET', cache: 'no-store', redirect: 'error', signal,
      headers: { 'x-orchestrator-request': '1' } })
    const reader = response.body?.getReader()
    const decoder = new TextDecoder()
    let body = '', size = 0, truncated = false
    if (reader) {
      try {
        while (true) {
          const item = await reader.read()
          if (item.done) break
          const remaining = 16 * 1024 - size
          if (item.value.byteLength > remaining) {
            body += decoder.decode(item.value.subarray(0, Math.max(0, remaining)), { stream: true })
            size = 16 * 1024; truncated = true
            await reader.cancel()
            break
          }
          size += item.value.byteLength
          body += decoder.decode(item.value, { stream: true })
        }
      } finally { body += decoder.decode() }
    }
    if (truncated) body += '\n[响应已截断]'
    return { probe_id: probe, status: response.status, body, json: response.headers.get('content-type')?.includes('application/json') ?? false }
  }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    if (this.closing()) return
    attributeLegacyFeishuTriggers(this.store, this.setup.deployment)
    this.sessions.install()
    this.executor.install()
    // Restore projects independently: one Session/preset failure must not delay every other ready ProjectSource.
    await Promise.all(this.sessions.projectOrchestrators().filter(project => project.enabled && project.ready).map(async project => {
      const label = project.host && project.host !== 'github.com' ? `${project.host}/${project.repository}` : project.repository
      try { await this.sessions.ensureProjectOrchestrator(project.project_source_id, this.machine.stateDir, projectOrchestratorTitle(label)) }
      catch { /* The per-project status records the safe failure code; its owning effects retry setup on demand. */ }
    }))
    await this.sessions.pruneEphemeralWorkspaces()
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    await this.reporterRuns?.resume()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      ...this.reporter && this.reporterToken ? { reporter: { client: this.reporter, token: this.reporterToken } } : {},
      get reporterRuns() { return runtime.reporterRuns },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, get feishuProblems() { return setup.feishuProblems },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      await this.sessions.settleProjectOrchestratorEnsures()
      await this.reporterRuns?.closeBrowsers()
      const ids = [this.masterId, ...this.sessions.projectSessionIds(),
        ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id)),
        ...this.reporterRuns?.list().map(run => run.session_id) ?? []]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
