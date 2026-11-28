/** Cross-repository regressions with real local git checkouts and the production routing/reporting entry points. */
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Engine, type GitlabRepository, type Ticket, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Effects } from '../src/app/effects.ts'
import { Outbox } from '../src/app/outbox.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { gitlabKind, pollGitlab } from '../src/sources/gitlab.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { gitlabProjectContext } from '../src/sources/gitlab-projects.ts'
import { MergeSchema, type Merge } from '../src/sources/gitlab-trigger.ts'
import { observeMerge } from '../src/sources/gitlab-merge.ts'
import { deferGitlabAcceptance, routeGitlab } from '../src/app/gitlab-routing.ts'
import { prepareGitlabWorkspace, gitlabWorkspaceHeads } from '../src/app/gitlab-workspace.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { TextCache } from '../src/app/cache.ts'
import { readResource, type ResourceHost } from '../src/app/resources.ts'
import { Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { testMachine } from './fixtures/deployment.ts'
import { feishu } from './fixtures/host.ts'
import type { Deployment } from '../src/deployment.ts'

vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let directory: string
let store: Store
const signal = new AbortController().signal
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test Agent', GIT_AUTHOR_EMAIL: 'agent@example.test', GIT_COMMITTER_NAME: 'Test Agent', GIT_COMMITTER_EMAIL: 'agent@example.test' }
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'gitlab-multi-')); store = new Store(join(directory, 'state.sqlite')) })
afterEach(() => { vi.restoreAllMocks(); store.close(); rmSync(directory, { recursive: true, force: true }) })

async function harness() {
  const repositories: GitlabRepository[] = []
  for (const [offset, alias] of ['ui', 'api'].entries()) {
    const bare = join(directory, `${alias}.git`), seed = join(directory, `seed-${alias}`)
    mkdirSync(seed)
    await git(directory, 'init', '--bare', bare)
    await git(seed, 'init', '-b', 'master')
    writeFileSync(join(seed, 'README.md'), alias + '\n')
    await git(seed, 'add', '.'); await git(seed, 'commit', '-m', 'Initial')
    await git(seed, 'remote', 'add', 'origin', bare); await git(seed, 'push', 'origin', 'master')
    repositories.push({ host: 'https://git.example.test', projectId: 101 + offset, alias, workspace: 'demo', path: `group/${alias}`,
      webUrl: `https://git.example.test/group/${alias}`, cloneUrl: bare, defaultBranch: 'master', access: 'write' })
  }
  const first = repositories[0]!
  const deployment: Deployment = { ...testMachine({ stateDir: directory }), repository: first.path,
    gitlab: { ...first, cli: 'glab-agent', login: 'agent', noreply: 'agent@example.test', userId: 7 }, gitlabRepositories: repositories,
    feishu: { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Bot' } }
  store.saveSettings(SettingsSchema.parse({ sources: {
    github: { enabled: false }, gitlab: { enabled: true, config: { host: first.host, cli: 'glab-agent', repositories: repositories.map(repo => ({
      workspace: repo.workspace, alias: repo.alias, path: repo.path, access: repo.access, enabled: 'yes' })) } },
    feishu: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }] } },
  }, policy: { sources: { feishu: { allowed: [{ id: 'ou_alice' }] } } } }))
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(gitlabKind); sources.register(feishuKind)
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, assessor: { request: vi.fn() }, outbox,
    deferAcceptance: trigger => deferGitlabAcceptance({ store, deployment, outbox }, trigger),
    prepareTicket: ticket => ({ ...ticket, gitlab: store.triggers.get(ticket.origin.triggerId)!.meta.gitlabWork as Ticket['gitlab'],
      execution: { name: 'cross-repo', directory: join(directory, 'work'), assignment: '' } }) })
  const commands = new Commands(() => deployment, {}, signal)
  const ctx = sourceContextOf({ store, sources, engine, commands, deployment, outbox, ready: Promise.resolve(), configured: () => true,
    receive: trigger => engine.receive(trigger) }, gitlabKind)
  const receive = (trigger: Trigger) => routeGitlab({ store, deployment, outbox, receive: item => engine.receive(item),
    reevaluate: id => engine.reevaluate(id) }, trigger)
  const accept = (text = '项目：demo，修改前后端') => {
    const trigger = feishu(String(store.tickets.list().length + 1), text)
    receive(trigger); engine.evaluateDue()
    const decision = engine.decide(trigger.id, { kind: 'accept', title: 'Cross repo', scope: 'requested', reason: 'explicit', name: 'cross-repo' })
    return store.tickets.get(decision.ticketId!)!
  }
  const subprocess = { spawn: (spec: { argv: string[]; cwd: string; signal: AbortSignal; env?: Record<string, string> }) => {
    let stdout = '', stderr = ''
    const done = exec(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: { ...gitEnv, ...spec.env }, signal: spec.signal }).then(result => {
      stdout = result.stdout; stderr = result.stderr; return { exitCode: 0 }
    }, error => { stdout = error.stdout ?? ''; stderr = error.stderr ?? ''; return { exitCode: typeof error.code === 'number' ? error.code : null } })
    return { done, collected: { stdout: { readFrom: () => ({ text: stdout }) }, stderr: { readFrom: () => ({ text: stderr }) } } }
  } }
  const context = { subprocess } as unknown as Context
  const resources = { store, commands, context, masterId: 'main', pages: new TextCache(100000), sourceLink: async () => ({}) } as unknown as ResourceHost
  const host = { store, engine, resources, gitlab: ctx, github: ctx,
    sessions: { relay: vi.fn(), notify: vi.fn() }, sendReplies: async () => {} } as unknown as ExecutorToolsHost
  const call = async (ticket: Ticket, name: string, args: unknown) => {
    const tool = executorTools(host, store.tickets.get(ticket.id)!).find(item => item.name === name)!
    return tool.execute(tool.schema.parse(args), signal) as Promise<Record<string, unknown>>
  }
  return { repositories, deployment, commands, ctx, engine, receive, accept, outbox, context, resources, call }
}

it('waits for an authorized project confirmation and preserves the original request through replay', async () => {
  const h = await harness()
  h.deployment.gitlabRepositories!.push({ ...h.repositories[0]!, workspace: 'other', alias: 'other' })
  const settings = store.settings()
  ;(settings.sources.gitlab!.config.repositories as unknown[]).push({ workspace: 'other', alias: 'other', path: 'group/ui', enabled: 'yes' })
  store.saveSettings(settings)
  const original = feishu('10', '给查询加筛选')
  expect(h.receive(original)).toBe('stored')
  expect(h.outbox.send).not.toHaveBeenCalled()
  expect(store.triggers.get(original.id)?.text).toBe(original.text)
  h.engine.evaluateDue()
  const outcome = { kind: 'accept' as const, title: 'Filter', scope: 'requested', reason: 'explicit', name: 'filter' }
  expect(h.engine.decide(original.id, outcome)).toMatchObject({ kind: 'ignore', reason: [expect.objectContaining({ code: 'said' })] })
  expect(store.tickets.list()).toHaveLength(0)
  expect(h.outbox.send).toHaveBeenCalledTimes(1)
  expect(h.receive(original)).toBe('duplicate')
  const confirmation = feishu('11', '项目：demo', { root_id: 'om_10', mentions: [] })
  h.receive(confirmation)
  expect(store.triggers.get(original.id)?.text).toBe(original.text)
  expect(store.triggers.get(original.id)?.meta.gitlabWork).toMatchObject({ workspace: 'demo' })
  expect(store.triggers.get(confirmation.id)?.meta.gitlabSelectionFor).toBe(original.id)
  h.engine.evaluateDue()
  const accepted = h.engine.decide(original.id, outcome)
  expect(store.tickets.get(accepted.ticketId!)?.origin.triggerId).toBe(original.id)
  expect(h.receive(original)).toBe('duplicate')
})

it('resumes partial workspace preparation without resetting existing commits', async () => {
  const h = await harness(), ticket = h.accept()
  await prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: signal }, ticket)
  const work = store.tickets.get(ticket.id)!
  const ui = join(work.execution!.directory, 'ui')
  writeFileSync(join(ui, 'README.md'), 'updated\n')
  await git(ui, 'add', '.'); await git(ui, 'commit', '-m', 'Change')
  const sha = await git(ui, 'rev-parse', 'HEAD')
  await prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: signal }, work)
  expect(await git(ui, 'rev-parse', 'HEAD')).toBe(sha)
  expect(Object.keys(store.tickets.get(ticket.id)!.gitlab!.prepared!)).toHaveLength(2)
  expect(h.outbox.send).not.toHaveBeenCalled()
})

it('notifies the original Feishu topic once per failed clone and Assignment through the durable outbox', async () => {
  const h = await harness(), ticket = h.accept()
  // Let the first repository succeed, then fail the second with a real git clone error.
  ticket.gitlab!.repositories[1]!.cloneUrl = join(directory, 'missing.git')
  store.tickets.save(ticket)
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(feishuKind)
  const effects = new Effects(store, new HealthBoard())
  const outbox = new Outbox({ store, sources, effects, commands: h.commands, paused: () => false })
  const send = vi.spyOn(h.commands, 'lark').mockResolvedValue({})
  const host = { context: h.context, store, outbox, lifetime: signal }
  await expect(prepareGitlabWorkspace(host, ticket)).rejects.toThrow()
  const [notice] = store.receipts.waiting()
  expect(notice).toMatchObject({ ticketId: ticket.id, kind: 'notice', channel: store.triggers.get(ticket.origin.triggerId)!.channel,
    text: expect.stringContaining('仓库 api 拉取失败') })
  expect(notice!.text).toContain('尚未开始分析')
  expect(store.tickets.get(ticket.id)!.gitlab!.prepared).toHaveProperty('101')
  // A restart/automatic retry may use a freshly loaded Ticket; it must retain the same message id.
  await expect(prepareGitlabWorkspace(host, store.tickets.get(ticket.id)!)).rejects.toThrow()
  expect(store.receipts.waiting()).toHaveLength(1)
  effects.start()
  await outbox.sent()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]![0]).toEqual(expect.arrayContaining(['--message-id', 'om_1', '--reply-in-thread', '--idempotency-key', notice!.id]))
  await expect(prepareGitlabWorkspace(host, store.tickets.get(ticket.id)!)).rejects.toThrow()
  await outbox.sent()
  expect(send).toHaveBeenCalledTimes(1)
  h.engine.report(ticket.id, { state: 'failed', summary: 'Clone failed' })
  const retried = h.engine.retryTicket(ticket.id)
  await expect(prepareGitlabWorkspace(host, retried)).rejects.toThrow()
  await outbox.sent()
  expect(send).toHaveBeenCalledTimes(2)
  await effects.drain()
})

it.each([
  ['fetch-pack: unexpected disconnect while reading sideband packet', false, '网络连接失败或传输中断'],
  ['fatal: Authentication failed for https://secret:credential@git.example.test/ui.git', false, '仓库不存在或没有访问权限'],
  ['fetch-pack: unexpected disconnect while reading sideband packet', true, '准备仓库超过 5 分钟时限'],
] as const)('reports a bounded clone failure reason (%s; timeout=%s)', async (diagnostic, timedOut, reason) => {
  const h = await harness(), ticket = h.accept()
  if (timedOut) vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')))
  vi.spyOn(h.context.subprocess, 'spawn').mockReturnValue({ done: Promise.resolve({ exitCode: 128 }),
    collected: { stderr: { readFrom: () => ({ text: diagnostic }) } } } as never)
  await expect(prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: signal }, ticket)).rejects.toThrow(diagnostic)
  expect(h.outbox.send).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(reason) }))
  expect(JSON.stringify(h.outbox.send.mock.calls)).not.toContain('secret:credential')
})

it('does not send a clone failure notice during shutdown', async () => {
  const h = await harness(), ticket = h.accept(), stopped = new AbortController()
  vi.spyOn(h.context.subprocess, 'spawn').mockImplementation(() => {
    stopped.abort()
    return { done: Promise.resolve({ exitCode: null }), collected: {} } as never
  })
  await expect(prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: stopped.signal }, ticket)).rejects.toThrow()
  expect(h.outbox.send).not.toHaveBeenCalled()
})

it('isolates project-qualified reads and rejects ambiguous or unauthorized IDs', async () => {
  const h = await harness(), ticket = h.accept()
  const paths: string[] = []
  vi.spyOn(Commands.prototype, 'gitlabRaw').mockImplementation(async function(this: Commands, path) {
    paths.push(`${this.deployment.gitlab!.projectId}/${path}`)
    return JSON.stringify({ id: 1, marker: this.deployment.gitlab!.projectId })
  })
  const first = await readResource(h.resources, 'gitlab/projects/101/jobs/1/trace', 0, undefined, ticket.id, signal)
  expect(JSON.stringify(first)).toContain('101')
  await expect(readResource(h.resources, 'gitlab/merges/12', 0, undefined, ticket.id, signal)).rejects.toThrow('ambiguous')
  await expect(readResource(h.resources, 'gitlab/projects/999/jobs/1/trace', 0, undefined, ticket.id, signal)).rejects.toThrow('outside')
  expect(paths).toEqual(['101/jobs/1/trace'])
})

it('delivers two same-number MRs, checks actual commits and ends only after both merge', async () => {
  const h = await harness(), ticket = h.accept()
  await prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: signal }, ticket)
  await h.call(ticket, 'orchestrator_gitlab_plan', { repositories: h.repositories.map(repo => ({ project_id: repo.projectId, action: 'modify', reason: 'Required for shared feature' })), merge_order: [102, 101] })
  const mrs = new Map<number, Merge>()
  vi.spyOn(Commands.prototype, 'gitlabRaw').mockImplementation(async function(this: Commands, path) {
    const repository = h.repositories.find(item => item.projectId === this.deployment.gitlab!.projectId)!
    const mr = mrs.get(repository.projectId)
    if (!path) return JSON.stringify({ id: repository.projectId })
    if (path.startsWith('merge_requests?')) return JSON.stringify(mr?.state === 'opened' ? [mr] : [])
    if (path.endsWith('/discussions') || path.includes('/pipelines?')) return '[]'
    if (path === 'merge_requests/12' && mr) return JSON.stringify(mr)
    throw new Error(`Unexpected test API ${path}`)
  })
  for (const repo of h.repositories) {
    const cwd = join(ticket.execution!.directory, repo.alias)
    writeFileSync(join(cwd, 'README.md'), 'Feature contract v1\n')
    await git(cwd, 'add', '.'); await git(cwd, 'commit', '-m', 'Feature contract'); await git(cwd, 'push', 'origin', 'HEAD')
    mrs.set(repo.projectId, MergeSchema.parse({ iid: 12, title: 'Feature', state: 'opened', source_branch: 'codex/cross-repo', target_branch: 'master',
      source_project_id: repo.projectId, target_project_id: repo.projectId, author: { id: 7, username: 'agent' }, sha: await git(cwd, 'rev-parse', 'HEAD'),
      web_url: `${repo.webUrl}/-/merge_requests/12`, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), draft: false }))
    await h.call(ticket, 'orchestrator_report', { state: 'progress', mr_project_id: repo.projectId, mr_number: 12, summary: `${repo.webUrl}/-/merge_requests/12` })
    await h.call(ticket, 'orchestrator_gitlab_check', { project_id: repo.projectId, command: 'git diff --check HEAD~1 HEAD' })
  }
  await expect(h.call(ticket, 'orchestrator_report', { state: 'progress', mr_project_id: 101, mr_number: 12,
    summary: `${h.repositories[1]!.webUrl}/-/merge_requests/12` })).rejects.toThrow('conflicts')
  writeFileSync(join(ticket.execution!.directory, 'ui', 'uncommitted.txt'), 'unfinished')
  await expect(h.call(ticket, 'orchestrator_report', { state: 'ready', summary: 'Ready' })).rejects.toThrow('unfinished')
  rmSync(join(ticket.execution!.directory, 'ui', 'uncommitted.txt'))
  await h.call(ticket, 'orchestrator_report', { state: 'ready', summary: 'Feature and checks ready; no joint command configured' })
  expect(store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const first = h.repositories[0]!, second = h.repositories[1]!
  observeMerge(gitlabProjectContext(h.ctx, first), { ...mrs.get(first.projectId)!, state: 'merged', merged_at: new Date().toISOString() })
  expect(store.tickets.get(ticket.id)!.ended).toBeUndefined()
  observeMerge(gitlabProjectContext(h.ctx, second), { ...mrs.get(second.projectId)!, state: 'merged', merged_at: new Date().toISOString() })
  expect(store.tickets.get(ticket.id)!.ended?.outcome).toBe('merged')
  expect(store.tickets.get(ticket.id)!.assignments.at(-1)!.report!.summary).toContain('api')
})

it('keeps cross-repository skill selection separate from a legacy worker', async () => {
  const h = await harness()
  const prompts = new Prompts(store, () => 100000, () => [{ key: 'DSH_SUPERAGENT_GITLAB_HOST', value: h.deployment.gitlab!.host, owner: 'gitlab', description: { zh: '', en: '' } },
    { key: 'DSH_SUPERAGENT_GITLAB_REPOSITORIES', value: '[]', owner: 'gitlab', description: { zh: '', en: '' } }], () => true)
  expect(prompts.skills(defaultPrompts()).find(([name]) => name === 'gitlab')![1]).toContain('orchestrator_gitlab_plan')
  expect(prompts.skills(defaultPrompts(), false).find(([name]) => name === 'gitlab')![1]).toContain('Use only the configured GitLab project')
})

it('rejects cross-project follow-ups before forwarding them to an existing worker', async () => {
  const h = await harness(), ticket = h.accept()
  const before = store.tickets.get(ticket.id)!.inputs.length
  h.receive(feishu('21', '项目：unknown，改另一个项目', { root_id: 'om_1' }))
  expect(store.tickets.get(ticket.id)!.inputs).toHaveLength(before)
  expect(h.outbox.send).toHaveBeenCalled()
  h.receive(feishu('22', '继续原需求', { root_id: 'om_1' }))
  expect(store.tickets.get(ticket.id)!.inputs.length).toBeGreaterThan(before)
  expect(store.tickets.get(ticket.id)!.gitlab!.repositories).toHaveLength(2)
})

it.each([true, false])('keeps partial closure pending when own and adopted MRs coexist (own=%s)', async own => {
  const h = await harness(), ticket = h.accept()
  const stored = store.tickets.get(ticket.id)!
  stored.gitlab!.plan = { 101: { action: 'modify', reason: 'UI' }, 102: { action: 'modify', reason: 'API' } }
  stored.gitlab!.readyHeads = { 101: 'a', 102: 'b' }
  stored.gitlab!.delivery = { 101: { iid: 12, url: 'ui', sha: 'a', state: 'opened' }, 102: { iid: 12, url: 'api', sha: 'b', state: 'opened' } }
  store.tickets.save(stored)
  h.engine.bindThread(ticket.id, { source: 'gitlab', id: '101:mr:12' }, own)
  h.engine.bindThread(ticket.id, { source: 'gitlab', id: '102:mr:12' }, false)
  h.engine.report(ticket.id, { state: 'ready', summary: 'Test core closure' })
  h.engine.threadClosed({ source: 'gitlab', id: '101:mr:12' }, 'merged', new Date().toISOString())
  expect(store.tickets.get(ticket.id)!.ended).toBeUndefined()
  h.engine.threadClosed({ source: 'gitlab', id: '102:mr:12' }, 'closed', new Date().toISOString())
  expect(store.tickets.get(ticket.id)!.ended).toBeUndefined()
})

it('invalidates joint verification after another commit', async () => {
  const h = await harness(), ticket = h.accept()
  await prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: signal }, ticket)
  const stored = store.tickets.get(ticket.id)!
  stored.gitlab!.validationCommand = 'test -f ui/README.md && test -f api/README.md'
  store.tickets.save(stored)
  await h.call(ticket, 'orchestrator_gitlab_validate', {})
  const before = store.tickets.get(ticket.id)!.gitlab!.validation!.heads
  const cwd = join(ticket.execution!.directory, 'ui')
  writeFileSync(join(cwd, 'README.md'), 'New commit\n')
  await git(cwd, 'add', '.'); await git(cwd, 'commit', '-m', 'New head')
  const after = await gitlabWorkspaceHeads({ context: h.context, store, lifetime: signal }, store.tickets.get(ticket.id)!)
  expect(before[101]).not.toBe(after[101])
})

it('refuses an unrelated MR before changing its title or description', async () => {
  const h = await harness(), ticket = h.accept()
  await prepareGitlabWorkspace({ context: h.context, store, outbox: h.outbox, lifetime: signal }, ticket)
  const foreign = MergeSchema.parse({ iid: 12, title: 'Human work', state: 'opened', source_branch: 'codex/cross-repo', target_branch: 'master',
    source_project_id: 101, target_project_id: 101, author: { id: 900, username: 'human' }, sha: 'abc123',
    web_url: `${h.repositories[0]!.webUrl}/-/merge_requests/12`, created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  const writes: string[] = []
  vi.spyOn(Commands.prototype, 'gitlabRaw').mockImplementation(async (_path, ...flags) => {
    if (flags.includes('PUT') || flags.includes('POST')) writes.push('write')
    return JSON.stringify([foreign])
  })
  await expect(h.call(ticket, 'orchestrator_gitlab_merge', { project_id: 101, title: 'Updated' })).rejects.toThrow('explicitly named')
  expect(writes).toEqual([])
})

it('preserves verified delivery when answering an explicit status question', async () => {
  const h = await harness(), ticket = h.accept()
  const stored = store.tickets.get(ticket.id)!
  stored.gitlab!.readyHeads = { 101: 'a', 102: 'b' }
  store.tickets.save(stored)
  const question = feishu('90', '进展如何？', { root_id: 'om_1' })
  h.receive(question)
  h.engine.report(ticket.id, { state: 'progress', summary: 'Waiting for review', answers: question.id })
  expect(store.tickets.get(ticket.id)!.gitlab!.readyHeads).toEqual({ 101: 'a', 102: 'b' })
})
