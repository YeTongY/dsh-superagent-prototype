/** Unified settings for the models used by the Orchestrator, Worker, and Reporter roles. */
import { useEffect, useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { InfoTip } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { ConfigHistory, Fields, ModelField, useBlockDraft, useSettings } from './settings-kit.tsx'
import { errorText } from './text.ts'
import { Hint, Section } from './widgets.tsx'

export function ModelsSettings() {
  const { t, call } = usePanel()
  const { settings } = useSettings()
  const block = settings.blocks.models
  const draft = useBlockDraft('models', block.value, block.revision)
  const value = draft.value
  const [catalog, setCatalog] = useState<ApiResponse<'GET models'>>()
  const [catalogError, setCatalogError] = useState<string>()

  useEffect(() => {
    let active = true
    call('GET models').then(result => {
      if (active) { setCatalog(result); setCatalogError(undefined) }
    }, failure => {
      if (active) setCatalogError(errorText(failure))
    })
    return () => { active = false }
  }, [call])

  return <div className="dt-form">
    <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <h2 className="dt-block-title">{t('modelSettings')}<InfoTip text={t('modelSettingsHint')} /></h2>
        <Hint>{t('modelSettingsIntro')}</Hint>
        <Hint>{catalog?.default ? t('defaultModel', { model: `${catalog.default.provider} / ${catalog.default.model}${catalog.default.reasoningEffort
          ? ` · ${catalog.default.reasoningEffort}` : ''}` }) : catalogError || catalog ? t('defaultModelUnavailable') : t('modelCatalogLoading')}</Hint>
        {catalogError && <p className="dt-error" role="status">{t('modelCatalogError', { error: catalogError })}</p>}
        <Section title={t('modelRole.orchestrator')}>
          <ModelField id="dt-model-orchestrator" value={value.orchestrator} catalog={catalog}
            onChange={orchestrator => draft.edit({ ...value, orchestrator })} />
        </Section>
        <Section title={t('modelRole.worker')} hint={t('modelRoleHint.worker')}>
          <ModelField id="dt-model-worker" value={value.worker} catalog={catalog}
            onChange={worker => draft.edit({ ...value, worker })} />
        </Section>
        <Section title={t('modelRole.reporter')} hint={t('modelRoleHint.reporter')}>
          <ModelField id="dt-model-reporter" value={value.reporter} catalog={catalog}
            onChange={reporter => draft.edit({ ...value, reporter })} />
        </Section>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['models']} />
  </div>
}
