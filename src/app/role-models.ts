/** Validates and applies role models without writing the DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

function modelSelection(model: RoleModel): ModelSelection {
  const { provider, model: id, reasoningEffort } = model
  return { provider, model: id, ...(reasoningEffort ? { reasoningEffort: ReasoningEffortId(reasoningEffort) } : {}) }
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig(modelSelection(model))
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Keeps the long-lived project Orchestrator on the current setting at each DSH request boundary. */
export function bindOrchestratorModel(ctx: Context, agent: Agent, configured: () => RoleModel | null): () => void {
  return bindModelRoute(agent, () => {
    const model = configured()
    if (model) return modelSelection(model)
    // Read the same default service as SessionController, without fetching the provider catalog for each request.
    const defaultModel = ctx.get('agentDefaultModel') as { currentSelection(): ModelSelection } | undefined
    return defaultModel?.currentSelection()
  }, true)
}

/** Captures the model when assembling a step, before the request can outlive a settings change. */
function bindModelRoute(agent: Agent, select: () => ModelSelection | undefined, requestsOnly = false): () => void {
  let assembled: ModelSelection | undefined
  const assembly = agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const selection = select()
    const result = await next()
    if (!requestsOnly || context.signal !== undefined) assembled = selection
    return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
  }, { prepend: true })
  const request = agent.ctx.on('agent/request', async (_payload, next) => {
    const selection = assembled
    const result = await next()
    if (!selection) return result
    const { reasoningEffort: _inherited, ...rest } = result
    return { ...rest, ...selection }
  }, { prepend: true })
  return () => { assembly(); request() }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  agent.ctx.effect(() => {
    const disposers = [
      bindModelRoute(agent, () => initial ? selected : undefined),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
