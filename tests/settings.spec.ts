/** Concurrency, retry, and validation tests for settings saves, pause toggling, and policy synchronization. */
import { afterEach, expect, it, vi } from 'vitest'
import { UserError } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { Setup } from '../src/app/setup.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import { policyHistory } from '../src/app/settings-history.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { policyVersion, SettingsSchema } from '../src/policy.ts'
import { feishuSourceId } from '../src/sources/feishu-trigger.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}
const model = { provider: 'worker-provider', model: 'worker-model' }

it('refuses a save of a block that another save changed during its model or account check, and saves nothing of it', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
  const check = deferred<unknown>()
  llm.resolveCallConfig.mockImplementationOnce(() => check.promise)
  const executor = store.settings().executor
  const revision = store.blockRevision('executor')
  const slow = settings.save('executor', { ...executor, model, maxWorkers: 5 }, revision, 'panel')
  await settings.save('executor', { ...executor, maxWorkers: 2 }, revision, 'panel')
  check.resolve(model)
  await expect(slow).rejects.toThrow(SettingsConflict)
  expect(store.settings().executor).toMatchObject({ maxWorkers: 2, model: executor.model })
  // An account check that a save of the same Source outruns is refused the same way.
  const accounts = deferred<void>()
  vi.spyOn(Setup.prototype, 'checkAccounts').mockImplementationOnce(() => accounts.promise)
  const github = settings.block('source:github')
  const value = github.value as { enabled: boolean; config: Record<string, unknown> }
  const moved = settings.save('source:github', { ...value, config: { ...value.config, cli: '/opt/bin/gh-other' } }, github.revision,
    'panel')
  await settings.save('source:github', { ...value, config: { ...value.config, pollSeconds: 90 } }, github.revision, 'panel')
  accounts.resolve()
  await expect(moved).rejects.toThrow(SettingsConflict)
  expect(store.settings().sources.github!.config).toMatchObject({ cli: value.config.cli, pollSeconds: 90 })
})

it('refuses a Policy sync that a Policy save outran, reports it on sync:feishu, and keeps the save', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const members = deferred<unknown>()
  vi.mocked(Commands.prototype.lark).mockImplementationOnce(() => members.promise as never)
  const syncing = settings.sync('feishu')
  const policy = store.settings().policy
  const rules = [{ id: 'docs', name: 'Docs', enabled: true, instruction: 'Fix docs' }]
  await settings.save('policy', { ...policy, rules }, store.blockRevision('policy'), 'panel')
  members.resolve({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_new', name: 'New' }], has_more: false })
  await expect(syncing).rejects.toThrow(SettingsConflict)
  expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error',
    detail: expect.stringContaining('Policy changed during synchronization') })
  expect(store.settings().policy).toMatchObject({ rules, sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } })
})

it('syncs a Policy part again after a failed sync, a minute later and then after a wait that doubles, until it succeeds', async () => {
  h = await startRuntime()
  const { settings } = h.runtime
  // The syncs the Runtime runs as it starts finish first.
  await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
  await h.runtime.idle()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const lark = vi.mocked(Commands.prototype.lark)
    lark.mockRejectedValueOnce(new Error('network down')).mockRejectedValueOnce(new Error('network down'))
    await expect(settings.sync('feishu')).rejects.toThrow('network down')
    expect(h.runtime.health['sync:feishu']).toMatchObject({ state: 'error', detail: expect.stringContaining('network down') })
    const calls = () => lark.mock.calls.filter(([args]) => args.includes('+chat-members-list')).length
    const before = calls()
    await vi.advanceTimersByTimeAsync(60_000)
    // The first retry fails too, so the next waits two minutes.
    expect(calls()).toBe(before + 1)
    lark.mockResolvedValueOnce({ users: [{ member_id: 'ou_alice', name: 'Alice' }], has_more: false })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls()).toBe(before + 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(h!.runtime.health['sync:feishu']).toMatchObject({ state: 'ready' }))
    expect(calls()).toBe(before + 2)
    // A success ends the retries.
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(calls()).toBe(before + 2)
  } finally { vi.useRealTimers() }
})
it('records nothing for a pause that changes nothing, refuses a sync while setup waits, and names an unknown block', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const revision = store.blockRevision('pause')
  const inject = h.agents.get(h.routerId)!.inject
  inject.mockClear()
  expect(await settings.pause(false, 'panel')).toEqual({ paused: false })
  await h.runtime.idle()
  expect([store.blockRevision('pause'), inject.mock.calls.length, h.runtime.effects.pending('notice')]).toEqual([revision, 0, false])
  vi.spyOn(Setup.prototype, 'configured').mockReturnValue(false)
  await expect(settings.sync('feishu')).rejects.toThrow(new UserError('nothingToSync', { source: 'feishu' }))
  vi.mocked(Setup.prototype.configured).mockRestore()
  expect(() => settings.block('source:x')).toThrow(new UserError('unknownBlock', { block: 'source:x' }))
})

it('allows one repository across multiple chats but rejects the same chat and repository through another bot', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const initial = settings.block('source:feishu')
  const base = initial.value as { enabled: boolean; config: Record<string, unknown> }
  await settings.save('source:feishu', { ...base, enabled: false, config: {
    ...base.config, chats: [{ chatId: 'oc_shared', projectSourceId: 'github', listen: 'all' }],
  } }, initial.revision, 'panel')
  const id = feishuSourceId('cli_second')
  const config = { cli: '', chats: [{ chatId: 'oc_shared', projectSourceId: 'github', listen: 'all' }] }
  await expect(settings.save(`source:${id}`, { kind: 'feishu', enabled: false, config }, store.blockRevision(`source:${id}`), 'panel'))
    .rejects.toMatchObject({ code: 'feishuChatProjectConflict', values: { chatId: 'oc_shared', projectSourceId: 'github', otherSource: 'feishu' } })
  await expect(settings.save(`source:${id}`, { kind: 'feishu', enabled: false,
    config: { ...config, chats: [{ chatId: 'oc_shared', projectSourceId: 'gitlab', listen: 'all' }] } }, store.blockRevision(`source:${id}`), 'panel'))
    .resolves.toMatchObject({ saved: true })
})

it('rejects a conflicting bot created through the add-bot API path', async () => {
  h = await startRuntime()
  const { runtime } = h
  const current = runtime.store.settings()
  runtime.store.saveSettings(SettingsSchema.parse({ ...current, sources: { ...current.sources,
    feishu: { ...current.sources.feishu!, config: { ...current.sources.feishu!.config,
      chats: [{ chatId: 'oc_shared', projectSourceId: 'github', listen: 'all' }] } },
  } }))
  vi.spyOn(runtime.setup, 'resolveFeishuBotForCreate').mockResolvedValue({ id: 'feishu-unused', cli: '/bin/false', appId: 'cli_second',
    botId: 'ou_second', brand: 'lark', name: 'Second Bot' })
  vi.spyOn(runtime.setup, 'checkAccounts').mockResolvedValue()
  await expect(runtime.settings.createFeishuBot({ cli: '/bin/false', chats: [
    { chatId: 'oc_shared', projectSourceId: 'github', listen: 'all' },
  ] })).rejects.toMatchObject({ code: 'feishuChatProjectConflict', values: {
    chatId: 'oc_shared', projectSourceId: 'github', otherSource: 'feishu',
  } })
  expect(runtime.store.settings().sources).not.toHaveProperty(feishuSourceId('cli_second'))
})

it('saves all role models as one block without restarting or notifying the Orchestrator', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  await h.runtime.idle()
  const agent = h.agents.get(h.routerId)!
  agent.inject.mockClear()
  const restart = vi.spyOn(Setup.prototype, 'restart')
  const configured = vi.spyOn(Setup.prototype, 'configured').mockReturnValue(false)
  const revision = store.blockRevision('models')
  const evalRevision = store.blockRevision('eval'), executorRevision = store.blockRevision('executor')
  expect(store.settings().reporterModel).toBeNull()
  expect(settings.block('models')).toEqual({ block: 'models', revision, value: { orchestrator: null, worker: null, reporter: null } })
  expect(settings.view().models).toEqual({ revision, value: { orchestrator: null, worker: null, reporter: null } })
  const values = {
    orchestrator: { provider: 'orchestrator-provider', model: 'orchestrator-model' },
    worker: { provider: 'worker-provider', model: 'worker-model' },
    reporter: { provider: 'reporter-provider', model: 'reporter-model', reasoningEffort: 'medium' },
  }
  await expect(settings.save('models', values, revision, 'panel')).resolves.toMatchObject({ saved: true, revision: revision + 1, restarting: false,
    context_delivery: 'injected' })
  expect(store.settings()).toMatchObject({ eval: { model: values.orchestrator }, executor: { model: values.worker }, reporterModel: values.reporter })
  expect([store.blockRevision('eval'), store.blockRevision('executor')]).toEqual([evalRevision + 1, executorRevision + 1])
  expect(policyHistory(store, h.runtime.sources, policyVersion(store.settings())).items[0]?.changes)
    .toEqual(expect.arrayContaining([{ code: 'evalModel' }, { code: 'executorModel' }, { code: 'reporterModel' }]))
  await h.runtime.idle()
  expect(agent.inject).not.toHaveBeenCalled()
  expect(restart).not.toHaveBeenCalled()
  expect(h.runtime.effects.pending('notice')).toBe(false)
  configured.mockRestore()

  // Changing only the Reporter model does not invalidate drafts for the legacy eval/executor forms.
  const modelsRevision = store.blockRevision('models')
  const nextEvalRevision = store.blockRevision('eval'), nextExecutorRevision = store.blockRevision('executor')
  await settings.save('models', { ...values, reporter: { provider: 'reporter-provider', model: 'reporter-model-2' } }, modelsRevision, 'panel')
  expect([store.blockRevision('eval'), store.blockRevision('executor')]).toEqual([nextEvalRevision, nextExecutorRevision])

  // A legacy mode-only save does not change the unified model revision; a legacy model edit does.
  const currentEval = store.settings().eval
  const unifiedRevision = store.blockRevision('models')
  await settings.save('eval', { ...currentEval, mode: currentEval.mode === 'auto' ? 'observe' : 'auto' }, store.blockRevision('eval'), 'panel')
  expect(store.blockRevision('models')).toBe(unifiedRevision)
  const changedEval = { ...store.settings().eval, model: { provider: 'legacy-provider', model: 'legacy-model' } }
  await settings.save('eval', changedEval, store.blockRevision('eval'), 'panel')
  expect(store.blockRevision('models')).toBe(unifiedRevision + 1)

  // Resolve every changed selection before persisting any role, so a failure leaves all roles and revisions untouched.
  const before = store.settings()
  const beforeRevisions = ['models', 'eval', 'executor'].map(block => store.blockRevision(block as 'models' | 'eval' | 'executor'))
  const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm
  llm.resolveCallConfig.mockImplementation(async value => {
    if ((value as { provider: string }).provider === 'unavailable') throw new Error('model route unavailable')
    return value
  })
  const bad = { orchestrator: { provider: 'new-provider', model: 'new-orchestrator' },
    worker: { provider: 'new-provider', model: 'new-worker' }, reporter: { provider: 'unavailable', model: 'new-reporter' } }
  await expect(settings.save('models', bad, store.blockRevision('models'), 'panel')).rejects.toMatchObject({
    code: 'roleModelUnavailable', values: { role: 'reporter', error: 'model route unavailable' },
  })
  expect(store.settings()).toEqual(before)
  expect(['models', 'eval', 'executor'].map(block => store.blockRevision(block as 'models' | 'eval' | 'executor'))).toEqual(beforeRevisions)

  llm.resolveCallConfig.mockRejectedValueOnce(new Error('legacy route unavailable'))
  await expect(settings.save('eval', { ...before.eval, model: { provider: 'legacy-unavailable', model: 'model' } },
    store.blockRevision('eval'), 'panel')).rejects.toMatchObject({ code: 'modelUnavailable', values: { block: 'eval', error: 'legacy route unavailable' } })
  expect(store.settings()).toEqual(before)
})

it('rejects stale unified and legacy model drafts in both directions', async () => {
  h = await startRuntime()
  const { settings, store } = h.runtime
  const llm = (h.ctx as unknown as { llm: { resolveCallConfig: ReturnType<typeof vi.fn> } }).llm

  const unifiedValidation = deferred<unknown>()
  llm.resolveCallConfig.mockImplementation(async value => (value as { model: string }).model === 'pending-unified'
    ? unifiedValidation.promise : value)
  const initial = store.settings()
  const initialModels = settings.block('models').value as { orchestrator: unknown; worker: unknown; reporter: unknown }
  const pendingUnified = settings.save('models', { ...initialModels, orchestrator: { provider: 'pending', model: 'pending-unified' } },
    store.blockRevision('models'), 'panel')
  await settings.save('eval', { ...initial.eval, model: { provider: 'legacy', model: 'saved-first' } }, store.blockRevision('eval'), 'panel')
  unifiedValidation.resolve({ provider: 'pending', model: 'pending-unified' })
  await expect(pendingUnified).rejects.toThrow(SettingsConflict)
  expect(store.settings().eval.model).toEqual({ provider: 'legacy', model: 'saved-first' })

  const legacyValidation = deferred<unknown>()
  llm.resolveCallConfig.mockImplementation(async value => (value as { model: string }).model === 'pending-legacy'
    ? legacyValidation.promise : value)
  const staleEval = store.settings().eval
  const pendingLegacy = settings.save('eval', { ...staleEval, model: { provider: 'legacy', model: 'pending-legacy' } },
    store.blockRevision('eval'), 'panel')
  const currentModels = settings.block('models').value as { orchestrator: unknown; worker: unknown; reporter: unknown }
  await settings.save('models', { ...currentModels, orchestrator: { provider: 'unified', model: 'saved-first' } },
    store.blockRevision('models'), 'panel')
  legacyValidation.resolve({ provider: 'legacy', model: 'pending-legacy' })
  await expect(pendingLegacy).rejects.toThrow(SettingsConflict)
  expect(store.settings().eval.model).toEqual({ provider: 'unified', model: 'saved-first' })
})
