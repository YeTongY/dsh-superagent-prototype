// @vitest-environment jsdom
// The Source status and settings.
import { act } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { projectSourceId } from '../src/project-source.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field, at } from './fixtures/panel.tsx'
import { server, problemOf, droppedReply } from './fixtures/panel-server.ts'

usePanel()
it('shows each Source\'s state on the Source status and opens its settings from a setup problem', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(document.querySelector('.dt-status-title')?.textContent).toBe(zh['statusTitle.source'])
  expect(all('.dt-form > .dt-list > .dt-row .dt-row-name').map(title => title.textContent)).toEqual(['飞书', 'GitHub'])
  expect(all('.dt-form > .dt-list > .dt-row')[0]!.querySelector('.dt-row-meta')?.textContent).toBe('24 小时收到 12已过滤 2最近活跃 ' + document.querySelector('.dt-row-meta time, .dt-row-meta .dt-lv:last-child .dt-lv-value')?.textContent)
  expect(text()).toContain(zh['sourceState.error'])
  expect(text()).toContain('socket closed')
  expect(all('.dt-card')).toHaveLength(0)
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset') }
  await remount()
  await click(zh['tab.source'])
  await click(zh.sourceOpenSettings)
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.source'])
  expect(document.getElementById('dt-source-github')!.textContent).toContain('环境检查未通过：尚未设置 GitHub CLI 路径。')
})

it('folds more than six chats into a line of their names', async () => {
  const chats = Array.from({ length: 7 }, (_, n) => ({ chatId: n ? `oc_c${n}` : 'oc_team', listen: 'all' as const }))
  server.settings.sources.feishu = { ...server.settings.sources.feishu!, config: { ...server.settings.sources.feishu!.config, chats } }
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['openSettingsBtn.source'], '.dt-status-head button'))
  await click(find('飞书', '.dt-scope-tab-name'))
  const summary = document.getElementById('dt-source-feishu')!.querySelector('.dt-rows-summary')!
  expect(summary.textContent).toBe(['团队群', 'oc_c1', 'oc_c2', 'oc_c3', 'oc_c4', 'oc_c5', 'oc_c6'].join('、'))
})

it('rereads the chats the bot has joined on request and says which are new, keeping unsaved edits', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['openSettingsBtn.source'], '.dt-status-head button'))
  await click(find('飞书', '.dt-scope-tab-name'))
  const feishu = () => document.getElementById('dt-source-feishu')!
  const button = () => [...feishu().querySelectorAll('button')].find(item => item.textContent === '刷新群列表')!
  await click([...feishu().querySelectorAll('button')].find(item => item.textContent === '添加')!)
  server.joining = { oc_new: '新群' }
  await click(button())
  expect(server.requests.find(request => request.path === 'sources/feishu/labels')).toMatchObject({ method: 'POST' })
  expect(document.querySelector('.dt-toast')?.textContent).toBe('列表已更新，新增：新群')
  // The row being added stays, and now offers the new chat.
  const pick = feishu().querySelectorAll('.dt-rows-item')[1]!.querySelector<HTMLSelectElement>('select[aria-label="选择机器人已加入的群"]')!
  expect([...pick.options].map(option => option.textContent)).toEqual(['选择机器人已加入的群', '另一个群', '新群'])
  await click(button())
  expect([...document.querySelectorAll('.dt-toast')].at(-1)?.textContent).toBe(zh.labelsCurrent)
  server.joinError = 'lark-cli: token expired'
  await click(button())
  expect([...document.querySelectorAll('.dt-toast')].at(-1)?.textContent).toBe('读取失败，保留原有列表：lark-cli: token expired')
  expect(button().disabled).toBe(false)
  // Only a field whose key column offers a refresh shows the button.
  await click(find('acme/widgets', '.dt-scope-tab-name'))
  expect([...document.getElementById('dt-source-github')!.querySelectorAll('button')].some(item => item.textContent === '刷新群列表')).toBe(false)
})

it('renders each Source\'s settings in its scope and saves one Source against its own revision', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['openSettingsBtn.source'], '.dt-status-head button'))
  expect(all('.dt-scope-tab .dt-scope-tab-name').map(item => item.textContent)).toEqual(['acme/widgets', '飞书'])
  await click(find('飞书', '.dt-scope-tab-name'))
  const feishu = document.getElementById('dt-source-feishu')!
  expect(feishu.textContent).toContain('监听的飞书群')
  await click([...feishu.querySelectorAll('button')].find(button => button.textContent === '添加')!)
  const rows = feishu.querySelectorAll('.dt-rows-item')
  // A saved chat shows its name; a row being added picks from the joined chats not yet configured.
  expect(rows[0]!.querySelector('.dt-row-label')?.textContent).toBe('团队群')
  expect(rows[0]!.querySelector('select[aria-label="选择机器人已加入的群"]')).toBeNull()
  const pick = rows[1]!.querySelector<HTMLSelectElement>('select[aria-label="选择机器人已加入的群"]')!
  expect([...pick.options].map(option => option.textContent)).toEqual(['选择机器人已加入的群', '另一个群'])
  await type(pick, 'oc_other')
  await type(rows[1]!.querySelector('select[aria-label="接收范围"]')!, 'all')
  await click('接收机器人私聊')
  await act(async () => { feishu.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.requests.find(request => request.path === 'settings/source:feishu')).toMatchObject({ method: 'PUT', body: { revision: 0,
    value: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }, { chatId: 'oc_other', listen: 'all' }],
      directMessages: false } } } })
  expect(server.settings.sources.feishu!.config).toMatchObject({ directMessages: false })
  await click(find('acme/widgets', '.dt-scope-tab-name'))
  const github = document.getElementById('dt-source-github')!
  await click('启用：GitHub')
  server.revisions['source:github'] = 5
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  // Another save changed nothing this draft changed, so the draft moves onto the newer revision and saves from there.
  expect(github.querySelector('.dt-savebar')?.textContent).toContain('设置已在别处更新，你的修改已自动合并到最新版本')
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.github).toMatchObject({ enabled: false })
  expect(server.revisions['source:github']).toBe(6)
})

it('shows project sessions on Connections status and only binding warnings inside Feishu settings', async () => {
  const githubProject = 'github-0123456789abcdef01234567'
  const gitlabProject = 'gitlab-89abcdef0123456789abcdef'
  server.projectOrchestrators = [
    { project_source_id: githubProject, repository: 'acme/one', host: 'github.com', session_id: 'router-one', status: 'running',
      enabled: true, ready: true },
    { project_source_id: gitlabProject, repository: 'team/two', host: 'gitlab.internal', session_id: 'router-two', status: 'missing',
      enabled: true, ready: true },
  ]
  const current = server.settings.sources.feishu!
  server.settings = { ...server.settings, sources: { ...server.settings.sources, feishu: { ...current, config: { ...current.config,
    chats: [
      { chatId: 'oc_one', projectSourceId: githubProject, listen: 'all' },
      { chatId: 'oc_two', projectSourceId: gitlabProject, listen: 'mentions' },
      { chatId: 'oc_unbound', listen: 'all' },
    ] } } } }
  await mount()
  await click(tab(zh['tab.source']))
  expect(text()).toContain(zh.projectOrchestratorsTitle)
  expect(text()).toContain('acme/one')
  expect(text()).toContain('gitlab.internal/team/two')
  expect(text()).toContain(zh.projectSessionRunning)
  expect(text()).toContain(zh.projectSessionMissing)

  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-body')!.textContent).not.toContain(zh.projectOrchestratorsTitle)
  await click(find('飞书', '.dt-scope-tab-name'))
  expect(text()).toContain(zh.feishuProjectBindingsTitle)
  expect(text()).toContain('oc_unbound')
  expect(text()).toContain(zh.projectBindingNotBound)
  expect(document.getElementById('dt-source-feishu')!.querySelectorAll('.dt-section-title')).toHaveLength(1)
})

it('adds GitHub and GitLab repositories from scoped settings via POST projects and switches into the new scope', async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  await click(zh.addProject)
  await type(field<HTMLInputElement>(zh.addProjectRepo), 'bad/refused')
  await click(zh.addProjectSubmit)
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('拒绝接入')

  await type(field<HTMLInputElement>(zh.addProjectRepo), 'acme/new-repo')
  await click(zh.addProjectSubmit)
  expect(server.requests.some(request => request.path === 'projects' && request.method === 'POST')).toBe(true)
  expect(document.querySelector('.dt-scope-banner')?.textContent).toContain('acme/new-repo')

  await click(zh.addProject)
  await click('GitLab')
  await type(field<HTMLInputElement>(zh.addProjectGitlabPath), 'team/service')
  await type(field<HTMLInputElement>(zh.addProjectHost), 'gitlab.example.com')
  await click(zh.addProjectSubmit)
  expect(document.querySelector('.dt-scope-banner')?.textContent).toContain('gitlab.example.com/team/service')
})

it('shows orchestrator auto-binding, inline Feishu chat bind/unbind, and repo policy inside a repository workspace', async () => {
  const repoId = 'github-0123456789abcdef01234567'
  server.settings = {
    ...server.settings,
    sources: {
      feishu: server.settings.sources.feishu!,
      [repoId]: { kind: 'github', enabled: true, config: { repository: 'acme/widgets', cli: 'gh' } },
    },
    policy: {
      ...server.settings.policy,
      sources: {
        ...server.settings.policy.sources,
        [repoId]: { allowed: [{ id: 'alice' }], admission: {} },
      },
    },
  }
  server.projectOrchestrators = [{
    project_source_id: repoId, repository: 'acme/widgets', host: 'github.com', session_id: 'router-widgets',
    status: 'idle', enabled: true, ready: true,
  }]
  await mount()
  await click(tab(zh['tab.settings']))
  expect(text()).toContain(zh.repoOrchestratorTitle)
  expect(text()).toContain('编排 · acme/widgets')
  expect(text()).toContain(zh.repoFeishuTitle)
  expect(text()).toContain(zh.repoPolicyTitle)

  await type(field<HTMLSelectElement>(zh.repoFeishuBindChat), 'oc_other')
  await click(zh.repoFeishuBindSubmit)
  expect(server.settings.sources.feishu!.config).toMatchObject({
    chats: expect.arrayContaining([{ chatId: 'oc_other', projectSourceId: repoId, listen: 'mentions' }]),
  })
  expect(text()).toContain('另一个群')

  await click(zh.repoFeishuUnbind)
  expect(server.settings.sources.feishu!.config).toMatchObject({
    chats: [{ chatId: 'oc_team', listen: 'mentions' }],
  })
})

it('shows the account each CLI signs in as, and keeps a saved CLI on screen while dsh-superagent restarts', async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  const github = document.getElementById('dt-source-github')!
  expect(github.textContent).toContain('当前账号 @agent-bot')
  const labels = () => [...github.querySelectorAll('label')].map(label => label.textContent)
  expect(labels()).toEqual(['监听的仓库', 'GitHub CLI 路径'])
  expect(field<HTMLInputElement>('监听的仓库').value).toBe('acme/widgets')
  // A fact describes the saved value, so an edited CLI shows none until it is saved.
  await type(field<HTMLInputElement>('GitHub CLI 路径'), 'gh-other')
  expect(github.textContent).not.toContain('当前账号 @agent-bot')
  await click(zh.discard)
  expect(github.textContent).toContain('当前账号 @agent-bot')
  await click([...github.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes(zh.advanced))!)
  expect(labels()).toEqual(['监听的仓库', 'GitHub CLI 路径', '轮询间隔 / 秒', '连续失败几次后报错'])
  await click(find('飞书', '.dt-scope-tab-name'))
  expect(document.getElementById('dt-source-feishu')!.textContent).toContain('当前机器人 Widgets Bot')
  await click(find('acme/widgets', '.dt-scope-tab-name'))
  await type(field<HTMLInputElement>('GitHub CLI 路径'), '/opt/bin/gh-agent')
  expect(document.getElementById('dt-source-github')!.textContent).toContain('保存后会重启服务：当前 2 个正在执行的工单会暂停并在重启后自动恢复。')
  await act(async () => { document.getElementById('dt-source-github')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources.github!.config).toMatchObject({ cli: '/opt/bin/gh-agent' })
  expect(text()).toContain(zh.savedRestarting)
  // The saved value stays, and the card's fields are disabled, until the saved revision returns with the restarted dsh-superagent.
  expect(field<HTMLInputElement>('GitHub CLI 路径').value).toBe('/opt/bin/gh-agent')
  expect(field('GitHub CLI 路径').matches(':disabled')).toBe(true)
  expect(sessionStorage.getItem('dsh-superagent/draft/master/source:github')).toBeNull()
})

it('points a setup problem at the settings that fix it', async () => {
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset'), accounts: null }
  // jsdom has no scrolling; mock scrollIntoView to record which card the link brings into view.
  const scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll
  await mount()
  expect(text()).toContain(zh.problemSetup)
  expect(text()).toContain(zh['setup.agentCliUnset'])
  // Nothing runs while setup waits, so the Executor says so instead of counting.
  expect(text()).toContain(zh.executorWaitingSetup)
  expect(all('.dt-stat').map(stat => stat.textContent)).not.toContain('执行中2 / 3')
  expect(text()).toContain('在「设置 › 仓库与关联」的当前仓库卡片修正并保存后会重新检查')
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(tab(zh['tab.settings']).getAttribute('aria-selected')).toBe('true')
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.source'])
  expect(document.getElementById('dt-source-github')!.textContent).toContain('环境检查未通过：尚未设置 GitHub CLI 路径。')
  delete (Element.prototype as Partial<Element>).scrollIntoView
  await click(find(zh['settingsGroup.deployment'], '.dt-settings-link'))
  expect(text()).toContain('环境检查未通过：尚未设置 GitHub CLI 路径。')
  // After a fix outside dsh-superagent, a check runs setup again.
  await click(zh.setupCheck)
  expect(server.requests.filter(request => request.path === 'setup/check')).toEqual([{ path: 'setup/check', method: 'POST' }])
  expect(text()).toContain(zh.setupChecking)
  server.setup = { ...server.setup, problem: problemOf('gitTooOld') }
  await remount()
  await click(zh['tab.overview'])
  await click(find(zh.problemSetup, 'button, a, [role="button"]'))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.deployment'])
  expect(text()).toContain('环境检查未通过：git 未读取 dsh-superagent 写入的 github.com 凭据配置')
})

it('shows a failed Feishu bot check as a problem of the Feishu Source only, with a check after a fix outside dsh-superagent', async () => {
  server.setup = { ...server.setup, feishuProblem: problemOf('feishuBotNotReady', { app: 'cli_bot', status: 'missing' }),
    accounts: { ...server.setup.accounts!, feishu: null } }
  await mount()
  expect(text()).toContain(zh.problemSetupFeishu)
  expect(text()).not.toContain('飞书 连接异常')
  await click(find(zh.problemSetupFeishu, 'button, a, [role="button"]'))
  const feishu = document.getElementById('dt-source-feishu')!
  expect(feishu.textContent).toContain('环境检查未通过：应用 cli_bot 的机器人状态为 missing：请使用 lark-cli 配置应用密钥。')
  // dsh-superagent runs meanwhile, so checking again asks first: the restart interrupts running Executor Sessions.
  await click([...feishu.querySelectorAll('button')].find(button => button.textContent === zh.setupCheck)!)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('重新检查会重启服务：当前 2 个进行中的工单将暂停')
  expect(server.requests.some(request => request.path === 'setup/check')).toBe(false)
  await click(zh.confirm)
  expect(server.requests.some(request => request.path === 'setup/check')).toBe(true)
  await click(tab(zh['tab.source']))
  // The Source's state carries the problem once, not again as its health.
  expect(all('.dt-form > .dt-list > .dt-row')[0]!.textContent?.match(/cli_bot 的机器人状态为 missing/g)).toHaveLength(1)
})

it('leaves Feishu out of a GitHub-only deployment', async () => {
  server.setup = { ...server.setup, accounts: { ...server.setup.accounts!, feishu: null } }
  server.settings = { ...server.settings, sources: { ...server.settings.sources, feishu: { enabled: false, config: {} } } }
  at({ page: 'settings', query: { group: 'prompts' } })
  await mount()
  await click(tab(zh.promptViewFull))
  expect([...field<HTMLSelectElement>(zh.promptPreviewTarget).options].map(option => option.textContent)).toEqual([zh['promptRole.orchestrator'],
    zh['promptRole.worker'], 'dsh-superagent-github'])
})

it('shows the Sources waiting for the deployment check, and the problem on the Source that fixes it, with its link', async () => {
  server.setup = { ...server.setup, problem: problemOf('repositoryUnset'), accounts: null }
  await mount()
  await click(zh['tab.source'])
  const rows = all('.dt-form > .dt-list > .dt-row')
  // The GitHub Source is where the problem is fixed, so it shows the error; Feishu waits.
  expect(rows.map(row => row.querySelector('.dt-status-text')?.textContent)).toEqual(['等待环境检查', '异常'])
  expect(text()).not.toContain('Waiting for setup')
  expect(rows[1]!.textContent).toContain('环境检查未通过：GitHub 尚未填写监听的仓库路径。')
  await click(find(zh.sourceOpenSettings, '.dt-row button'))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['settingsGroup.source'])
})

it('shows a Source\'s health in the interface language, and a diagnostic as reported', async () => {
  server.health = { github: { state: 'error', detail: '3 consecutive failed polls; last: EOF', code: 'pollFailures', values: { count: '3',
    error: 'EOF' } } }
  await mount()
  await click(zh['tab.source'])
  const github = all('.dt-form > .dt-list > .dt-row').find(row => row.querySelector('.dt-row-name')?.textContent === 'GitHub')!
  expect(github.textContent).toContain('GitHub 仓库：连续 3 次拉取失败，最近错误：EOF')
  expect(github.textContent).not.toContain('consecutive')
  const feishu = all('.dt-form > .dt-list > .dt-row').find(row => row.querySelector('.dt-row-name')?.textContent === '飞书')!
  expect(feishu.querySelector('.dt-mono')?.textContent).toBe('socket closed')
})

it('shows a refused Source save with the output of the tool that failed on its own line', async () => {
  await mount()
  await click(zh['tab.source'])
  await click(find(zh['openSettingsBtn.source'], '.dt-status-head button'))
  await click(find('飞书', '.dt-scope-tab-name'))
  const feishu = document.getElementById('dt-source-feishu')!
  await type(field<HTMLInputElement>('机器人 lark-cli 路径'), 'lark-broken')
  await act(async () => { feishu.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(feishu.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe('机器人 lark-cli 不可用。\nlark-cli: app secret missing')
})

it('shows a setup problem on its Source card within one read of the settings, which the settings groups share', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const card = () => document.getElementById('dt-source-github')!
  expect(card().textContent).not.toContain(zh['setup.agentCliUnset'])
  server.setup = { ...server.setup, problem: problemOf('agentCliUnset') }
  // The settings are read every five seconds, as the state is; the Source settings do not read the Source status.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) }); await settle()
  expect(server.requests.filter(request => request.path === 'settings')).toHaveLength(2)
  expect(server.requests.some(request => request.path === 'sources')).toBe(false)
  expect(card().textContent).toContain(zh['setup.agentCliUnset'])
})

it('lists the messages a Source did not send in the last day under it, newest first, with why and where they belong', async () => {
  // Include a drop older than 24h (m0) and one with a missing thread (m1).
  server.dropped = [droppedReply('m3', 1, 'feishu', 'channelGone', { ticket: { id: 't1', title: '修复回归' } }),
    droppedReply('m2', 3, 'feishu', 'channelIgnored'), droppedReply('m1', 4, 'feishu', 'channelGone', { thread: false }),
    droppedReply('m0', 30, 'feishu', 'channelGone'), droppedReply('g0', 2, 'github', 'channelGone')]
  await mount()
  await click(zh['tab.source'])
  const [feishu, github] = all('.dt-form > .dt-list > .dt-row')
  const disclosure = (scope: Element) =>
    [...scope.querySelectorAll<HTMLElement>('[data-disclosure-row]')].find(row => row.textContent?.includes(zh.sourceDroppedTitle))!
  await click(disclosure(feishu!))
  const rows = [...feishu!.querySelectorAll('.dt-disclosure-body .dt-row')].map(row => [row.querySelector('.dt-row-title')?.textContent,
    row.querySelector('.dt-tag')?.textContent, row.querySelector('button')?.textContent])
  expect(rows).toEqual([['Reply m3', zh['reason.channelGone'], '修复回归'],
    ['Reply m2', zh['reason.channelIgnored'], zh['term.thread']], ['Reply m1', zh['reason.channelGone'], undefined]])
  expect(github!.textContent).toContain(`${zh.sourceDroppedTitle} 1`)
  await click(find('修复回归', '.dt-disclosure-body button'))
  expect(tab(zh['tab.execution']).getAttribute('aria-selected')).toBe('true')
  await remount()
  await click(zh['tab.source'])
  await click(disclosure(document.body))
  // A Feishu Channel names its chat; the link opens the Thread of the message it answers, which the host found.
  await click(find(zh['term.thread'], '.dt-disclosure-body button'))
  expect(server.requests.some(request => request.path.startsWith('threads/feishu:oc_1:om_root'))).toBe(true)
  expect(text()).not.toContain(zh.threadNotFound)
})

it('takes no space for messages that were all sent', async () => {
  await mount()
  await click(zh['tab.source'])
  expect(text()).not.toContain(zh.sourceDroppedTitle)
})

it('reads the settings again as soon as dsh-superagent answers after a save restarted it', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  await type(field<HTMLInputElement>('GitHub CLI 路径'), '/opt/bin/gh-agent')
  const github = document.getElementById('dt-source-github')!
  await act(async () => { github.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(field('GitHub CLI 路径').matches(':disabled')).toBe(true)
  // dsh-superagent restarts: DSH answers with empty 404s, then it answers again.
  server.down = true
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  server.down = false
  const reads = server.requests.filter(request => request.path === 'settings').length
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await settle()
  expect(server.requests.filter(request => request.path === 'settings').length).toBeGreaterThan(reads)
  expect(field('GitHub CLI 路径').matches(':disabled')).toBe(false)
  expect(field<HTMLInputElement>('GitHub CLI 路径').value).toBe('/opt/bin/gh-agent')
})

it('adds a Feishu bot from settings, reports validation failure, and opens its scope after creation', async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  await click(zh.addFeishuBot)
  expect(document.querySelector('[role="dialog"] .dt-hint')?.textContent).toBe(zh.addFeishuBotHint)
  expect(all('[role="dialog"] input').map(input => input.getAttribute('placeholder'))).toEqual([
    zh.addFeishuBotNamePlaceholder, 'lark-cli', '/srv/superagent/lark/bot-a/config', '/srv/superagent/lark/bot-a/data',
  ])
  await type(field<HTMLInputElement>(zh.addFeishuBotName), '前端助手')
  await type(field<HTMLInputElement>(zh.addFeishuBotCli), '/usr/bin/lark-cli-front')
  await type(field<HTMLInputElement>(zh.addFeishuBotConfigDir), '/srv/superagent/lark/front/config')
  await type(field<HTMLInputElement>(zh.addFeishuBotDataDir), '/srv/superagent/lark/front/data')
  server.feishuBotError = 'lark-cli 探测失败'
  await click(zh.addFeishuBotSubmit)
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('lark-cli 探测失败')
  await click(zh.cancel)
  await click(zh.addFeishuBot)
  expect(document.querySelector('[role="dialog"] [role="alert"]')).toBeNull()
  expect(field<HTMLInputElement>(zh.addFeishuBotName).value).toBe('前端助手')
  delete server.feishuBotError
  await click(zh.addFeishuBotSubmit)
  const botId = Object.keys(server.settings.sources).find(id => id.startsWith('feishu-'))!
  expect(server.requests.find(request => request.path === 'feishu-bots')).toMatchObject({ method: 'POST', body: {
    enabled: true, config: { name: '前端助手', cli: '/usr/bin/lark-cli-front', configDir: '/srv/superagent/lark/front/config',
      dataDir: '/srv/superagent/lark/front/data' },
  } })
  expect(document.querySelector('.dt-scope-banner')?.textContent).toContain('前端助手')
  expect([...document.querySelectorAll<HTMLElement>('.dt-scope-tab')].find(item => item.getAttribute('aria-selected') === 'true')?.textContent)
    .toContain('前端助手')
  expect(server.requests.some(request => request.path === `settings/source:${botId}`)).toBe(false)
})

it('manages chat and direct-message bindings across bot scopes without writing another bot configuration', async () => {
  const repoId = 'github'
  const secondId = 'feishu-0123456789abcdef01234567'
  const first = server.settings.sources.feishu!
  const secondConfig = feishuKind.schema.parse({ name: '前端助手', cli: '/usr/bin/lark-cli-front', directMessages: true,
    directProjectSourceId: repoId, chats: [{ chatId: 'oc_front', projectSourceId: repoId, listen: 'all' }] })
  server.settings = { ...server.settings, sources: { ...server.settings.sources,
    feishu: { ...first, config: { ...first.config, chats: [{ chatId: 'oc_team', projectSourceId: repoId, listen: 'mentions' }] } },
    [secondId]: { kind: 'feishu', enabled: true, config: secondConfig },
    [repoId]: { kind: 'github', enabled: true, config: { repository: 'acme/widgets', cli: 'gh-agent' } },
  }, policy: { ...server.settings.policy, sources: { ...server.settings.policy.sources,
    [secondId]: { allowed: [], admission: {} } } } }
  server.setup = { ...server.setup, accounts: { ...server.setup.accounts!, feishuBots: { ...server.setup.accounts!.feishuBots,
    [secondId]: { appId: 'front_app', brand: 'feishu', botId: 'ou_front', name: '前端助手' } } } }
  server.joinedByBot = { [secondId]: { oc_next: '待绑定群' } }
  server.projectOrchestrators = [{ project_source_id: repoId, repository: 'acme/widgets', session_id: 'router-widgets',
    status: 'running', enabled: true, ready: true }]
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find('acme/widgets', '.dt-scope-tab-name'))
  const repoCard = [...document.querySelectorAll('.dt-card')].find(card => card.textContent?.includes(zh.repoFeishuTitle))!
  expect(repoCard.textContent).toContain('团队群')
  expect(repoCard.textContent).toContain('oc_team')
  expect(repoCard.textContent).toContain('另一个群')
  expect(repoCard.textContent).toContain('oc_front')
  expect(repoCard.textContent).toContain('前端助手')
  expect(repoCard.textContent).toContain(zh.repoFeishuDirectTitle)
  const botPicker = repoCard.querySelector<HTMLSelectElement>(`select[aria-label="${zh.repoFeishuSelectBot}"]`)!
  await type(botPicker, secondId)
  await click(find(zh.repoFeishuRefreshChats, '.dt-card button'))
  expect(server.requests.find(request => request.path === `sources/${secondId}/labels`)).toMatchObject({ method: 'POST' })
  expect(repoCard.textContent).toContain('待绑定群')
  const chatPicker = repoCard.querySelector<HTMLSelectElement>(`select[aria-label="${zh.repoFeishuBindChat}"]`)!
  await type(chatPicker, 'oc_next')
  await click(find(zh.repoFeishuBindSubmit, '.dt-card button'))
  expect(server.settings.sources[secondId]!.config).toMatchObject({ chats: expect.arrayContaining([
    { chatId: 'oc_next', projectSourceId: repoId, listen: 'mentions' },
  ]) })
  expect(server.requests.find(request => request.path === `settings/source:${secondId}`)).toMatchObject({ method: 'PUT' })
  expect(server.requests.some(request => request.path === 'settings/source:feishu')).toBe(false)
  await click(zh.repoFeishuManageGlobal)
  const botCard = document.getElementById(`dt-source-${secondId}`)!
  expect(botCard.querySelector('.dt-card-sub')?.textContent).toBe('前端助手')
  const directProject = field<HTMLSelectElement>('私聊关联仓库')
  expect(directProject).toBeInstanceOf(HTMLSelectElement)
  expect(directProject.value).toBe(repoId)
  expect(directProject.options[0]?.textContent).toBe('不指定（仅单仓库时自动兼容）')
  await type(directProject, '')
  await act(async () => { botCard.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources[secondId]!.config).toMatchObject({ directMessages: true })
  expect(server.settings.sources[secondId]!.config.directProjectSourceId).toBeUndefined()
  expect(server.requests.filter(request => request.path === `settings/source:${secondId}` && request.method === 'PUT')).toHaveLength(2)
  await type(directProject, repoId)
  await act(async () => { botCard.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.sources[secondId]!.config.directProjectSourceId).toBe(repoId)
  const policyCard = [...document.querySelectorAll<HTMLFormElement>('.dt-card')]
    .find(card => card.textContent?.includes(zh.feishuPolicyTitle))!
  await click([...policyCard.querySelectorAll<HTMLButtonElement>('.dt-part button')].find(button => button.textContent === '添加')!)
  const member = policyCard.querySelector('.dt-part .dt-rows-item:last-child')!
  await type(member.querySelector<HTMLInputElement>('input[aria-label="open_id"]')!, 'ou_front_member')
  await type(member.querySelector<HTMLInputElement>('input[aria-label="备注名"]')!, '前端成员')
  await act(async () => { policyCard.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.policy.sources[secondId]!.allowed).toContainEqual({ id: 'ou_front_member', name: '前端成员' })
  expect(server.settings.policy.sources.feishu!.allowed).toEqual([{ id: 'ou_alice', name: 'Alice' }])
})

it('distinguishes Feishu bots on the connection status page when several are configured', async () => {
  const botId = 'feishu-0123456789abcdef01234567'
  const unnamedId = 'feishu-aaaaaaaaaaaaaaaaaaaaaaaa'
  server.settings.sources[botId] = { kind: 'feishu', enabled: true, config: { name: '前端助手', cli: 'lark-cli-front', chats: [] } }
  server.settings.sources[unnamedId] = { kind: 'feishu', enabled: false, config: { cli: 'lark-cli' } }
  server.setup = { ...server.setup, accounts: { ...server.setup.accounts!, feishuBots: { ...server.setup.accounts!.feishuBots,
    [botId]: { appId: 'front_app', brand: 'feishu', botId: 'ou_front', name: '前端助手' } } } }
  await mount()
  await click(tab(zh['tab.source']))
  expect(all('.dt-row-name').map(item => item.textContent)).toContain('飞书')
  expect(all('.dt-row-title .dt-card-sub').map(item => item.textContent)).toEqual(['Widgets Bot', '前端助手', unnamedId])
})

it('shows a labelled direct-message repository dropdown only when needed, even with long repository names', async () => {
  const projects = ['acme/first-repository-with-a-long-name', 'acme/second-repository-with-a-long-name',
    'acme/third-repository-with-a-long-name'].map(project => {
    const id = projectSourceId('github', 'github.com', project)
    return { id, project, provider: 'github' as const, host: 'github.com', cli: 'gh', login: 'agent', noreply: '' }
  })
  server.projects = Object.fromEntries(projects.map(project => [project.id, project]))
  server.settings.sources.feishu!.config.directMessages = false
  at({ page: 'settings', query: { group: 'source' } })
  await mount(en)
  await click(find('Feishu', '.dt-scope-tab-name'))
  const label = 'Direct-message repository'
  expect(all('#dt-source-feishu label').some(item => item.textContent === label)).toBe(false)
  await click('Direct messages')
  const dropdown = field<HTMLSelectElement>(label)
  expect(dropdown).toBeInstanceOf(HTMLSelectElement)
  expect(dropdown.options[0]!.textContent).toBe('Unset (single-repo compatibility only)')
  expect([...dropdown.options].slice(1).map(option => option.textContent).sort()).toEqual(projects
    .map(project => `${project.project} (GitHub)`).sort())
  await type(dropdown, projects[1]!.id)
  await click('Direct messages')
  expect(field<HTMLSelectElement>(label).value).toBe(projects[1]!.id)
  await type(dropdown, '')
  expect(document.getElementById(dropdown.id)).toBeNull()
})

it('keeps short Source selects segmented and switches longer ones to a dropdown automatically', async () => {
  at({ page: 'settings', query: { group: 'source' } })
  await mount(en)
  await click(find('Feishu', '.dt-scope-tab-name'))
  const label = 'Other chats (legacy)'
  expect(document.querySelector(`[role="tablist"][aria-label="${label}"]`)?.querySelectorAll('[role="tab"]')).toHaveLength(2)
  const original = feishuKind.fieldsFor!.bind(feishuKind)
  const fields = vi.spyOn(feishuKind, 'fieldsFor').mockImplementation((deployment, config) => original(deployment, config).map(field =>
    field.key === 'otherChats' && field.type === 'select' ? { ...field, options: [...field.options,
      { value: 'option3', label: { zh: '选项三', en: 'Option three' } }, { value: 'option4', label: { zh: '选项四', en: 'Option four' } },
    ] } : field))
  onTestFinished(() => { fields.mockRestore() })
  await remount(en)
  await click(find('Feishu', '.dt-scope-tab-name'))
  expect(field<HTMLSelectElement>(label).options).toHaveLength(4)
})

it.each(['disabled', 'setup problem', 'becomes unavailable'] as const)('uses the healthy bot for chat binding and refresh when the default is %s',
  async state => {
    const botId = 'feishu-0123456789abcdef01234567'
    if (state === 'disabled') server.settings.sources.feishu!.enabled = false
    if (state === 'setup problem') server.setup.feishuProblems = { feishu: problemOf('feishuCliFailed') }
    server.settings.sources[botId] = { kind: 'feishu', enabled: true, config: { name: '健康助手', cli: 'lark-cli' } }
    server.joiningByBot = { [botId]: { oc_next: '新群' } }
    at({ page: 'settings', query: { group: 'source' } })
    await mount()
    const refresh = () => click(zh.repoFeishuRefreshChats)
    if (state === 'becomes unavailable') {
      expect(field<HTMLSelectElement>(zh.repoFeishuSelectBot).value).toBe('feishu')
      server.setup.feishuProblems = { feishu: problemOf('feishuCliFailed') }
      await refresh()
      expect(server.requests.some(request => request.path === 'sources/feishu/labels')).toBe(true)
    }
    expect(document.querySelector(`select[aria-label="${zh.repoFeishuSelectBot}"]`)).toBeNull()
    await refresh()
    expect(server.requests.find(request => request.path === `sources/${botId}/labels`)).toMatchObject({ method: 'POST' })
    await type(field<HTMLSelectElement>(zh.repoFeishuBindChat), 'oc_next')
    await click(zh.repoFeishuBindSubmit)
    expect(server.settings.sources[botId]!.config.chats).toEqual([{ chatId: 'oc_next', projectSourceId: 'github', listen: 'mentions' }])
    expect(server.requests.some(request => request.method === 'PUT' && request.path === 'settings/source:feishu')).toBe(false)
    await click(zh.repoFeishuManageGlobal)
    expect(document.getElementById(`dt-source-${botId}`)).not.toBeNull()
  })

it.each(['selected', 'manual'] as const)('keeps a failed %s binding draft in its original repository workspace', async method => {
  server.settings.sources.gitlab = { kind: 'gitlab', enabled: true, config: { host: 'gitlab.com', repository: 'team/other', cli: 'glab' } }
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const chatPicker = () => field<HTMLSelectElement>(zh.repoFeishuBindChat)
  const selected = method === 'manual' ? '__manual__' : 'oc_other'
  await type(chatPicker(), selected)
  if (method === 'manual') await type(field<HTMLInputElement>(zh.repoFeishuChatIdInput), 'oc_manual')
  await type(field<HTMLSelectElement>(zh.repoFeishuNewListen), 'all')
  server.revisions['source:feishu'] = 1
  await click(zh.repoFeishuBindSubmit)
  expect(document.querySelector('.dt-card [role="alert"]')?.textContent).toBe('Settings changed. Reload before saving.')
  expect(chatPicker().value).toBe(selected)
  if (method === 'manual') expect(field<HTMLInputElement>(zh.repoFeishuChatIdInput).value).toBe('oc_manual')
  await click(find('team/other', '.dt-scope-tab-name'))
  expect(document.querySelector('.dt-card [role="alert"]')).toBeNull()
  expect(chatPicker().value).toBe('')
  expect(field<HTMLSelectElement>(zh.repoFeishuNewListen).value).toBe('mentions')
  await type(chatPicker(), '__manual__')
  expect(field<HTMLInputElement>(zh.repoFeishuChatIdInput).value).toBe('')
})

it('offers only unbound chats, rebindable chats and disabled cross-bot conflicts, with both pickers sized for the row', async () => {
  const botId = 'feishu-0123456789abcdef01234567'
  server.settings.sources.feishu!.config.chats = [{ chatId: 'oc_team', projectSourceId: 'github', listen: 'mentions' }]
  server.settings.sources.gitlab = { kind: 'gitlab', enabled: true, config: { host: 'gitlab.com', repository: 'team/other', cli: 'glab' } }
  server.settings.sources[botId] = { kind: 'feishu', enabled: true, config: { name: '前端助手', cli: 'lark-cli', chats: [
    { chatId: 'oc_current', projectSourceId: 'github', listen: 'mentions' }, { chatId: 'oc_other', projectSourceId: 'gitlab', listen: 'all' },
  ] } }
  server.joinedByBot = { [botId]: { oc_current: '当前群', oc_free: '未绑定群' } }
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  const botPicker = field<HTMLSelectElement>(zh.repoFeishuSelectBot)
  await type(botPicker, botId)
  const chatPicker = field<HTMLSelectElement>(zh.repoFeishuBindChat)
  const option = (id: string) => [...chatPicker.options].find(item => item.value === id)
  expect(option('oc_current')).toBeUndefined()
  expect(option('oc_free')).toMatchObject({ textContent: '未绑定群', disabled: false })
  expect(option('oc_other')).toMatchObject({ textContent: '另一个群（当前绑定：team/other）', disabled: false })
  expect(option('oc_team')).toMatchObject({ textContent: '团队群（Widgets Bot 已将此群绑定到当前仓库，无法重复绑定）', disabled: true })
  expect(all('.dt-repo-bind-row > .dt-select:not(.dt-inline-select)')).toEqual([botPicker, chatPicker])
  expect(field<HTMLSelectElement>(zh.repoFeishuNewListen).matches('.dt-repo-bind-row > .dt-inline-select')).toBe(true)
  await type(chatPicker, '__manual__')
  await type(field<HTMLInputElement>(zh.repoFeishuChatIdInput), 'oc_team')
  await click(zh.repoFeishuBindSubmit)
  expect(document.querySelector('.dt-card [role="alert"]')?.textContent).toContain('Widgets Bot')
  expect(server.requests.some(request => request.method === 'PUT')).toBe(false)
  await type(chatPicker, 'oc_other')
  await click(zh.repoFeishuBindSubmit)
  expect(server.settings.sources[botId]!.config.chats).toContainEqual({ chatId: 'oc_other', projectSourceId: 'github', listen: 'mentions' })
})

it('offers the bot setup action only when there is an installed bot to configure', async () => {
  server.settings.sources.feishu!.enabled = false
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  expect(text()).toContain(zh.repoFeishuNeedBot)
  await click(zh.repoFeishuSetupBot)
  expect(document.getElementById('dt-source-feishu')).not.toBeNull()
  delete server.settings.sources.feishu
  await remount()
  expect(text()).toContain(zh.repoFeishuNeedBot)
  expect(text()).not.toContain(zh.repoFeishuSetupBot)
  expect(text()).not.toContain(zh.repoFeishuManageGlobal)
})

it('groups linked repositories by bot and localizes multi-bot warnings even before bot identity is ready', async () => {
  const botId = 'feishu-0123456789abcdef01234567'
  server.settings.sources.feishu!.config.chats = ['oc_team', 'oc_other', 'oc_third']
    .map(chatId => ({ chatId, projectSourceId: 'github', listen: 'mentions' }))
  server.settings.sources.gitlab = { kind: 'gitlab', enabled: true, config: { host: 'gitlab.com', repository: 'team/other', cli: 'glab' } }
  server.settings.sources[botId] = { kind: 'feishu', enabled: true, config: { name: 'Pending Bot', cli: 'lark-cli',
    directMessages: true, directProjectSourceId: 'github' } }
  const emptyRepoId = projectSourceId('github', 'github.com', 'acme/empty')
  server.settings.sources[emptyRepoId] = { kind: 'github', enabled: true, config: { repository: 'acme/empty', cli: 'gh' } }
  server.settings.sources.feishu!.config.directProjectSourceId = 'gitlab'
  server.setup.feishuProblems = { [botId]: problemOf('feishuCliFailed') }
  at({ page: 'settings', query: { group: 'source' } })
  await mount(en)
  const scopeTab = (name: string) => find(name, '.dt-scope-tab-name').closest('[role="tab"]')!
  const tags = (name: string) => [...scopeTab(name).querySelectorAll('.dt-tag')].map(tag => tag.textContent)
  expect(tags('acme/widgets')).toEqual(['GitHub', '3 chats', en.feishuDirectChat])
  expect(tags('team/other')).toEqual(['GitLab', en.feishuDirectChat])
  expect(tags('acme/empty')).toEqual(['GitHub'])
  expect(tags('Widgets Bot')).toEqual(['3 chats', en.feishuBot])
  expect(tags('Pending Bot')).toEqual([en.feishuBot])
  const warnings = all('.dt-section').filter(section => section.querySelector('.dt-section-name')?.textContent === en.feishuProjectBindingsTitle)
  expect(warnings).toHaveLength(1)
  const warningRows = [...warnings[0]!.querySelectorAll('.dt-row')]
  expect(warningRows).toHaveLength(4)
  expect(warningRows[0]?.querySelector('.dt-lv-value')?.textContent).toBe('Widgets Bot')
  expect(warningRows.at(-1)?.querySelector('.dt-row-title')?.textContent).toBe(en.feishuDirectChat)
  expect(warningRows.at(-1)?.querySelector('.dt-row-title .dt-mono')).toBeNull()
  expect(warningRows.at(-1)?.querySelector('.dt-lv-value')?.textContent).toBe('Pending Bot')
  expect(all('.dt-card .dt-list .dt-row-meta .dt-inline-btn').map(button => button.textContent)).toEqual(Array(3).fill('Widgets Bot'))
  await click(find('Pending Bot', '.dt-card .dt-section .dt-actions button'))
  const info = () => find(en.feishuLinkedRepos, '.dt-card .dt-actions .dt-hint').closest('.dt-card')!
  expect(info().querySelector('.dt-row-meta')).toBeNull()
  expect(info().querySelector('button')?.textContent).toBe(`acme/widgets${en.feishuDirectChat}`)
  expect(document.querySelector('.dt-scope-banner .dt-tag')?.textContent).toBe(en.feishuBot)
  await click(info().querySelector('button')!)
  expect(scopeTab('acme/widgets').getAttribute('aria-selected')).toBe('true')
  await click(scopeTab('Widgets Bot') as HTMLElement)
  expect([...info().querySelectorAll('button')].map(button => button.textContent)).toEqual(['acme/widgets3 chats', `team/other${en.feishuDirectChat}`])
  expect([...info().querySelectorAll('.dt-row-meta .dt-lv-label')].map(label => label.textContent)).toEqual([en.feishuAppId, en.feishuOpenId])
})
