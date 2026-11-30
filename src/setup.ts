/** Structured startup and configuration errors with the settings location where the operator can fix them. */
import { fill } from './infra/text.ts'

export type SetupPlace = 'deployment' | 'github' | 'gitlab' | 'feishu'
export const SETUP_PROBLEMS = {
  foreignFile: ['deployment', '{file} was not written by dsh-superagent; move it, or choose another state directory.'],
  gitTooOld: ['deployment', 'git does not read the github.com credential configuration dsh-superagent writes; dsh-superagent needs git 2.32 or later.'],
  environmentFailed: ['deployment', 'Preparing the agent environment failed.'],
  repositoryUnset: ['github', 'The GitHub Source names no repository.'],
  agentCliUnset: ['github', 'The agent GitHub CLI is not set.'],
  agentCliMissing: ['github', 'The agent GitHub CLI was not found.'],
  agentCliSignedOut: ['github', 'The agent GitHub CLI cannot read its account.'],
  agentCliNoAccount: ['github', 'The agent GitHub CLI did not report a GitHub account.'],
  repositoryUnreadable: ['github', '@{account} cannot read {repository}.'],
  repositoryUnreported: ['github', 'The agent GitHub CLI did not return {repository}.'],
  repositoryReadOnly: ['github', '@{account} cannot push to {repository}.'],
  gitlabConfigInvalid: ['gitlab', 'The GitLab Source configuration is invalid.'],
  gitlabCliMissing: ['gitlab', 'The GitLab CLI (glab) could not be run.'],
  gitlabCliTooOld: ['gitlab', 'glab {version} is too old; dsh-superagent requires glab {minimum} or newer.'],
  gitlabAuthFailed: ['gitlab', 'glab is not authenticated to {host}; authenticate in this project’s GLAB_CONFIG_DIR with `glab auth login --hostname {host}`.'],
  gitlabTlsVerificationDisabled: ['gitlab', 'TLS verification is disabled in glab configuration for {host}; enable certificate verification and configure a trusted CA instead.'],
  gitlabConfigDirShared: ['gitlab', 'GitLab projects {project} and {otherProject} resolve to the same glab configuration directory; assign separate GLAB_CONFIG_DIR paths.'],
  gitlabProjectRepeated: ['gitlab', 'GitLab project {project} on {host} is configured more than once ({otherSource}); keep one ProjectSource so it has one poller and one credential identity.'],
  gitlabUserUnreported: ['gitlab', 'GitLab host {host} did not return the authenticated user identity.'],
  gitlabConnectionFailed: ['gitlab', 'Could not reach GitLab host {host}; check host routing, VPN, DNS, proxy, and trusted CA settings. TLS verification remains enabled.'],
  gitlabProjectUnreadable: ['gitlab', '@{account} cannot read GitLab project {project} on {host}.'],
  gitlabProjectUnreported: ['gitlab', 'GitLab host {host} did not return project access details for {project}.'],
  gitlabProjectReadOnly: ['gitlab', '@{account} needs Developer access or higher to push to {project} on {host}.'],
  feishuCliFailed: ['feishu', 'The bot lark-cli does not work.'],
  feishuNoApp: ['feishu', 'auth status of the bot lark-cli did not report the app.'],
  feishuBotNotReady: ['feishu', 'The bot identity of app {app} is {status}; configure the app secret with lark-cli.'],
  feishuUserIdentity: ['feishu', 'The bot lark-cli allows user identities (strict mode {mode}); give the bot its own lark-cli configuration in strict mode bot, as docs/006-deployment.md describes.'],
  feishuNoBot: ['feishu', 'The Feishu bot API did not return the bot\'s open_id.'],
  feishuBotRepeated: ['feishu', 'The Feishu app {app} is configured by more than one bot source ({otherSource}).'],
  feishuBotMismatch: ['feishu', 'The Feishu app {app} does not match the immutable bot source ID {source}.'],
} as const satisfies Record<string, readonly [SetupPlace, string]>
export type SetupCode = keyof typeof SETUP_PROBLEMS
export interface SetupProblem { place: SetupPlace; code: SetupCode; values: Record<string, string>; detail: string }

/**
 * Thrown by deployment and account verification checks when a required CLI, account, or repository check fails.
 * `Setup` records it for the management overview, and the HTTP layer returns `problem` so the panel can localize it.
 */
export class SetupError extends Error {
  readonly place: SetupPlace
  constructor(readonly code: SetupCode, readonly values: Record<string, string> = {}) {
    const [place, text] = SETUP_PROBLEMS[code]
    const sentence = fill(text, values)
    super(values.output ? `${sentence}\n${values.output}` : sentence)
    this.place = place
  }
  get problem(): SetupProblem { return { place: this.place, code: this.code, values: this.values, detail: this.message } }
}
