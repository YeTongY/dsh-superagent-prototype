/** Source message link resolution and candidate card assembly for the main Session. */
import type { Candidate, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { readFeishuLink } from '../sources/feishu-read.ts'
import { feishuRef, feishuSettings } from '../sources/feishu.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { isFeishuOrchestratorMessage } from '../core/model.ts'
import { triggerMessage } from '../executor/dsh.ts'
import { relatedTickets, ticketCard, triggerCard } from './cards.ts'
import { scopedTo, ticketProjectId, triggerProjectId } from './project-scope.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import { isFeishuSourceId } from '../core/index.ts'

export interface LinkHost {
  readonly store: Pick<Store, 'settings' | 'triggers' | 'threads' | 'tickets' | 'read'>
  readonly links: TextCache
  readonly commands: Commands
  readonly sources: SourceRegistry
  readonly lifetime: AbortSignal
}

/** Resolves and caches a trigger's external message URL, falling back to a readable resource path when lookup fails. */
export async function sourceLink(host: LinkHost, trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }> {
  if (trigger.url) return { source_url: trigger.url }
  const ref = feishuRef(trigger)
  if (!ref) return {}
  const cacheKey = `${trigger.source}:${ref.chatId}:${ref.messageId}`
  const cached = host.links.get(cacheKey)
  if (cached) return { source_url: cached }
  let url: string
  try {
    const timeout = AbortSignal.timeout(feishuSettings(host.sources, trigger.source).linkTimeoutMs)
    const commands = isFeishuSourceId(trigger.source) ? host.commands.forSource(trigger.source) : host.commands
    url = await readFeishuLink(commands.withSignal(AbortSignal.any([signal ?? host.lifetime, timeout])), ref)
  } catch {
    host.lifetime.throwIfAborted()
    signal?.throwIfAborted()
    // Optional link enrichment may fail independently of the retained source message.
    return { source_url_read: `feishu/${trigger.id}/message` }
  }
  host.links.set(cacheKey, url)
  return { source_url: url }
}

export function repliedTo({ store, sources }: { store: Pick<Store, 'triggers'>; sources: Pick<SourceRegistry, 'repliesTo'> },
  trigger: Trigger): Trigger | undefined {
  const parent = sources.repliesTo(trigger)
  return parent === undefined ? undefined : store.triggers.get(parent)
}
/** Finds tickets subscribed to threads referenced in `trigger.text` (such as `#12` or URLs) that are not already in `known`. */
function referencedTickets(host: LinkHost, trigger: Trigger, known: readonly Ticket[], projectId?: string): Ticket[] {
  const threads = (trigger.text.match(/#\d+|https?:\/\/[^\s)>\]]+/g) ?? []).flatMap(reference => host.sources.find(reference).threads)
  const ids = new Set(threads.flatMap(thread => host.store.threads.get(thread)?.subscriptions ?? []))
  for (const ticket of known) ids.delete(ticket.id)
  const scope = { projectId, deployment: host.commands.deployment, store: host.store }
  return [...ids].flatMap(id => {
    const ticket = host.store.tickets.get(id)
    return ticket && scopedTo(projectId, ticketProjectId(scope, ticket)) ? [ticket] : []
  }).slice(0, 4)
}
/** Builds the main Session's candidate card with routing metadata, handback history, and related or referenced tickets. */
export async function candidateCard(host: LinkHost, candidate: Candidate, projectId?: string) {
  const primary = candidate.triggers.find(trigger => trigger.id === candidate.thread.evaluating?.primary) ?? candidate.triggers.at(-1)!
  const project = projectId ?? triggerProjectId(host.commands.deployment, primary, host.store)
  const ownsTrigger = (trigger: Trigger) => scopedTo(project, triggerProjectId(host.commands.deployment, trigger, host.store))
  const ownsTicket = (ticket: Ticket) => scopedTo(project, ticketProjectId({ projectId: project, deployment: host.commands.deployment, store: host.store }, ticket))
  if ((host.commands.deployment.projects && !project) || (project && !ownsTrigger(primary))) {
    throw new Error(`Candidate ${primary.id} has no verified ProjectSource`)
  }
  const triggers = candidate.triggers.filter(ownsTrigger)
  const tickets = candidate.tickets.filter(ownsTicket)
  const settings = host.store.settings()
  const delivered = (host.store.triggers.disposition(primary.id)?.fanout ?? []).filter(id => {
    const ticket = host.store.tickets.get(id)
    return !!ticket && ownsTicket(ticket)
  })
  const referenced = referencedTickets(host, primary, tickets, project)
  // Triggers that a worker Session handed back as outside its ticket's scope, with the worker's reason.
  const handedBack = triggers.flatMap(trigger => (host.store.triggers.disposition(trigger.id)?.handbacks ?? [])
    .filter(item => { const ticket = host.store.tickets.get(item.ticketId); return !!ticket && ownsTicket(ticket) })
    .map(item => ({ trigger_id: trigger.id, ticket_id: item.ticketId, reason: item.reason })))
  // Format the primary trigger like a worker input (including the message it replies to) and summarize earlier batch triggers as cards.
  const others = triggers.filter(trigger => trigger.id !== primary.id)
  const parent = repliedTo(host, primary)
  return { ...triggerMessage(primary, await sourceLink(host, primary), undefined, parent && ownsTrigger(parent) ? parent : undefined), strength: candidate.strength,
    ...(isFeishuOrchestratorMessage(primary) ? { conversation_first: true } : {}),
    ...(primary.clarificationOf ? { clarification_of: primary.clarificationOf } : {}),
    mode: settings.eval.mode, ...others.length ? { batch: others.map(trigger => triggerCard(trigger)) } : {},
    ...handedBack.length ? { handed_back: handedBack } : {}, ...relatedTickets(tickets),
    ...(delivered.length ? { delivered_to: delivered } : {}), ...(referenced.length ? { referenced_tickets: referenced.map(ticketCard) } : {}),
    next_action: isFeishuOrchestratorMessage(primary)
      ? candidate.strength === 'explicit'
        ? '先由编排者处理这条飞书真人消息。用 orchestrator_reply purpose=answer 回答咨询和状态查询；执行范围明确时直接接受或附加，不增加二次确认；只有执行范围确实不清时才用 purpose=clarify 追问一个具体问题；明确的停止请求要及时处理。问题和普通讨论不能发给 Worker。'
        : '先由编排者处理这条飞书真人消息。咨询和状态查询可以直接答复；如果考虑执行工作，先用 orchestrator_eval 和 orchestrator_eval_read 检查证据，再经 orchestrator_eval_decide 决定。问题和普通讨论不能发给 Worker。'
      : candidate.strength === 'explicit' ? 'Route it with orchestrator_route as dispatch says: accept, attach, stop or ignore.'
      : 'Ignore it with orchestrator_route if the card shows it touches no enabled rule; else assess it with orchestrator_eval, orchestrator_eval_read, then orchestrator_eval_decide.' }
}
