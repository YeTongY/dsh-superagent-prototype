// @vitest-environment jsdom
// The Deployment settings and the Plugin Manager page.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { PluginConfig } from '../src/client/deployment.tsx'
import { expect, it, onTestFinished, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, at, translator } from './fixtures/panel.tsx'
import { server, problemOf, fakeForm } from './fixtures/panel-server.ts'

usePanel()
it('saves this machine\'s settings in the Deployment settings through DSH\'s configuration form, without a restart', async () => {
  const { form: editable, mutations } = fakeForm()
  server.form = editable
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.deployment'], '.dt-settings-link'))
  expect(text()).toContain('/srv/dsh-superagent')
  // Accounts are on the Source settings; the Plugin Manager page, where those are not at hand, shows them here.
  expect(text()).not.toContain('@agent-bot')
  for (const moved of ['仓库克隆', '工单 worktree 目录', '禁用的命令']) expect(text()).not.toContain(moved)
  expect(text()).toContain(zh.deploymentIntro)
  // A limit applies at once, so a draft of one says only that it is unsaved, even while Assignments run.
  await type(field<HTMLInputElement>(zh.deploymentContextTimeout), '20000')
  expect(document.querySelector('.dt-savebar')?.textContent).toBe(`${zh.draftKept}${zh.discard}${zh.save}`)
  await click(zh.save)
  expect(mutations).toEqual([{ revision: 1, ops: [{ op: 'set', path: ['admissionContextTimeoutMs'], value: 20000 }] }])
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.saved)
  expect(text()).not.toContain(zh.savedRestarting)
  expect(field<HTMLInputElement>(zh.deploymentContextTimeout).value).toBe('20000')
})

it('keeps a refused Deployment change as a draft, and shows the settings read-only without a writable form', async () => {
  const refusing = fakeForm(true, false)
  server.form = refusing.form
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await type(field<HTMLInputElement>(zh.deploymentPromptMaxChars), '200000')
  await click(zh.save)
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(zh.deploymentRefused)
  expect(field<HTMLInputElement>(zh.deploymentPromptMaxChars).value).toBe('200000')
  server.form = fakeForm(false).form
  await remount()
  expect(text()).toContain(zh.deploymentReadOnly)
  server.form = undefined
  await remount()
  expect(text()).toContain('当前 DSH 版本未开放配置表单')
  expect(field<HTMLInputElement>(zh.deploymentPromptMaxChars)).toMatchObject({ disabled: true, value: '100000' })
  expect(all('button').some(button => button.textContent === '保存')).toBe(false)
})

it('merges a Deployment draft into the values another page saved meanwhile, and writes only what it changed', async () => {
  const { form: shared, mutations } = fakeForm()
  server.form = shared
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await type(field<HTMLInputElement>(zh.deploymentContextPages), '20')
  // The Plugin Manager page saves another field of the same entry meanwhile.
  await act(async () => { await shared.mutate([{ op: 'set', path: ['promptMaxChars'], value: 50000 }], 1) })
  expect(text()).toContain('设置已在别处更新，你的修改已自动合并到最新版本')
  expect(field<HTMLInputElement>(zh.deploymentPromptMaxChars).value).toBe('50000')
  await click(zh.save)
  expect(mutations.at(-1)).toEqual({ revision: 2, ops: [{ op: 'set', path: ['admissionContextMaxPages'], value: 20 }] })
  expect(shared.getSnapshot().value).toMatchObject({ admissionContextMaxPages: 20, promptMaxChars: 50000 })
})

it('renders the Deployment page with the derived accounts in the Plugin Manager, and no summary', async () => {
  let container = document.createElement('div')
  let root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  // Remount from scratch on each render to match Plugin Manager page navigation.
  const render = async (view: 'page' | 'summary') => {
    act(() => { root.unmount() }); container.remove()
    container = document.createElement('div'); document.body.append(container)
    root = createRoot(container)
    const form = server.form
    await act(async () => { root.render(<PluginConfig t={translator(zh)} view={view} form={form && { state: form.getSnapshot(),
      mutate: form.mutate }} />) })
    await settle()
  }
  await render('summary')
  expect(container.textContent).toBe('')
  server.form = fakeForm().form
  await render('page')
  for (const fact of ['acme/widgets', '@agent-bot', 'Widgets Bot', zh.deploymentAccountsWhere]) expect(text()).toContain(fact)
  server.setup = { ...server.setup, problem: problemOf('repositoryUnset'), accounts: null }
  await render('page')
  expect(text()).toContain('环境检查未通过：GitHub 尚未填写监听的仓库路径。')
  expect(field<HTMLInputElement>(zh.deploymentPromptMaxChars).disabled).toBe(false)
  server.down = true
  await render('page')
  expect(text()).toContain(zh.hostNotRunning)
})

it('lists every resolved Feishu bot and per-bot setup failures in Deployment accounts', async () => {
  const botId = 'feishu-0123456789abcdef01234567'
  const failedBotId = 'feishu-aaaaaaaaaaaaaaaaaaaaaaaa'
  const problem = problemOf('feishuCliFailed')
  server.setup = { ...server.setup, feishuProblem: problem, feishuProblems: { [failedBotId]: problem },
    accounts: { ...server.setup.accounts!, feishuBots: { ...server.setup.accounts!.feishuBots,
      [botId]: { appId: 'front_app', brand: 'feishu', botId: 'ou_front', name: 'Frontend Bot' } } } }
  const { form } = fakeForm()
  const container = document.createElement('div')
  document.body.append(container)
  let root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  const render = async () => {
    act(() => { root.unmount() })
    root = createRoot(container)
    await act(async () => { root.render(<PluginConfig t={translator(en)} view="page" form={{ state: form.getSnapshot(), mutate: form.mutate }} />) })
    await settle()
  }
  const accountRow = (label: string) => all('.dt-kv dt').find(item => item.textContent === label)?.nextElementSibling?.textContent
  await render()
  expect(accountRow(en.deploymentFeishu)).toBe('Widgets Bot · Frontend Bot')
  expect(accountRow(en.deploymentFeishuProblemLabel)).toBe(`${failedBotId}: ${en['setup.feishuCliFailed']}`)
  const bots = server.setup.accounts!.feishuBots
  bots[botId]!.name = 'Widgets Bot'
  await render()
  expect(accountRow(en.deploymentFeishu)).toBe('Widgets Bot (cli_bot) · Widgets Bot (front_app)')
  bots[botId]!.name = ''
  await render()
  expect(accountRow(en.deploymentFeishu)).toBe('Widgets Bot · ou_front')
  server.setup.accounts = { ...server.setup.accounts!, feishu: null, feishuBots: {} }
  await render()
  expect(accountRow(en.deploymentFeishu)).toBe(en.deploymentFeishuNone)
  expect(all('.dt-kv dd').filter(item => item.textContent?.includes(en['setup.feishuCliFailed']))).toHaveLength(1)
})

it('tells a dsh-superagent that is starting from a browser that cannot write on the Deployment page', async () => {
  const { form: shared, publish } = fakeForm()
  server.form = shared
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  const limit = () => field<HTMLInputElement>(zh.deploymentPromptMaxChars)
  expect(limit().disabled).toBe(false)
  // While dsh-superagent restarts, DSH stops serving its entry; the values come back editable once it is served again.
  await act(async () => { publish({ status: 'unavailable' }) })
  expect(text()).toContain(zh.deploymentUnavailable)
  expect(limit().disabled).toBe(true)
  await act(async () => { publish({ status: 'ready' }) })
  expect(limit().disabled).toBe(false)
  await act(async () => { publish({ mode: 'memory', status: 'unavailable', writable: false }) })
  expect(text()).toContain(zh.deploymentReadOnly)
})

it('reads the state every second after a setup check, until dsh-superagent stopped answering and answers again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await click(zh.setupCheck)
  const second = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle() }
  server.down = true
  await second()
  expect(text()).toContain(zh['setup.agentCliUnset'])
  server.down = false
  server.setup = { ...server.setup, problem: null }
  await second()
  expect(text()).not.toContain(zh['setup.agentCliUnset'])
  // Once it answers, the state is read every five seconds again.
  const reads = server.requests.filter(request => request.path === 'state').length
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) }); await settle()
  expect(server.requests.filter(request => request.path === 'state')).toHaveLength(reads)
})

it('ends a restart that never stopped answering after half a minute, and reads the state every five seconds again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  await click(zh.setupCheck)
  const reads = () => server.requests.filter(request => request.path === 'state').length
  const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }); await settle() }
  const before = reads()
  await advance(10_000)
  expect(reads() - before).toBeGreaterThanOrEqual(8)
  // The restart ends at 30 s; the state is read at once, then every five seconds.
  await advance(21_000)
  const ended = reads()
  await advance(3_000)
  expect(reads()).toBe(ended)
  await advance(2_000)
  expect(reads()).toBe(ended + 1)
})

it('shows build metadata, host update-status, and runs manual GHCR update checks', async () => {
  server.update = {
    current: {
      version: '0.1.0',
      commit: '1111111111111111111111111111111111111111',
      buildTime: '2026-11-26T00:00:00Z',
      image: 'ghcr.io/owner/dsh-superagent-prototype:edge',
    },
    hostStatus: {
      checkedAt: '2026-11-26T08:30:00Z',
      action: 'deferred',
      image: 'ghcr.io/owner/dsh-superagent-prototype:edge',
      currentImageId: 'sha256:old',
      targetImageId: 'sha256:new',
      upToDate: false,
      runningWorkers: 1,
      runtimeState: 'ready',
      rollbackTag: null,
      error: null,
    },
  }
  at({ page: 'settings', query: { group: 'deployment' } })
  await mount()
  expect(text()).toContain('v0.1.0')
  expect(text()).toContain('111111111111')
  expect(text()).toContain(zh['hostUpdateAction.deferred'])

  await click(zh.deploymentUpdateCheck)
  expect(server.requests.some(request => request.path === 'update/check' && request.method === 'POST')).toBe(true)
  expect(text()).toContain(zh.deploymentUpdateUpToDate)

  server.updateCheck = image => ({
    checkedAt: '2026-11-26T09:10:00Z',
    image: image || 'ghcr.io/owner/dsh-superagent-prototype:edge',
    state: 'update_available',
    currentCommit: '1111111111111111111111111111111111111111',
    remoteDigest: 'sha256:new-digest',
    remoteCommit: '2222222222222222222222222222222222222222',
    remoteCommitAt: '2026-11-26T09:00:00Z',
    remoteCommitMessage: 'feat: newer build',
  })
  await click(zh.deploymentUpdateCheck)
  expect(text()).toContain(zh.deploymentUpdateAvailable)
  expect(text()).toContain('222222222222')
  expect(text()).toContain('scripts/docker-auto-update update')
})
