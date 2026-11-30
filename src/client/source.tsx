/** Source status view (health, project orchestrators, filtered/dropped messages) and Repository-scoped Settings workspace. */
import { useEffect, useState, type FormEvent } from 'react'
import type { FieldSpec } from '../sources/kind.ts'
import { usePoll, type DroppedReply, type ProjectOrchestratorView, type SourceStatusRow, type SourceView } from './api.ts'
import { Button, DisclosureRow, Dot, Icon, InfoTip, Input, Modal, SegmentedControl, Switch, Tag } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { SourcePart } from './eval.tsx'
import { sourceMark } from './marks.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { setupPage, settingsRoute, type Route } from './route.ts'
import { ConfigHistory, Field, Fields, SourceField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { actorName, errorText, healthText, localized, readableMarkers, reasonLabel, sourceLabel, valueLabel, when } from './text.ts'
import { CheckSetupButton, Hint, LabelValue, LoadState, Section, SessionButton, SetupMessage, StatusHead, When } from './widgets.tsx'

type FeishuChat = { chatId: string; projectSourceId?: string; listen?: 'mentions' | 'all' }

function isRepoSource(source: SourceView): boolean {
  return source.kind === 'github' || source.kind === 'gitlab'
}

function sourceRepoPath(source: SourceView): string {
  const repo = typeof source.value.config.repository === 'string' ? source.value.config.repository.trim() : ''
  const host = typeof source.value.config.host === 'string' ? source.value.config.host.trim() : ''
  if (!repo) return ''
  return host && host !== 'github.com' && host !== 'gitlab.com' ? `${host}/${repo}` : repo
}

function sourceScopeName(t: ReturnType<typeof usePanel>['t'], source: SourceView): string {
  return sourceRepoPath(source) || localized(t, source.title)
}

function configuredBotName(source: SourceView): string {
  return typeof source.value.config.name === 'string' ? source.value.config.name.trim() : ''
}

function feishuBotName(t: ReturnType<typeof usePanel>['t'], source: SourceView, showResolvedName = true): string {
  return configuredBotName(source) || (showResolvedName ? source.bot?.name : undefined)
    || (source.id === 'feishu' ? localized(t, source.title) : source.id)
}

function channelDot(source: SourceView): 'done' | 'warning' | 'error' {
  if (source.problem) return 'error'
  if (!source.installed || !source.value.enabled || source.projectBindings?.some(binding => binding.problem)) return 'warning'
  return 'done'
}

function feishuChats(source: SourceView): FeishuChat[] {
  return Array.isArray(source.value.config.chats)
    ? (source.value.config.chats as FeishuChat[]).filter(chat => typeof chat.chatId === 'string' && chat.chatId) : []
}

function feishuChatRepo(source: SourceView, chat: FeishuChat): string | undefined {
  return chat.projectSourceId ?? source.projectBindings?.find(binding => binding.chat_id === chat.chatId && !binding.direct)?.project_source_id
}

function hasDirectBinding(source: SourceView, repoId: string): boolean {
  return source.value.config.directMessages === true && source.value.config.directProjectSourceId === repoId
}

function orchestratorStateKey(item: ProjectOrchestratorView) {
  return !item.enabled ? 'projectSessionDisabled' as const
    : !item.ready ? 'projectSessionNotReady' as const
      : item.status === 'running' ? 'projectSessionRunning' as const
        : item.status === 'error' ? 'projectSessionError' as const
          : item.status === 'missing' ? 'projectSessionMissing' as const : 'projectSessionIdle' as const
}

function orchestratorDotState(item?: ProjectOrchestratorView): 'done' | 'ongoing' | 'warning' | 'error' {
  if (!item || !item.enabled || !item.ready) return 'warning'
  if (item.status === 'error') return 'error'
  if (item.status === 'running') return 'ongoing'
  return 'done'
}

function ProjectOrchestrators({ items }: { items: ProjectOrchestratorView[] }) {
  const { t } = usePanel()
  return <Section title={t('projectOrchestratorsTitle')} count={items.length} hint={t('projectOrchestratorsHint')}>
    {items.length ? <ul className="dt-list">{items.map(item => <li key={item.project_source_id} className="dt-row">
      <Dot state={orchestratorDotState(item)} />
      <div className="dt-row-main">
        <div className="dt-row-title" title={item.project_source_id}>
          <span>{item.host && item.host !== 'github.com' ? `${item.host}/` : ''}{item.repository}</span>
        </div>
        <div className="dt-row-meta">
          <Tag tone={!item.enabled || !item.ready || item.status === 'error' ? 'warning' : 'neutral'}>{t(orchestratorStateKey(item))}</Tag>
          {item.error && <span className="dt-error dt-clamp">{item.error}</span>}
        </div>
      </div>
      <div className="dt-row-actions">
        <SessionButton sessionId={item.session_id} label={t('openProjectSession')} variant="outline" />
      </div>
    </li>)}</ul> : <Hint>{t('projectOrchestratorsEmpty')}</Hint>}
  </Section>
}

function FeishuBindingProblems({ sources, repoId }: { sources: SourceView[]; repoId?: string }) {
  const { t } = usePanel()
  const problems = sources.flatMap(source => (source.projectBindings ?? []).filter(row => row.problem
    && (!repoId || row.project_source_id === repoId)).map(row => ({ source, row })))
  if (!problems.length) return null
  const problemLabel = (problem: NonNullable<(typeof problems)[number]['row']['problem']>) => {
    const keys = {
      project_not_bound: 'projectBindingNotBound', project_not_ready: 'projectBindingNotReady',
      project_unknown: 'projectBindingUnknown', project_binding_ambiguous: 'projectBindingAmbiguous',
      project_binding_stale: 'projectBindingStale',
      session_not_ready: 'projectSessionNotReady', session_disabled: 'projectSessionDisabled',
    } as const
    return t(keys[problem])
  }
  return <Section title={t('feishuProjectBindingsTitle')} count={problems.length} hint={t('feishuProjectBindingsHint')}>
    <ul className="dt-list">{problems.map(({ source, row }) => <li key={`${source.id}:${row.chat_id}`} className="dt-row">
      <Dot state="warning" />
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span>{row.direct ? t('feishuDirectChat') : row.chat_name}</span>
          {!row.direct && <span className="dt-mono dt-hint">{row.chat_id}</span>}
        </div>
        <div className="dt-row-meta">
          {repoId && <LabelValue label={t('feishuBot')} value={feishuBotName(t, source)} />}
          {!repoId && row.project_label && <LabelValue label={t('projectBindingProject')} value={row.project_label} />}
          <Tag tone="warning">{problemLabel(row.problem!)}</Tag>
        </div>
      </div>
    </li>)}</ul>
  </Section>
}

function AddProjectModal({ open, onClose, onAdded }: {
  open: boolean; onClose: () => void; onAdded: (created: { id: string; restarting: boolean }) => Promise<void>
}) {
  const { t, call } = usePanel()
  const [provider, setProvider] = useState<'github' | 'gitlab'>('github')
  const [repository, setRepository] = useState('')
  const [host, setHost] = useState('gitlab.com')
  const [cli, setCli] = useState('gh')
  const [configDir, setConfigDir] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const switchProvider = (next: 'github' | 'gitlab') => {
    setProvider(next)
    setError(undefined)
    if (next === 'github' && cli === 'glab') setCli('gh')
    if (next === 'gitlab' && cli === 'gh') setCli('glab')
  }
  const reset = () => {
    setRepository(''); setHost('gitlab.com'); setCli(provider === 'github' ? 'gh' : 'glab'); setConfigDir(''); setEnabled(true); setError(undefined)
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true); setError(undefined)
    try {
      const config = provider === 'github'
        ? { repository: repository.trim(), cli: cli.trim() }
        : { repository: repository.trim(), host: host.trim(), cli: cli.trim(), ...(configDir.trim() ? { configDir: configDir.trim() } : {}) }
      const result = await call('POST projects', { body: { provider, config, enabled } })
      await onAdded({ id: result.id, restarting: result.restarting })
      reset()
      onClose()
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  return <Modal open={open} onClose={() => { if (!busy) onClose() }} title={t('addProjectTitle')} closeLabel={t('close')}>
    <form className="dt-form" onSubmit={event => { void submit(event) }}>
      <p className="dt-hint">{t('addProjectAutoBindHint')}</p>
      <Field label={t('addProjectProvider')}>
        <SegmentedControl className="dt-segmented" label={t('addProjectProvider')} value={provider} onChange={switchProvider}
          options={[{ value: 'github', label: 'GitHub' }, { value: 'gitlab', label: 'GitLab' }]} />
      </Field>
      <Field label={t(provider === 'github' ? 'addProjectRepo' : 'addProjectGitlabPath')}>
        <Input spellCheck={false} required
          pattern={provider === 'github' ? '[A-Za-z0-9_.\\-]+/[A-Za-z0-9_.\\-]+' : undefined}
          placeholder={t(provider === 'github' ? 'addProjectRepoPlaceholder' : 'addProjectGitlabPlaceholder')}
          value={repository} onChange={event => setRepository(event.target.value)} />
      </Field>
      {provider === 'gitlab' && <Field label={t('addProjectHost')}>
        <Input spellCheck={false} required value={host} onChange={event => setHost(event.target.value)} />
      </Field>}
      <Field label={t('addProjectCli')}>
        <Input spellCheck={false} required value={cli} onChange={event => setCli(event.target.value)} />
      </Field>
      {provider === 'gitlab' && <Field label={t('addProjectConfigDir')}>
        <Input spellCheck={false} placeholder={t('addProjectConfigDirPlaceholder')} value={configDir}
          onChange={event => setConfigDir(event.target.value)} />
      </Field>}
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('addProjectEnableNow')}</div>
        <Switch checked={enabled} onChange={setEnabled} label={t('addProjectEnableNow')} />
      </div>
      {error && <p className="dt-error" role="alert">{error}</p>}
      <div className="dt-actions dt-modal-actions">
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" type="submit" disabled={busy}>{t('addProjectSubmit')}</Button>
      </div>
    </form>
  </Modal>
}

function AddFeishuBotModal({ open, onClose, onAdded }: {
  open: boolean; onClose: () => void; onAdded: (created: { id: string; restarting: boolean }) => Promise<void>
}) {
  const { t, call } = usePanel()
  const [name, setName] = useState('')
  const [cli, setCli] = useState('lark-cli')
  const [configDir, setConfigDir] = useState('')
  const [dataDir, setDataDir] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const close = () => {
    if (busy) return
    setError(undefined)
    onClose()
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError(undefined)
    try {
      const config = { ...(name.trim() ? { name: name.trim() } : {}), cli: cli.trim(),
        ...(configDir.trim() ? { configDir: configDir.trim() } : {}), ...(dataDir.trim() ? { dataDir: dataDir.trim() } : {}) }
      const result = await call('POST feishu-bots', { body: { config, enabled } })
      await onAdded({ id: result.id, restarting: result.restarting })
      setName(''); setCli('lark-cli'); setConfigDir(''); setDataDir(''); setEnabled(true); onClose()
    } catch (failure) { setError(errorText(failure)) }
    finally { setBusy(false) }
  }
  return <Modal open={open} onClose={close} title={t('addFeishuBotTitle')} closeLabel={t('close')}>
    <form className="dt-form" onSubmit={event => { void submit(event) }}>
      <Hint>{t('addFeishuBotHint')}</Hint>
      <Field label={t('addFeishuBotName')}>
        <Input placeholder={t('addFeishuBotNamePlaceholder')} value={name} onChange={event => setName(event.target.value)} />
      </Field>
      <Field label={t('addFeishuBotCli')}>
        <Input required spellCheck={false} placeholder="lark-cli" value={cli} onChange={event => setCli(event.target.value)} />
      </Field>
      <Field label={t('addFeishuBotConfigDir')}>
        <Input spellCheck={false} placeholder="/srv/superagent/lark/bot-a/config" value={configDir} onChange={event => setConfigDir(event.target.value)} />
      </Field>
      <Field label={t('addFeishuBotDataDir')}>
        <Input spellCheck={false} placeholder="/srv/superagent/lark/bot-a/data" value={dataDir} onChange={event => setDataDir(event.target.value)} />
      </Field>
      <div className="dt-switch-row"><div className="dt-field-head">{t('addFeishuBotEnableNow')}</div>
        <Switch checked={enabled} onChange={setEnabled} label={t('addFeishuBotEnableNow')} /></div>
      {error && <p className="dt-error" role="alert">{error}</p>}
      <div className="dt-actions dt-modal-actions"><Button variant="ghost" disabled={busy} onClick={close}>{t('cancel')}</Button>
        <Button variant="primary" type="submit" disabled={busy}>{t('addFeishuBotSubmit')}</Button></div>
    </form>
  </Modal>
}

function SourceCard({ source, focus, inScope }: { source: SourceView; focus: boolean; inScope?: boolean }) {
  const { t, call } = usePanel()
  const { running } = usePanelData()
  const { reload } = useSettings()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const refreshLabels = async () => { const { added } = await call('POST sources/:id/labels',
    { id: source.id }); await reload(); return added }
  const draft = useBlockDraft(`source:${source.id}`, source.value, source.revision)
  const value = draft.value
  const { problem, value: saved } = source
  const isRepo = isRepoSource(source)
  const savedRepo = typeof saved.config.repository === 'string' ? saved.config.repository.trim() : ''
  const draftRepo = typeof value.config.repository === 'string' ? value.config.repository.trim() : ''
  const subtitle = source.kind === 'feishu' ? configuredBotName(source) || source.bot?.name : sourceRepoPath(source)
  const unconfigured = isRepo && !savedRepo && !draftRepo
  const collapsible = unconfigured && !problem && !focus && !inScope
  const [expanded, setExpanded] = useState(() => !collapsible)
  useEffect(() => { if (focus || problem || draftRepo || inScope) setExpanded(true) }, [focus, problem, draftRepo, inScope])
  const changed = (key: string) => String(value.config[key] ?? '') !== String(saved.config[key] ?? '')
  // Saving a modified setup-sensitive field restarts dsh-superagent, interrupting running Assignments.
  const restarts = draft.dirty && source.restarts.some(changed)
  const description = localized(t, source.description)
  // Hide derived facts for unsaved field edits until the new value is saved.
  const field = (spec: FieldSpec) => <SourceField key={spec.key} field={spec} value={value.config[spec.key]} saved={saved.config[spec.key]}
    labels={source.labels}
    refreshLabels={refreshLabels} fact={spec.type === 'fact' || !changed(spec.key) ? source.facts[spec.key] : undefined}
    onChange={next => draft.edit({ ...value, config: { ...value.config, [spec.key]: next } })} />
  const fields = source.kind === 'feishu' && value.config.directMessages !== true && !value.config.directProjectSourceId
    ? source.fields.filter(spec => spec.key !== 'directProjectSourceId') : source.fields
  const advanced = fields.filter(spec => spec.advanced)
  return <form id={`dt-source-${source.id}`} className="dt-card" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title">
            <span className="dt-card-title">{localized(t, source.title)}</span>
            {subtitle && <span className="dt-card-sub">{subtitle}</span>}
            {unconfigured && <Tag tone="neutral">{t('sourceUnconfigured')}</Tag>}
            {description && <InfoTip text={description} />}
            {!source.installed && <Tag tone="warning">{t('sourceNotInstalled')}</Tag>}
          </div>
        </div>
        {collapsible && <Button variant="ghost" size="sm" onClick={() => setExpanded(!expanded)}>
          {t(expanded ? 'sourceCollapseConfig' : 'sourceExpandConfig')}
        </Button>}
        {source.installed && <Switch checked={value.enabled} onChange={enabled => draft.edit({ ...value, enabled })}
          label={t('sourceEnable', { name: localized(t, source.title) })} />}
      </div>
      {problem && <div className="dt-row-buttons">
        <p className="dt-error" role="status"><SetupMessage problem={problem} lead /></p><CheckSetupButton />
      </div>}
      {!source.installed && <Hint>{t('sourceNotInstalledHint')}</Hint>}
      {source.installed && expanded && fields.filter(spec => !spec.advanced).map(field)}
      {source.installed && expanded && source.kind === 'feishu' && <FeishuBindingProblems sources={[source]} />}
      {source.installed && expanded && advanced.length > 0 && <DisclosureRow icon={<Icon name="settings" />} title={t('advanced')} open={advancedOpen}
        onToggle={() => setAdvancedOpen(!advancedOpen)}>
        <div className="dt-disclosure-body">{advanced.map(field)}</div>
      </DisclosureRow>}
    </Fields>
    <SaveBar {...draft} status={restarts && running > 0 ? t('restartInterrupts', { count: running }) : undefined}
      onDiscard={draft.discard} />
  </form>
}

function RepoOrchestratorCard({ source, repoName }: { source: SourceView; repoName: string }) {
  const { t } = usePanel()
  const { settings: { project_orchestrators } } = useSettings()
  const item = project_orchestrators?.find(entry => entry.project_source_id === source.id)
  const repoConfigured = !!sourceRepoPath(source)
  const canOpen = !!item && item.enabled && item.ready && (item.status === 'idle' || item.status === 'running')
  const stateLabel = item ? t(orchestratorStateKey(item))
    : repoConfigured ? t('projectSessionMissing') : t('sourceUnconfigured')
  const dot = orchestratorDotState(item)
  return <div className="dt-card">
    <div className="dt-card-head">
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span className="dt-card-title">{t('repoOrchestratorTitle')}</span>
          <Tag tone="info">{t('repoOrchestratorAutoTag')}</Tag>
        </div>
      </div>
      {canOpen && <SessionButton sessionId={item!.session_id} label={t('openProjectSession')} variant="outline" />}
      {!canOpen && repoConfigured && !source.problem && <CheckSetupButton />}
    </div>
    <Hint>{t('repoOrchestratorAutoBindHint')}</Hint>
    <div className="dt-row-meta">
      <Dot state={dot} />
      <Tag tone={!item || !item.enabled || !item.ready || item.status === 'error' ? 'warning' : 'neutral'}>{stateLabel}</Tag>
      {repoConfigured && <LabelValue label={t('repoOrchestratorSidebarLabel')} value={`编排 · ${repoName}`} />}
      {item?.error && <span className="dt-error dt-clamp">{item.error}</span>}
    </div>
  </div>
}

function RepoFeishuCard({ repoSource, feishuSources, allSources, onSelectScope }: {
  repoSource: SourceView; feishuSources: SourceView[]; allSources: SourceView[]; onSelectScope: (id: string) => void
}) {
  const { t, call, notify, restart } = usePanel()
  const { reload } = useSettings()
  const available = feishuSources.filter(source => source.installed && source.value.enabled && !source.problem)
  const [botId, setBotId] = useState(available[0]?.id ?? '')
  const [selectedChat, setSelectedChat] = useState('')
  const [manualChatId, setManualChatId] = useState('')
  const [listen, setListen] = useState<'mentions' | 'all'>('mentions')
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [bindError, setBindError] = useState<string>()
  const selectedBot = available.find(source => source.id === botId)
  const fallbackBotId = available[0]?.id ?? ''
  const selectBot = (id: string) => {
    setBotId(id); setSelectedChat(''); setManualChatId(''); setBindError(undefined)
  }
  useEffect(() => {
    if (!selectedBot && botId !== fallbackBotId) selectBot(fallbackBotId)
  }, [selectedBot, botId, fallbackBotId])
  const chatRows = feishuSources.flatMap(source => feishuChats(source).filter(chat => feishuChatRepo(source, chat) === repoSource.id)
    .map(chat => ({ source, chat })))
  const directBots = feishuSources.filter(source => hasDirectBinding(source, repoSource.id))
  const repoLabel = (id?: string) => {
    if (!id || id === repoSource.id) return undefined
    const target = allSources.find(source => source.id === id)
    return target ? sourceScopeName(t, target) : id
  }
  const currentChats = selectedBot ? feishuChats(selectedBot) : []
  const botConflicts = new Map<string, string[]>()
  for (const { source, chat } of chatRows) {
    if (source.id === selectedBot?.id) continue
    botConflicts.set(chat.chatId, [...(botConflicts.get(chat.chatId) ?? []), feishuBotName(t, source)])
  }
  const conflictFor = (chatId: string) => {
    const bots = botConflicts.get(chatId)
    return bots?.length ? t('repoFeishuBotConflict', { bot: bots.join(t('listSeparator')) }) : undefined
  }
  const choices = selectedBot ? Object.entries(selectedBot.labels).flatMap(([chatId, name]) => {
    const chat = currentChats.find(item => item.chatId === chatId)
    const ownerId = feishuChatRepo(selectedBot, chat ?? { chatId })
    if (ownerId === repoSource.id) return []
    const owner = repoLabel(ownerId)
    const conflict = conflictFor(chatId)
    const details = [...(owner ? [t('repoFeishuBoundOther', { repo: owner })] : []), ...(conflict ? [conflict] : [])]
    return [{ chatId, conflict, label: details.length ? t('withParentheses', { text: name || chatId,
      detail: details.join(t('listSeparator')) }) : name || chatId }]
  }) : []
  const save = async (source: SourceView, chats: FeishuChat[],
    toastKey: 'repoFeishuBoundSaved' | 'repoFeishuUnboundSaved'): Promise<boolean> => {
    setBusy(true); setBindError(undefined)
    try {
      const result = await call('PUT settings/:block', { block: `source:${source.id}`, body: {
        value: { enabled: source.value.enabled, config: { ...source.value.config, chats } }, revision: source.revision } })
      if (result.restarting) restart()
      await reload(); notify(t(toastKey))
      return true
    } catch (failure) {
      setBindError(errorText(failure))
      return false
    } finally { setBusy(false) }
  }
  const targetChatId = (choices.length === 0 || selectedChat === '__manual__' ? manualChatId : selectedChat).trim()
  const bind = async () => {
    if (!selectedBot || !targetChatId) return
    const conflict = conflictFor(targetChatId)
    if (conflict) { setBindError(conflict); return }
    const next: FeishuChat = { chatId: targetChatId, projectSourceId: repoSource.id, listen }
    const index = currentChats.findIndex(chat => chat.chatId === targetChatId)
    const saved = await save(selectedBot, index < 0 ? [...currentChats, next] : currentChats.map((chat, i) => i === index ? next : chat),
      'repoFeishuBoundSaved')
    if (saved) { setSelectedChat(''); setManualChatId('') }
  }
  const refresh = async () => {
    if (!selectedBot) return
    setRefreshing(true); setBindError(undefined)
    try {
      const { added } = await call('POST sources/:id/labels', { id: selectedBot.id }); await reload()
      notify(added.length ? t('labelsAdded', { names: added.join('、') }) : t('labelsCurrent'))
    } catch (failure) { setBindError(errorText(failure)) }
    finally { setRefreshing(false) }
  }
  const manageBot = selectedBot ?? feishuSources[0]
  const setupBot = feishuSources.find(source => source.installed)
  return <div className="dt-card">
    <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{t('repoFeishuTitle')}</span>
      {chatRows.length > 0 && <span className="dt-count">{chatRows.length}</span>}</div></div>
      {manageBot && <Button variant="ghost" size="sm" onClick={() => onSelectScope(manageBot.id)}>{t('repoFeishuManageGlobal')}</Button>}</div>
    <Hint>{t('repoFeishuHint')}</Hint>
    {chatRows.length ? <ul className="dt-list">{chatRows.map(({ source, chat }) => {
      const id = chat.chatId
      const binding = source.projectBindings?.find(row => row.chat_id === id && !row.direct)
      const name = source.labels[id] || id
      return <li key={`${source.id}:${id}`} className="dt-row"><Dot state={binding?.problem ? 'warning' : 'done'} />
        <div className="dt-row-main"><div className="dt-row-title"><span>{name}</span><span className="dt-mono dt-hint">{id}</span></div>
          <div className="dt-row-meta">
            <LabelValue label={t('feishuBot')} value={<button type="button" className="dt-textlink dt-inline-btn"
              onClick={() => onSelectScope(source.id)}>{feishuBotName(t, source)}</button>} />
            {binding?.problem && <Tag tone="warning">{t('repoFeishuBindingWarning')}</Tag>}
          </div></div>
        <div className="dt-row-actions"><select className="dt-select dt-inline-select" aria-label={t('repoFeishuListenLabel', { name })} value={chat.listen === 'all' ? 'all' : 'mentions'}
          disabled={busy} onChange={event => { const rows = feishuChats(source).map(item => item.chatId === id
            ? { ...item, projectSourceId: repoSource.id, listen: event.target.value as 'mentions' | 'all' } : item); void save(source, rows, 'repoFeishuBoundSaved') }}>
          <option value="mentions">{t('repoFeishuListenMentions')}</option><option value="all">{t('repoFeishuListenAll')}</option></select>
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => { void save(source, feishuChats(source).filter(item => item.chatId !== id), 'repoFeishuUnboundSaved') }}>{t('repoFeishuUnbind')}</Button></div>
      </li>
    })}</ul> : available.length > 0 && <Hint>{t('repoFeishuEmpty')}</Hint>}
    {directBots.length > 0 && <Section title={t('repoFeishuDirectTitle')} count={directBots.length}>
      <div className="dt-actions">{directBots.map(source => <Button key={source.id} variant="outline" size="sm"
        icon={<Dot state={channelDot(source)} />} onClick={() => onSelectScope(source.id)}>{feishuBotName(t, source)}</Button>)}</div>
    </Section>}
    <FeishuBindingProblems sources={feishuSources} repoId={repoSource.id} />
    {available.length > 0 && <div className="dt-repo-bind-row">
      {available.length > 1 && <select className="dt-select" aria-label={t('repoFeishuSelectBot')} value={botId} disabled={busy || refreshing}
        onChange={event => selectBot(event.target.value)}>
        {available.map(source => <option key={source.id} value={source.id}>{feishuBotName(t, source)}</option>)}</select>}
      {choices.length > 0 && <select className="dt-select" aria-label={t('repoFeishuBindChat')} value={selectedChat} disabled={busy} onChange={event => setSelectedChat(event.target.value)}>
        <option value="">{t('repoFeishuBindChat')}</option>{choices.map(choice => <option key={choice.chatId} value={choice.chatId}
          disabled={!!choice.conflict}>{choice.label}</option>)}
        <option value="__manual__">{t('repoFeishuManualInput')}</option></select>}
      {(choices.length === 0 || selectedChat === '__manual__') && <Input spellCheck={false} aria-label={t('repoFeishuChatIdInput')}
        placeholder={t('repoFeishuChatIdPlaceholder')} value={manualChatId} disabled={busy} onChange={event => setManualChatId(event.target.value)} />}
      <select className="dt-select dt-inline-select" aria-label={t('repoFeishuNewListen')} value={listen} disabled={busy}
        onChange={event => setListen(event.target.value as 'mentions' | 'all')}><option value="mentions">{t('repoFeishuListenMentions')}</option><option value="all">{t('repoFeishuListenAll')}</option></select>
      <Button variant="outline" size="sm" disabled={busy || !selectedBot || !targetChatId} onClick={() => { void bind() }}>{t('repoFeishuBindSubmit')}</Button>
      <Button variant="ghost" size="sm" icon={<Icon name="refresh" />} className={refreshing ? 'dt-btn-busy' : undefined} disabled={busy || refreshing || !selectedBot}
        onClick={() => { void refresh() }}>{t('repoFeishuRefreshChats')}</Button>
    </div>}
    {!available.length && <div className="dt-actions">
      <Hint>{t('repoFeishuNeedBot')}</Hint>
      {setupBot && <Button variant="outline" size="sm" onClick={() => onSelectScope(setupBot.id)}>{t('repoFeishuSetupBot')}</Button>}
    </div>}
    {bindError && <p className="dt-error" role="alert">{bindError}</p>}
  </div>
}

function RepoPolicyCard({ source, titleKey, hintKey }: {
  source: SourceView; titleKey: 'repoPolicyTitle' | 'feishuPolicyTitle'; hintKey: 'repoPolicyHint' | 'feishuPolicyHint'
}) {
  const { t, navigate } = usePanel()
  const { settings: { blocks }, reload } = useSettings()
  const draft = useBlockDraft('policy', blocks.policy.value, blocks.policy.revision)
  const policy = draft.value
  const part = (policy.sources[source.id] ?? { allowed: [] }) as Record<string, unknown>
  return <form className="dt-card dt-form" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <div className="dt-card-head">
        <div className="dt-row-main">
          <div className="dt-row-title"><span className="dt-card-title">{t(titleKey)}</span></div>
        </div>
        <button type="button" className="dt-textlink dt-inline-btn"
          onClick={() => navigate(settingsRoute('eval', { source: source.id }))}>{t('repoPolicyOpenGlobal')}</button>
      </div>
      <Hint>{t(hintKey)}</Hint>
      <SourcePart source={source} part={part} saved={(blocks.policy.value.sources[source.id] ?? {}) as Record<string, unknown>}
        dirty={draft.dirty} reload={reload} onChange={next => draft.edit({
          ...policy,
          sources: { ...policy.sources, [source.id]: next as typeof policy.sources[string] },
        })} />
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

function SetupGuide() {
  const { t } = usePanel()
  const steps = [
    ['1', t('repoGuideStep1Title'), t('repoGuideStep1Desc')],
    ['2', t('repoGuideStep2Title'), t('repoGuideStep2Desc')],
    ['3', t('repoGuideStep3Title'), t('repoGuideStep3Desc')],
  ] as const
  return <div className="dt-guide-steps" aria-label={t('repoGuideTitle')}>
    {steps.map(([num, title, desc]) => <div key={num} className="dt-guide-step">
      <div className="dt-guide-step-head"><span className="dt-guide-num">{num}</span><strong>{title}</strong></div>
      <p className="dt-hint">{desc}</p>
    </div>)}
  </div>
}

function FeishuBotInfo({ source, repos, onSelectScope }: {
  source: SourceView; repos: SourceView[]; onSelectScope: (id: string) => void
}) {
  const { t } = usePanel()
  const { bot } = source
  const linkedRepos = new Map<string, { chats: number; direct: boolean }>()
  for (const binding of source.projectBindings ?? []) {
    const id = binding.project_source_id
    if (!id) continue
    const summary = linkedRepos.get(id) ?? { chats: 0, direct: false }
    if (binding.direct) summary.direct = true
    else summary.chats++
    linkedRepos.set(id, summary)
  }
  if (!bot && !linkedRepos.size) return null
  return <div className="dt-card">
    {bot && <div className="dt-row-meta">
      <LabelValue label={t('feishuAppId')} value={<span className="dt-mono">{bot.appId}</span>} />
      <LabelValue label={t('feishuOpenId')} value={<span className="dt-mono">{bot.botId}</span>} />
    </div>}
    {linkedRepos.size > 0 && <div className="dt-actions">
      <span className="dt-hint">{t('feishuLinkedRepos')}</span>
      {[...linkedRepos].map(([id, { chats, direct }]) => {
        const repo = repos.find(item => item.id === id)
        const summary = <>
          {chats > 0 && <Tag tone="info">{t('repoScopeChatCount', { count: chats })}</Tag>}
          {direct && <Tag tone="quiet">{t('feishuDirectChat')}</Tag>}
        </>
        return repo ? <Button key={id} variant="outline" size="sm" onClick={() => onSelectScope(id)}>
          {sourceScopeName(t, repo)}{summary}
        </Button> : <span key={id} className="dt-row-meta">{id}{summary}</span>
      })}
    </div>}
  </div>
}

export function SourceSettings({ focus }: { focus?: string }) {
  const { t, notify, restart } = usePanel()
  const { settings: { sources, project_orchestrators }, reload } = useSettings()
  const [addOpen, setAddOpen] = useState(false)
  const [addBotOpen, setAddBotOpen] = useState(false)
  const [showTemplates, setShowTemplates] = useState(false)

  const repos = sources.filter(isRepoSource)
  const channels = sources.filter(source => !isRepoSource(source))
  const configuredRepos = repos.filter(source => !!sourceRepoPath(source))
  const unconfiguredRepos = repos.filter(source => !sourceRepoPath(source))
  const visibleRepos = configuredRepos.length > 0
    ? repos.filter(source => !!sourceRepoPath(source) || !!source.problem || source.id === focus || showTemplates)
    : repos
  const defaultScope = (focus && sources.some(source => source.id === focus) ? focus : undefined)
    ?? visibleRepos[0]?.id ?? channels[0]?.id ?? ''
  const [selectedId, setSelectedId] = useState(defaultScope)
  useEffect(() => { if (focus && sources.some(source => source.id === focus)) setSelectedId(focus) }, [focus, sources])
  useEffect(() => {
    if (!sources.some(source => source.id === selectedId) && defaultScope) setSelectedId(defaultScope)
  }, [selectedId, sources, defaultScope])

  const current = sources.find(source => source.id === selectedId) ?? visibleRepos[0] ?? channels[0]
  const feishuSources = channels.filter(source => source.kind === 'feishu')
  const chatCountForRepo = (repoId: string) => feishuSources.reduce((count, source) => count + feishuChats(source)
    .filter(chat => feishuChatRepo(source, chat) === repoId).length, 0)
  const orchestratorMap = new Map((project_orchestrators ?? []).map(item => [item.project_source_id, item]))
  const repoDot = (source: SourceView): 'done' | 'ongoing' | 'warning' | 'error' => {
    if (source.problem) return 'error'
    if (!sourceRepoPath(source) || !source.value.enabled) return 'warning'
    return orchestratorDotState(orchestratorMap.get(source.id))
  }
  const currentIsRepo = !!current && isRepoSource(current)
  const currentRepoName = current ? sourceScopeName(t, current) : ''

  return <div className="dt-form">
    <div className="dt-scope-head">
      <div className="dt-row-main">
        <p className="dt-hint">{t('repoScopeSubheading')}</p>
      </div>
      <div className="dt-actions">
        <Button variant="outline" size="sm" icon={<Icon name="plus" />} onClick={() => setAddBotOpen(true)}>{t('addFeishuBot')}</Button>
        {configuredRepos.length > 0 && unconfiguredRepos.length > 0 && <Button variant="ghost" size="sm"
          onClick={() => setShowTemplates(!showTemplates)}>
          {t(showTemplates ? 'repoHideTemplates' : 'repoShowTemplates', { count: unconfiguredRepos.length })}
        </Button>}
        <Button variant="primary" size="sm" icon={<Icon name="plus" />} onClick={() => setAddOpen(true)}>{t('addProject')}</Button>
      </div>
    </div>
    <SetupGuide />
    <div className="dt-scope-bar" role="tablist" aria-label={t('repoScopeListLabel')}>
      {visibleRepos.map(source => {
        const count = chatCountForRepo(source.id)
        const direct = feishuSources.some(bot => hasDirectBinding(bot, source.id))
        const name = sourceScopeName(t, source)
        const unconfigured = !sourceRepoPath(source)
        return <button key={source.id} type="button" role="tab" aria-selected={current?.id === source.id}
          className="dt-scope-tab" onClick={() => setSelectedId(source.id)}>
          <Dot state={repoDot(source)} />
          <span className="dt-scope-tab-name">{unconfigured ? `${localized(t, source.title)}（${t('sourceUnconfigured')}）` : name}</span>
          {!unconfigured && <Tag tone="neutral">{source.kind === 'gitlab' ? 'GitLab' : 'GitHub'}</Tag>}
          {count > 0 && <Tag tone="info">{t('repoScopeChatCount', { count })}</Tag>}
          {direct && <Tag tone="quiet">{t('feishuDirectChat')}</Tag>}
        </button>
      })}
      {visibleRepos.length > 0 && channels.length > 0 && <span className="dt-scope-divider" aria-hidden />}
      {channels.map(source => {
        const isFeishu = source.kind === 'feishu'
        const count = isFeishu ? feishuChats(source).filter(chat => feishuChatRepo(source, chat)).length : 0
        return <button key={source.id} type="button" role="tab" aria-selected={current?.id === source.id}
          className="dt-scope-tab" onClick={() => setSelectedId(source.id)}>
          <Dot state={channelDot(source)} />
          <span className="dt-scope-tab-name">{isFeishu ? feishuBotName(t, source, source.id !== 'feishu' || feishuSources.length > 1)
            : localized(t, source.title)}</span>
          {count > 0 && <Tag tone="info">{t('repoScopeChatCount', { count })}</Tag>}
          <Tag tone="quiet">{t(isFeishu ? 'feishuBot' : 'repoScopeSharedBadge')}</Tag>
        </button>
      })}
    </div>
    {current && currentIsRepo && <div className="dt-form">
      <div className="dt-scope-banner">
        <Tag tone="info">{current.kind === 'gitlab' ? 'GitLab' : 'GitHub'}</Tag>
        <strong>{currentRepoName}</strong>
        <span className="dt-hint">{t('repoScopeBannerHint')}</span>
      </div>
      <RepoOrchestratorCard source={current} repoName={currentRepoName} />
      <RepoFeishuCard key={current.id} repoSource={current} feishuSources={feishuSources} allSources={sources} onSelectScope={setSelectedId} />
      <SourceCard key={`source-${current.id}`} source={current} focus={focus === current.id} inScope />
      {current.installed && current.policy && <RepoPolicyCard key={`policy-${current.id}`} source={current}
        titleKey="repoPolicyTitle" hintKey="repoPolicyHint" />}
    </div>}
    {current && !currentIsRepo && <div className="dt-form">
      <div className="dt-scope-banner">
        <Tag tone="neutral">{t(current.kind === 'feishu' ? 'feishuBot' : 'repoScopeSharedBadge')}</Tag>
        <strong>{current.kind === 'feishu' ? feishuBotName(t, current) : localized(t, current.title)}</strong>
        <span className="dt-hint">{t('feishuScopeBannerHint')}</span>
      </div>
      {current.kind === 'feishu' && <FeishuBotInfo source={current} repos={repos} onSelectScope={setSelectedId} />}
      <SourceCard key={current.id} source={current} focus={focus === current.id} inScope />
      {current.installed && current.policy && <RepoPolicyCard key={`policy-${current.id}`} source={current}
        titleKey="feishuPolicyTitle" hintKey="feishuPolicyHint" />}
    </div>}
    <AddProjectModal open={addOpen} onClose={() => setAddOpen(false)} onAdded={async ({ id, restarting }) => {
      setSelectedId(id)
      notify(t(restarting ? 'savedRestarting' : 'saved'))
      if (restarting) restart()
      await reload()
    }} />
    <AddFeishuBotModal open={addBotOpen} onClose={() => setAddBotOpen(false)} onAdded={async ({ id, restarting }) => {
      setSelectedId(id); notify(t(restarting ? 'savedRestarting' : 'saved')); if (restarting) restart(); await reload()
    }} />
    <ConfigHistory blocks={['source:', 'policy']} />
  </div>
}

function DroppedReplies({ items }: { items: DroppedReply[] }) {
  const { t, navigate } = usePanel()
  const [open, setOpen] = useState(false)
  // Link to the message's Ticket, or fall back to its Thread for messages queued before receipts recorded `ticketId`.
  const target = (item: DroppedReply): { route: Route; name: string } | undefined => item.ticket
    ? { route: { page: 'execution', id: item.ticket.id }, name: item.ticket.title }
    : item.thread ? { route: { page: 'trigger', id: item.thread }, name: t('term.thread') } : undefined
  return <DisclosureRow icon={<Icon name="dismiss" />} title={<>{t('sourceDroppedTitle')} <span
    className="dt-count">{items.length}</span></>} open={open}
    onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('sourceDroppedHint')}</Hint>
      <ul className="dt-list">{items.map(item => {
        const link = target(item)
        return <li key={item.id} className="dt-row"><Dot state="idle" /><div className="dt-row-main">
          <div className="dt-row-title dt-line">{readableMarkers(t, item.preview) || t('empty')}</div>
          <div className="dt-row-meta">
            <Tag tone="neutral">{reasonLabel(t, item.dropped.reason)}</Tag><When at={item.dropped.at} />
            {link && <button type="button" className="dt-textlink" onClick={() => navigate(link.route)}>{link.name}</button>}
          </div>
        </div></li>
      })}</ul>
    </div>
  </DisclosureRow>
}
function SourceRow({ source, repo, distinguishBots }: { source: SourceStatusRow; repo?: string; distinguishBots?: boolean }) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const [filteredOpen, setFilteredOpen] = useState(false)
  const { problem, dropped } = source
  const { dot, label: state } = sourceMark(t, source.state)
  const { received, filtered, lastAt } = source.stats
  const subtitle = source.subtitle || (distinguishBots ? source.id : '')
  // Omit healthy parts and suppress per-part notes when a setup problem already explains why the Source is stopped.
  const notes = source.enabled && !problem && !setup?.problem ? source.health.filter(item => item.state === 'error'
    || item.state === 'paused') : []
  return <li className="dt-row">
    <Dot state={dot} label={state} />
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span className="dt-row-name">{localized(t, source.title)}</span>
        {subtitle && <span className="dt-card-sub">{subtitle}</span>}
        {repo && <span className="dt-card-sub">{repo}</span>}
        <span className="dt-status-text" data-state={dot}>{state}</span>
      </div>
      <div className="dt-row-meta">
        {received > 0 && <LabelValue label={t('sourceReceivedLabel')}
          value={received} />}{filtered > 0 && <LabelValue label={t('sourceFilteredLabel')} value={filtered} />}
        {lastAt && <LabelValue label={t('sourceLatestLabel')} value={when(lastAt, t('lang'))} />}
      </div>
      {problem && <p className="dt-error">
        <SetupMessage problem={problem} lead /> <button type="button" className="dt-textlink"
          onClick={() => navigate(settingsRoute('source', { source: source.id }))}>
          {t('sourceOpenSettings')}
        </button>
      </p>}
      {notes.map(item => <p key={item.name} className={item.state === 'error' ? 'dt-error dt-clamp' : 'dt-hint dt-clamp'}>
        {valueLabel(t, 'health', item.name)}{t('labelSeparator')}<span className={item.code ? undefined : 'dt-mono'}>{healthText(t,
          item)}</span>
      </p>)}
      {source.filtered.length > 0 && <DisclosureRow icon={<Icon name="filter" />} title={t('sourceFilteredTitle')} open={filteredOpen}
        onToggle={() => setFilteredOpen(!filteredOpen)}>
        <div className="dt-disclosure-body">
          <ul className="dt-list">{source.filtered.map(item => <li key={item.id} className="dt-row"><Dot state="idle" /><div
            className="dt-row-main">
            <div className="dt-row-title">{actorName(t, item.actor)}{t('labelSeparator')}{readableMarkers(t, item.preview)
              || t('empty')}</div>
            <div className="dt-row-meta"><Tag tone="neutral">{reasonLabel(t, item.reason)}</Tag><When at={item.at} /></div>
          </div></li>)}</ul>
        </div>
      </DisclosureRow>}
      {dropped.length > 0 && <DroppedReplies items={dropped} />}
    </div>
  </li>
}

export function SourceStatus() {
  const { t, call, navigate } = usePanel()
  const { state, setup } = usePanelData()
  const { data, error } = usePoll(() => call('GET sources'), [])
  const isFeishu = (id: string) => id === 'feishu' || id.startsWith('feishu-')
  const distinguishBots = (data?.filter(item => isFeishu(item.id)).length ?? 0) > 1
  const projects = state?.project_orchestrators ?? []
  const repoOf = (id: string) => {
    const label = sourceLabel(t, id, projects)
    return label && label !== 'GitHub' && label !== 'GitLab' && label !== '飞书' && label !== 'Feishu' && label !== id ? label : undefined
  }
  // Global deployment setup problems halt all Sources and show at the top; Source-specific setup problems show on that Source's row.
  const elsewhere = setup?.problem?.place === 'deployment' ? setup.problem : undefined
  return <div className="dt-form">
    <StatusHead hint={t('sourceStatusIntro')} settings="source" />
    {elsewhere && <p className="dt-error">
      <SetupMessage problem={elsewhere} lead /> <button type="button" className="dt-textlink"
        onClick={() => navigate(setupPage(elsewhere.place))}>{t('setupFixLink')}</button>
    </p>}
    <LoadState error={error} loading={!data} />
    {data && <ul className="dt-list">{data.map(source => <SourceRow key={source.id} source={source} repo={repoOf(source.id)}
      distinguishBots={distinguishBots && isFeishu(source.id)} />)}</ul>}
    <ProjectOrchestrators items={projects} />
  </div>
}
