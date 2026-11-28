/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import type { GitlabRepository } from './core/model.ts'
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
const GitlabPath = z.string().trim().regex(/^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+$/, 'group/subgroup/project')
  .refine(value => !value.split('/').some(part => part === '.' || part === '..'), 'Invalid project path')
const Alias = z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,59}$/)
export const GitlabRepositoriesSchema = z.array(z.object({
  workspace: Alias, alias: Alias, path: GitlabPath,
  access: z.enum(['write', 'read']).default('write'), enabled: z.enum(['yes', 'no']).default('yes'),
}).strict()).max(50).refine(rows => new Set(rows.map(row => `${row.workspace.toLowerCase()}/${row.alias.toLowerCase()}`)).size === rows.length,
  'Duplicate repository alias in a business project').refine(rows => new Set(rows.map(row => `${row.workspace.toLowerCase()}/${row.path.toLowerCase()}`)).size === rows.length, 'Duplicate repository path in a business project')
export const GitlabAccountsSchema = z.object({
  host: z.string().trim().default('').refine(value => {
    if (!value) return true
    try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/' }
    catch { return false }
  }, 'Use the GitLab origin, for example https://git.company.example'),
  repository: z.string().trim().regex(/^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+$|^$/, 'group/subgroup/project')
    .refine(value => !value.split('/').some(part => part === '.' || part === '..'), 'Invalid project path').default(''),
  cli: z.string().trim().default(''),
  repositories: GitlabRepositoriesSchema.default([]),
  validationCommand: z.string().max(20000).default(''),
  validationCommands: z.array(z.object({ workspace: Alias, command: z.string().trim().min(1).max(20000) }).strict()).default([])
    .refine(rows => new Set(rows.map(row => row.workspace)).size === rows.length, 'Duplicate project validation command'),
})
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  github: Object.keys(GithubAccountsSchema.shape), gitlab: Object.keys(GitlabAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape),
}

export interface Deployment extends Machine {
  repository: string
  github?: RepositoryAccount
  gitlab?: GitlabAccount
  gitlabRepositories?: GitlabRepository[]
  gitlabErrors?: { workspace: string; alias: string; error: string }[]
  feishu?: FeishuBot
}
export interface RepositoryAccount { cli: string; login: string; noreply: string }
export interface GitlabAccount extends RepositoryAccount {
  host: string; projectId: number; userId: number; webUrl: string; cloneUrl: string; defaultBranch: string
}
export type GithubDeployment = Deployment & { github: RepositoryAccount }
/** Require a GitHub account only at GitHub-specific boundaries. */
export function githubAccount(deployment: Pick<Deployment, 'github'>): RepositoryAccount {
  if (!deployment.github) throw new Error('This installation has no GitHub account')
  return deployment.github
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<GithubDeployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, repository, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` } }
}

/** Verify a dedicated glab CLI against a self-hosted GitLab instance and its canonical project. */
export async function resolveGitlabDeployment(machine: Machine, input: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment & { gitlab: GitlabAccount }> {
  const config = GitlabAccountsSchema.parse(input ?? {})
  if (!config.host || (!config.repository && !config.repositories.length)) throw new SetupError('gitlabUnset')
  if (!config.cli) throw new SetupError('gitlabCliUnset')
  let cli: string
  try { cli = executable(config.cli, path, workerBin(machine.stateDir)) }
  catch (error) { throw new SetupError('gitlabCliFailed', { output: reason(error) }) }
  const origin = new URL(config.host).origin
  const read = async (resource: string): Promise<unknown> => {
    try { return JSON.parse(await probe([cli, 'api', '--hostname', new URL(origin).host, resource])) }
    catch (error) { throw new SetupError('gitlabCliFailed', { output: reason(error) }) }
  }
  const user = z.object({ id: z.number().int().positive(), username: z.string().min(1),
    commit_email: z.string().nullish(), public_email: z.string().nullish() }).safeParse(await read('user'))
  if (!user.success) throw new SetupError('gitlabCliFailed', { output: 'GitLab did not return an account' })
  const access = z.object({ access_level: z.number() }).nullable().optional()
  const projectSchema = z.object({ id: z.number().int().positive(), path_with_namespace: z.string(), web_url: z.url(),
    http_url_to_repo: z.url(), default_branch: z.string().nullable(), archived: z.boolean(),
    permissions: z.object({ project_access: access, group_access: access }) })
  const rows = config.repositories.length ? config.repositories : [{ workspace: 'default', alias: 'repository', path: config.repository, access: 'write' as const, enabled: 'yes' }]
  const repositories: GitlabRepository[] = []
  const errors: { workspace: string; alias: string; error: string }[] = []
  for (const row of rows) {
    try {
  const project = projectSchema.safeParse(await read(`projects/${encodeURIComponent(row.path)}`))
  if (!project.success) throw new SetupError('gitlabCliFailed', { output: 'GitLab did not return the project and its permissions' })
  const info = project.data
  if ((info.archived && row.access === 'write') || !info.default_branch || Math.max(info.permissions.project_access?.access_level ?? 0, info.permissions.group_access?.access_level ?? 0) < (row.access === 'write' ? 30 : 20)) {
    throw new SetupError('gitlabReadOnly', { account: user.data.username, repository: info.path_with_namespace })
  }
  if ([info.web_url, info.http_url_to_repo].some(url => new URL(url).origin !== origin)) throw new SetupError('gitlabCliFailed', { output: 'GitLab returned a project on another host' })
  repositories.push({ host: origin, projectId: info.id, path: info.path_with_namespace,
    alias: row.alias, workspace: row.workspace, access: row.access, webUrl: info.web_url,
    cloneUrl: info.http_url_to_repo, defaultBranch: info.default_branch })
    } catch (error) {
      if (!config.repositories.length) throw error
      errors.push({ workspace: row.workspace, alias: row.alias, error: reason(error) })
    }
  }
  if (new Set(repositories.map(repository => `${repository.workspace}/${repository.projectId}`)).size !== repositories.length) throw new SetupError('gitlabCliFailed', { output: 'One business project lists the same GitLab project twice' })
  const first = repositories[0]
  if (!first) throw new SetupError('gitlabCliFailed', { output: errors.map(item => `${item.alias}: ${item.error}`).join('\n') })
  const noreply = user.data.commit_email || user.data.public_email || `${user.data.id}-${user.data.username}@users.noreply.${new URL(origin).hostname}`
  return { ...machine, repository: first.path, gitlab: { cli, login: user.data.username, noreply,
    host: origin, projectId: first.projectId, userId: user.data.id, webUrl: first.webUrl, cloneUrl: first.cloneUrl, defaultBranch: first.defaultBranch },
    ...config.repositories.length ? { gitlabRepositories: repositories, gitlabErrors: errors } : {} }

}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
