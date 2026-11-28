/** Feishu-origin GitLab integration: follow task MRs, discussions and Pipelines without independent GitLab intake. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key } from '../core/index.ts'
import { gitlabMergeLinks, gitlabProjectContext, gitlabRepositories } from './gitlab-projects.ts'
import { GitlabAccountsSchema } from '../deployment.ts'
import { KV, record } from '../kv.ts'
import { sourceContext, health, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { pause, polled, cursorAt } from './poll.ts'
import { DiscussionSchema, GITLAB, MergeSchema, gitlabNoteTrigger, mergeChannel, mergeNumber, mergeThread, mergeThreadId, type Merge } from './gitlab-trigger.ts'
import { claimMerge, observeMerge, readMerge } from './gitlab-merge.ts'
import { gitlabChecks, gitlabThreadContext, pipelineSummary } from './gitlab-read.ts'
import { sendGitlab } from './gitlab-channel.ts'
import { ticketBranch } from './github-pull.ts'

export const GitlabConfigSchema = GitlabAccountsSchema.extend({
  pollSeconds: z.number().int().min(15).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
}).strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>
export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: GITLAB, title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '飞书任务的代码交付平台；仅跟踪已关联 MR 的评审、Pipeline 和合并关闭。', en: 'Code delivery for Feishu tasks; follows associated MRs, reviews, Pipelines and closure only.' },
  schema: GitlabConfigSchema,
  fields: [
    { key: 'host', type: 'text', label: { zh: 'GitLab 地址', en: 'GitLab origin' }, hint: { zh: '例如 https://git.company.example，不含项目路径。', en: 'For example https://git.company.example, without a project path.' } },
    { key: 'repository', type: 'text', label: { zh: '项目路径', en: 'Project path' }, hint: { zh: '支持 group/subgroup/project。配置后无需 GitHub；同时只配置一个代码平台。', en: 'Supports group/subgroup/project. GitHub is not required; configure one repository platform at a time.' } },
    { key: 'repositories', type: 'rows', label: { zh: '业务项目与仓库', en: 'Business projects and repositories' },
      hint: { zh: '填写后优先使用此列表。同一业务项目的仓库填写相同项目别名，仓库别名在项目内唯一。', en: 'When present, this list replaces the single project path. Use the same business project alias for related repositories.' },
      columns: [
        { key: 'workspace', type: 'text', label: { zh: '业务项目别名', en: 'Business project' } },
        { key: 'alias', type: 'text', label: { zh: '仓库别名', en: 'Repository alias' } },
        { key: 'path', type: 'text', label: { zh: '完整仓库路径', en: 'Repository path' } },
        { key: 'access', type: 'select', label: { zh: '用途', en: 'Access' }, options: [
          { value: 'write', label: { zh: '可修改', en: 'Modify' } }, { value: 'read', label: { zh: '仅参考', en: 'Reference' } }] },
        { key: 'enabled', type: 'select', label: { zh: '接收新任务', en: 'New tasks' }, options: [
          { value: 'yes', label: { zh: '启用', en: 'Enabled' } }, { value: 'no', label: { zh: '停用', en: 'Disabled' } }] },
      ] },
    { key: 'cli', type: 'text', label: { zh: '智能体的 glab CLI', en: 'Agent glab CLI' }, hint: { zh: '专用账号的 glab 包装脚本绝对路径。凭据由 CLI 管理，不填 Token。', en: 'Absolute path of a glab wrapper authenticated as the agent. Credentials stay in the CLI, not this form.' } },
    { key: 'validationCommand', type: 'text', label: { zh: '项目联合验证命令', en: 'Workspace validation command' }, hint: { zh: '可选，在跨仓工单根目录执行；目录为各仓库别名。需自行准备依赖与测试环境。', en: 'Optional. Runs in the cross-repository workspace root; repository directories use their aliases.' } },
    { key: 'validationCommands', type: 'rows', label: { zh: '按业务项目配置联合验证', en: 'Joint validation by business project' },
      columns: [{ key: 'workspace', type: 'text', label: { zh: '业务项目别名', en: 'Business project' } },
        { key: 'command', type: 'text', label: { zh: '联合验证命令', en: 'Joint validation command' } }] },
    { key: 'pollSeconds', type: 'number', min: 15, max: 3600, advanced: true, label: { zh: '轮询间隔 秒', en: 'Poll interval in seconds' } },
    { key: 'failuresBeforeError', type: 'number', min: 1, max: 20, advanced: true, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
  ],
  health: [GITLAB], scope: ({ meta }) => ({ listened: true, observed: meta.ci === true || meta.isMr === true }),
  channel: { send: sendGitlab, link: address => ({ url: address.url ?? '', label: { zh: `GitLab MR !${address.number ?? ''}`, en: `GitLab MR !${address.number ?? ''}` } }) },
  threadContext: gitlabThreadContext,
  find: (query, deployment) => {
    if (!deployment?.gitlab) return { threads: [], terms: [] }
    const repositories = gitlabRepositories(deployment)
    const links = gitlabMergeLinks(query, repositories)
    const short = /^!([1-9]\d*)$/.exec(query.trim())
    const unique = [...new Map(repositories.map(repository => [repository.projectId, repository])).values()]
    if (short && unique.length === 1) links.push({ repository: unique[0]!, iid: Number(short[1]) })
    return { threads: [...new Set(links.map(link => mergeThread(link.repository.projectId, link.iid)))], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).optional() }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: 'MR 评审参与者账号', en: 'MR review participant accounts' },
        hint: { zh: '关联 MR 的反馈沿用任务授权与评估规则；不会开启 GitLab 独立接单。', en: 'Feedback follows existing authorization and assessment rules; this does not enable independent GitLab intake.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } }] },
      { key: 'bots', type: 'rows', label: { zh: '自动评审机器人账号', en: 'Automated review bot accounts' }, columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } }] },
    ],
    explicit: { zh: '从飞书安排工作；本来源只接收任务关联 MR 的反馈。', en: 'Arrange work in Feishu; this source receives associated MR feedback only.' },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_HOST', description: { zh: 'GitLab 实例地址', en: 'GitLab instance origin' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT', description: { zh: 'GitLab 项目路径', en: 'GitLab project path' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT_ID', description: { zh: 'GitLab 项目 ID', en: 'GitLab numeric project ID' } },
      { key: 'DSH_SUPERAGENT_GITLAB_CLONE_URL', description: { zh: '用于准备工作目录的 HTTPS 仓库地址', en: 'HTTPS repository URL for preparing task directories' } },
      { key: 'DSH_SUPERAGENT_GITLAB_DEFAULT_BRANCH', description: { zh: '默认目标分支', en: 'Default target branch' } },
      { key: 'DSH_SUPERAGENT_GITLAB_ACCOUNT', description: { zh: '智能体的 GitLab 账号', en: 'Agent GitLab account' } },
      { key: 'DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL', description: { zh: '智能体提交邮箱', en: 'Agent commit email' } },
    ],
    values: ({ deployment }): Record<string, string> => {
      const account = deployment.gitlab
      return account ? { DSH_SUPERAGENT_GITLAB_HOST: account.host, DSH_SUPERAGENT_GITLAB_PROJECT: deployment.repository,
        DSH_SUPERAGENT_GITLAB_PROJECT_ID: String(account.projectId), DSH_SUPERAGENT_GITLAB_CLONE_URL: account.cloneUrl,
        DSH_SUPERAGENT_GITLAB_DEFAULT_BRANCH: account.defaultBranch, DSH_SUPERAGENT_GITLAB_ACCOUNT: account.login,
        DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: account.noreply } : {}
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.gitlab ? {
    cli: { zh: `当前账号 @${deployment.gitlab.login}，项目 ${deployment.gitlab.projectId}`, en: `Account @${deployment.gitlab.login}, project ${deployment.gitlab.projectId}` },
    ...deployment.gitlabRepositories ? Object.fromEntries(deployment.gitlabRepositories.map(repository => [
      `${repository.workspace}/${repository.alias}`, `${repository.path} · ${repository.projectId} · ${repository.defaultBranch} · ${repository.access}`])) : {},
    ...Object.fromEntries((deployment.gitlabErrors ?? []).map(item => [`${item.workspace}/${item.alias}`, item.error])),
  } : {},
}

/** Poll only associated MRs; discover agent-authored task branches solely to recover a missing report after a crash. */
export async function pollGitlab(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  if (!ctx.deployment.gitlabRepositories) return pollGitlabProject(ctx, signal)
  const repositories = [...gitlabRepositories(ctx.deployment), ...ctx.tickets.open().flatMap(ticket => ticket.gitlab?.repositories ?? [])]
  const unique = [...new Map(repositories.map(repository => [repository.projectId, repository])).values()]
  const failures: string[] = []
  // Limit independent repository probes so a large workspace does not saturate the GitLab instance.
  for (let offset = 0; offset < unique.length; offset += 3) {
    await Promise.all(unique.slice(offset, offset + 3).map(async repository => {
      const stateKey = record<{ failures: number; retryAt: number; error: string }>(`gitlab-project-health:${repository.projectId}`)
      const previous = ctx.state.get(stateKey)
      if (previous && previous.retryAt > Date.now()) { failures.push(`${repository.alias}: ${previous.error}`); return }
      const project = gitlabProjectContext(ctx, repository)
      const open = () => ctx.tickets.open().filter(ticket => ticket.gitlab?.repositories.some(item => item.projectId === repository.projectId))
      try {
        await project.commands.withSignal(AbortSignal.timeout(30_000)).gitlab(z.unknown(), '')
        await pollGitlabProject({ ...project, commands: project.commands.withSignal(AbortSignal.timeout(30_000)),
          tickets: { ...project.tickets, open }, report: () => {} }, signal)
        ctx.state.set(stateKey, undefined)
      } catch (error) {
        const count = (previous?.failures ?? 0) + 1
        ctx.state.set(stateKey, { failures: count, retryAt: Date.now() + Math.min(60_000 * 2 ** Math.min(count - 1, 5), 1_800_000), error: String(error) })
        failures.push(`${repository.alias}: ${String(error)}`)
      }
    }))
  }
  if (failures.length) throw new Error(failures.join('\n'))
  ctx.report(GITLAB, { state: 'ready', detail: `${unique.length} GitLab repositories`, at: new Date().toISOString() })
}
async function pollGitlabProject(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const account = ctx.deployment.gitlab
  if (!account) return
  const started = new Date().toISOString()
  const targets = new Set<number>()
  for (const thread of ctx.threads.subscribed(GITLAB)) {
    const iid = mergeNumber(thread.key, account.projectId)
    if (iid && polled(ctx, thread)) targets.add(iid)
  }
  const tickets = ctx.tickets.open()
  const failures: string[] = []
  for (const ticket of tickets) for (const follow of ticket.follows ?? []) {
    const iid = mergeNumber(follow.thread, account.projectId)
    if (iid && !follow.closed) targets.add(iid)
  }
  if (tickets.some(ticket => ticket.execution?.name)) {
    try {
      const merges = await ctx.commands.withSignal(signal).gitlabPages(MergeSchema, `merge_requests?state=opened&author_id=${account.userId}`)
      for (const mr of merges) {
        if (mr.author.id !== account.userId || mr.source_project_id !== account.projectId || mr.target_project_id !== account.projectId) continue
        const matches = tickets.filter(ticket => ticketBranch(ticket, mr.source_branch))
        if (matches.length === 1 && !matches[0]!.follows?.some(follow => !follow.closed && mergeNumber(follow.thread, account.projectId))) {
          const refused = claimMerge(ctx, matches[0]!.id, mr)
          if (!refused) targets.add(mr.iid)
        }
      }
    } catch (error) { if (signal?.aborted) return; failures.push(`MR recovery: ${String(error)}`) }
  }
  for (const iid of targets) {
    if (signal?.aborted || !ctx.config(GITLAB)) return
    const thread = mergeThread(account.projectId, iid)
    try {
      const commands = ctx.commands.withSignal(signal)
      const mr = await readMerge(ctx, iid, signal)
      if (mr.target_project_id !== account.projectId || mr.source_project_id !== account.projectId) throw new Error('MR belongs to another project')
      const since = ctx.state.get(KV.gitlab.cursor(account.projectId, iid)) ?? started
      const discussions = await commands.gitlabPages(DiscussionSchema, `merge_requests/${iid}/discussions`)
      const events = discussions.flatMap(discussion => discussion.notes.filter(note => !note.system && note.author.id !== account.userId
        && Date.parse(note.updated_at) >= Date.parse(since)).map(note => ({ discussion, note })))
        .sort((a, b) => a.note.updated_at.localeCompare(b.note.updated_at) || a.note.id - b.note.id)
      for (const { discussion, note } of events) await ctx.receive(gitlabNoteTrigger(account, mr, discussion, note))
      // Do not emit a stale Pipeline snapshot if a push changes the MR while its jobs are being read.
      if (mr.state === 'opened') {
        const checks = await gitlabChecks(commands, mr)
        const latest = await readMerge(ctx, iid, signal)
        if (latest.sha === mr.sha) {
          const state = KV.gitlab.ci(account.projectId, iid)
          const previous = ctx.state.get(state)
          const fingerprint = JSON.stringify({ head: checks.head, status: checks.status, pipeline: checks.pipeline?.id,
            jobs: checks.jobs.map(job => ({ id: job.id, name: job.name, status: job.status, allow_failure: !!job.allow_failure })) })
          if (previous?.fingerprint !== fingerprint) {
            const revision = (previous?.revision ?? 0) + 1
            await ctx.receive({ id: key('gitlab-ci', String(account.projectId), String(iid), String(revision)), source: GITLAB,
              threads: [{ source: GITLAB, id: mergeThreadId(account.projectId, iid) }], actor: { source: GITLAB, id: '' }, human: false,
              at: started, text: `${pipelineSummary(checks)}\nRead gitlab/projects/${account.projectId}/merges/${iid}/checks and gitlab/projects/${account.projectId}/jobs/<job-id>/trace for details.`,
              url: mr.web_url, channel: mergeChannel(account, iid), meta: { projectId: account.projectId, number: iid, isMr: true, ci: true, revision } })
            ctx.state.set(state, { fingerprint, revision })
          }
          ctx.threads.describe(thread, { facts: { ci: { label: 'Pipeline', value: checks.status, ...['failed', 'canceled'].includes(checks.status) ? { problem: true as const } : {} } } })
        }
        observeMerge(ctx, latest)
      } else observeMerge(ctx, mr)
      ctx.state.set(KV.gitlab.cursor(account.projectId, iid), cursorAt(started))
      ctx.threads.patch(thread, { pollError: undefined })
    } catch (error) {
      if (signal?.aborted) return
      failures.push(`!${iid}: ${String(error)}`)
      ctx.threads.patch(thread, { pollError: String(error) })
    }
  }
  if (failures.length) throw new Error(`GitLab reads failed: ${failures.slice(0, 3).join('; ')}`)
  ctx.report(GITLAB, { state: 'ready', detail: `${targets.size} associated MRs; no independent GitLab intake`, at: started })
}
export const name = 'dsh-superagent-gitlab'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitlabKind)
    const controller = new AbortController()
    const running = watch(source, controller.signal).catch((error: unknown) => source.report(GITLAB, { state: 'error', detail: String(error) }))
    return async () => { controller.abort(); await running }
  })
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report(GITLAB, health('paused', 'setupPending')); return }
  if (!ctx.deployment.gitlab) { ctx.report(GITLAB, health('paused', 'platformInactive')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<GitlabConfig>(GITLAB)
    try {
      if (config) await pollGitlab(ctx, signal)
      else ctx.report(GITLAB, health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures++
      if (!signal.aborted && failures >= (config?.failuresBeforeError ?? 3)) ctx.report(GITLAB, health('error', 'pollFailures', { count: String(failures), error: String(error) }))
    }
    await pause((config?.pollSeconds ?? 60) * 1000, signal)
  }
}
