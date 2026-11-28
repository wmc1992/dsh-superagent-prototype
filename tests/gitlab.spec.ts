/** GitLab integration contracts: scoped APIs, Feishu-origin binding, review/CI delivery and durable lifecycle. */
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Engine, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { sourceContextOf } from '../src/app/source-context.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Commands, CliError } from '../src/infra/commands.ts'
import { agentVariables, workerBin, workerGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { GitlabAccountsSchema, resolveGitlabDeployment, type Deployment, type GitlabAccount } from '../src/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { feishuKind, feishuTrigger } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { gitlabKind, pollGitlab } from '../src/sources/gitlab.ts'
import { DiscussionSchema, MergeSchema, gitlabNoteTrigger, mergeChannel, mergeThread, mentionedMerge, type Merge, type GitlabNote } from '../src/sources/gitlab-trigger.ts'
import { claimMerge, mergeEndNotices, observeMerge } from '../src/sources/gitlab-merge.ts'
import { gitlabChecks, pipelineSummary, readGitlab, readGitlabRepositoryPath } from '../src/sources/gitlab-read.ts'
import { sendGitlab } from '../src/sources/gitlab-channel.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { Prompts, defaultPrompts } from '../src/app/prompts.ts'
import { environmentOf } from '../src/app/execution-environment.ts'
import { readRepositoryPath } from '../src/sources/github-read.ts'
import { KV } from '../src/kv.ts'
import { testMachine } from './fixtures/deployment.ts'
import { setupChanged } from '../src/app/setup.ts'
import { startRuntime, feishu } from './fixtures/host.ts'

const exec = promisify(execFile)
const NOW = '2026-11-17T12:00:00.000Z'
const account: GitlabAccount = { host: 'https://git.example.test', projectId: 101, userId: 24, login: 'agent',
  cli: '/bin/false', noreply: '24-agent@users.noreply.git.example.test', webUrl: 'https://git.example.test/group/sub/project',
  cloneUrl: 'https://git.example.test/group/sub/project.git', defaultBranch: 'master' }
const merge = (overrides: Partial<Merge> = {}): Merge => MergeSchema.parse({ iid: 12, title: 'Fix export', description: 'Export fix', state: 'opened',
  web_url: `${account.webUrl}/-/merge_requests/12`, author: { id: 24, username: 'agent' }, source_branch: 'agent/fix-export', target_branch: 'master',
  source_project_id: 101, target_project_id: 101, sha: 'abc123', created_at: NOW, updated_at: NOW, ...overrides })
const note = (overrides: Partial<GitlabNote> = {}): GitlabNote => ({ id: 42, body: 'Please fix the alignment', author: { id: 50, username: 'reviewer' },
  created_at: NOW, updated_at: NOW, system: false, ...overrides })
const discussion = (notes = [note()]) => DiscussionSchema.parse({ id: 'discussion-1', individual_note: false, notes })
let dir: string
const stores: Store[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gitlab-')); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW) })
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); for (const store of stores.splice(0)) store.close(); rmSync(dir, { recursive: true, force: true }) })

function harness() {
  const store = new Store(join(dir, `db-${stores.length}.sqlite`)); stores.push(store)
  store.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' }, sources: {
    gitlab: { enabled: true, config: { host: account.host, repository: 'group/sub/project', cli: '/bin/false' } },
    feishu: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }] } },
  }, policy: { sources: { feishu: { allowed: [{ id: 'ou_alice' }] }, gitlab: { allowed: [{ id: 'reviewer' }] } } } }))
  const deployment: Deployment = { ...testMachine({ stateDir: dir }), repository: 'group/sub/project', gitlab: account,
    feishu: { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Bot' } }
  const board = new HealthBoard(), sources = new SourceRegistry(() => store.settings(), board)
  sources.register(gitlabKind); sources.register(feishuKind)
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn() }, executor, outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
    prepareTicket: ticket => ({ ...ticket, execution: { name: 'fix-export', directory: join(dir, 'work'), assignment: '' } }) })
  const received: Trigger[] = []
  const ctx = sourceContextOf({ store, engine, commands, sources, deployment, outbox: { send: vi.fn() }, ready: Promise.resolve(), configured: () => true,
    receive: trigger => { received.push(trigger); return engine.receive(trigger) } }, gitlabKind)
  function accept(text = 'Fix export', sender = 'ou_alice') {
    const trigger = feishuTrigger({ message_id: `om_${store.tickets.list().length}`, chat_id: 'oc_team', chat_type: 'group', sender_id: sender,
      sender_type: 'user', content: text, create_time: String(Date.now()), mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
    engine.receive(trigger); engine.evaluateDue()
    const decision = engine.decide(trigger.id, { kind: 'accept', title: 'Fix export', scope: 'small', reason: 'requested', name: 'fix-export' })
    return store.tickets.get(decision.ticketId!)!
  }
  return { store, deployment, board, sources, commands, engine, ctx, accept, received, executor }
}
/** Stub the executable boundary, preserving project routing, schema validation and real pagination code. */
function route(commands: Commands, routes: Record<string, unknown>) {
  const paths: string[] = []
  vi.spyOn(commands, 'withSignal').mockReturnValue(commands)
  const run = vi.spyOn(commands, 'run').mockImplementation(async (_program, args) => {
    expect(args.slice(0, 3)).toEqual(['api', '--hostname', 'git.example.test'])
    const path = args[3]!.replace(/^projects\/101\/?/, '')
    paths.push(path)
    const base = path.split('?')[0]!
    const candidate = routes[path] ?? routes[base]
    const output = typeof candidate === 'function' ? await (candidate as (args: string[], path: string) => unknown)(args, path) : candidate
    if (output instanceof Error) throw output
    if (output === undefined) throw new Error(`Unexpected GitLab read: ${path}`)
    return typeof output === 'string' ? output : JSON.stringify(output)
  })
  return { paths, run }
}

describe('GitLab setup and execution environment', () => {
  it('recognizes MR references only in the configured project', () => {
    const h = harness()
    expect(gitlabKind.find?.('!12', h.deployment).threads).toEqual(['gitlab:101:mr:12'])
    expect(gitlabKind.find?.(`${account.webUrl}/-/merge_requests/12#note_42`, h.deployment).threads).toEqual(['gitlab:101:mr:12'])
    for (const url of ['https://other.test/group/sub/project/-/merge_requests/12', `${account.webUrl}/-/merge_requests/12/other/-/merge_requests/13`]) {
      expect(gitlabKind.find?.(url, h.deployment).threads).toEqual([])
    }
  })
  it('resolves a self-hosted nested project without a GitHub account and checks push-level membership', async () => {
    const cli = join(dir, 'glab-agent'); writeFileSync(cli, '#!/bin/sh\nexit 0\n'); chmodSync(cli, 0o755)
    const probe = vi.fn(async (argv: string[]) => {
      expect(argv.slice(0, 4)).toEqual([cli, 'api', '--hostname', 'git.example.test'])
      return JSON.stringify(argv[4] === 'user' ? { id: 24, username: 'agent', commit_email: 'agent@example.test' }
        : { id: 101, path_with_namespace: 'group/sub/project', web_url: account.webUrl, http_url_to_repo: account.cloneUrl, default_branch: 'master', archived: false,
          permissions: { project_access: null, group_access: { access_level: 30 } } })
    })
    const configured = await resolveGitlabDeployment(testMachine({ stateDir: dir }), { host: account.host, repository: 'group/sub/project', cli }, probe)
    expect(configured.github).toBeUndefined()
    expect(configured.gitlab).toMatchObject({ projectId: 101, userId: 24, login: 'agent', noreply: 'agent@example.test', defaultBranch: 'master' })
    expect(probe.mock.calls[1]![0][4]).toBe('projects/group%2Fsub%2Fproject')
    probe.mockImplementation(async argv => JSON.stringify(argv[4] === 'user' ? { id: 24, username: 'agent' }
      : { id: 101, path_with_namespace: 'group/sub/project', web_url: account.webUrl, http_url_to_repo: account.cloneUrl, default_branch: 'master', archived: false,
        permissions: { project_access: { access_level: 20 }, group_access: null } }))
    await expect(resolveGitlabDeployment(testMachine(), { host: account.host, repository: 'group/sub/project', cli }, probe)).rejects.toMatchObject({ code: 'gitlabReadOnly' })
  })
  it('rejects credential-bearing hosts and invalid project paths', () => {
    for (const host of ['https://user:secret@git.example.test', 'https://git.example.test/project', 'https://git.example.test?token=x']) {
      expect(GitlabAccountsSchema.safeParse({ host, repository: 'group/project' }).success).toBe(false)
    }
    expect(GitlabAccountsSchema.safeParse({ host: account.host, repository: 'group/../project' }).success).toBe(false)
  })
  it('selects platform changes without changing ordinary source switches into account changes', () => {
    const original = SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'a/b', cli: 'gh' } } } })
    expect(setupChanged(original, { ...original, sources: { github: { ...original.sources.github!, enabled: false } } })).toBe(false)
    const gitlab = { enabled: true, config: { repository: 'group/project', host: account.host, cli: 'glab' } }
    expect(setupChanged(original, { ...original, sources: { ...original.sources, gitlab } })).toBe(true)
  })
  it('writes a host-specific credential helper and glab shim without exposing an ambient personal token', async () => {
    const h = harness()
    const cli = join(dir, 'agent-glab'); writeFileSync(cli, '#!/bin/sh\necho "$GITLAB_HOST:$*"\n'); chmodSync(cli, 0o755)
    await writeEnvironment({ ...h.deployment, gitlab: { ...account, cli } }, ['personal-glab'])
    const config = readFileSync(workerGitConfig(dir), 'utf8')
    expect(config).toContain('[credential "https://git.example.test"]')
    expect(config).not.toContain('github.com')
    expect((await exec(join(workerBin(dir), 'glab'), ['api', 'user'])).stdout).toBe('git.example.test:api user\n')
    await expect(exec(join(workerBin(dir), 'gh'), ['api', 'user'])).rejects.toMatchObject({ code: 1 })
    expect(agentVariables(dir)).toMatchObject({ GITLAB_TOKEN: undefined, GITLAB_ACCESS_TOKEN: undefined, CI_JOB_TOKEN: undefined })
  })
})

describe('MR identity and reporting', () => {
  it('binds an agent task MR, rejects wrong branches/projects and prevents double ownership', () => {
    const h = harness(), ticket = h.accept()
    expect(claimMerge(h.ctx, ticket.id, merge({ source_branch: 'someone-else' }))).toContain('task branch')
    expect(claimMerge(h.ctx, ticket.id, merge({ target_project_id: 999 }))).toContain('configured')
    expect(h.store.tickets.get(ticket.id)?.follows).toBeUndefined()
    expect(claimMerge(h.ctx, ticket.id, merge())).toBeUndefined()
    expect(h.store.tickets.get(ticket.id)?.follows).toEqual([{ thread: 'gitlab:101:mr:12', own: true }])
    const other = h.accept('Another request')
    expect(claimMerge(h.ctx, other.id, merge())).toContain('another active ticket')
    expect(mergeThread(999, 12)).not.toBe(mergeThread(101, 12))
  })
  it('adopts an existing MR only when its canonical URL or IID was explicitly named in Feishu', () => {
    const h = harness(), ticket = h.accept(`Please update ${account.webUrl}/-/merge_requests/12`)
    expect(claimMerge(h.ctx, ticket.id, merge({ author: { id: 50, username: 'reviewer' }, source_branch: 'existing' }))).toBeUndefined()
    expect(h.store.tickets.get(ticket.id)?.follows?.[0]?.own).toBe(false)
    expect(mentionedMerge('Please fix !12', account, 12)).toBe(true)
    expect(mentionedMerge('Please fix !123', account, 12)).toBe(false)
    expect(mentionedMerge('https://other.test/group/sub/project/-/merge_requests/12', account, 12)).toBe(false)
  })
  it('reports and binds mr_number atomically, while rejecting the GitHub field in GitLab mode', async () => {
    const h = harness(), ticket = h.accept()
    route(h.commands, { 'merge_requests/12': merge() })
    const host = { engine: h.engine, store: h.store, resources: {}, github: h.ctx, gitlab: h.ctx,
      sessions: { relay: vi.fn(), notify: vi.fn() }, sendReplies: async () => {} } as unknown as ExecutorToolsHost
    const tool = executorTools(host, ticket).find(item => item.name === 'orchestrator_report')!
    const report = async (args: unknown) => tool.execute(tool.schema.parse(args), new AbortController().signal)
    await expect(report({ state: 'progress', summary: 'MR created', pr_number: 12 })).rejects.toThrow('mr_number')
    await expect(report({ state: 'progress', summary: 'MR created', mr_number: 12 })).resolves.toMatchObject({ reported: true })
    expect(h.store.tickets.get(ticket.id)?.follows?.[0]?.thread).toBe('gitlab:101:mr:12')
    await report({ state: 'ready', summary: `${account.webUrl}/-/merge_requests/12`, mr_number: 12 })
    expect(h.store.tickets.get(ticket.id)?.ended).toBeUndefined()
  })
})

describe('GitLab reads and delivery', () => {
  it('pins APIs to the configured host/project and fails on another host or traversal', async () => {
    const h = harness(), calls = route(h.commands, { 'merge_requests/12': merge() })
    await h.commands.gitlab(MergeSchema, 'merge_requests/12')
    expect(calls.run.mock.calls[0]![1][3]).toBe('projects/101/merge_requests/12')
    for (const path of ['https://other.test/project', '/projects/999', '../users', '%2e%2e/users']) {
      await expect(h.commands.gitlab(z.unknown(), path)).rejects.toThrow('restricted')
    }
    await expect(h.commands.gitlabRaw('merge_requests', '--hostname=other.test')).rejects.toThrow('restricted')
  })
  it('reads all explicit API pages and routes assessment file reads through GitLab', async () => {
    const h = harness()
    const calls = route(h.commands, { 'repository/tree': (_args: string[], path: string) => path.includes('page=2') ? [{ name: 'last.ts' }]
      : Array.from({ length: 100 }, (_, i) => ({ name: `file${i}.ts` })), 'repository/files/src%2Fmain.ts/raw': 'export const ok = true' })
    expect((await readGitlabRepositoryPath(h.commands, 'src', 'directory')).split('\n')).toHaveLength(101)
    expect(calls.paths).toContain('repository/tree?ref=master&path=src&per_page=100&page=2')
    expect(await readRepositoryPath(h.commands, 'src/main.ts', 'file')).toBe('export const ok = true')
    await expect(readGitlabRepositoryPath(h.commands, '../secret', 'file')).rejects.toThrow('non-hidden')
  })
  it('reads paginated notes, discussion context and bounded job traces', async () => {
    const h = harness()
    route(h.commands, { 'merge_requests/12': merge(), 'merge_requests/12/notes': Array.from({ length: 20 }, (_, id) => note({ id })),
      'merge_requests/12/discussions/discussion-1': discussion([note(), note({ id: 43, body: 'Reply' })]), 'jobs/9/trace': 'x'.repeat(70000) })
    expect(await readGitlab(h.commands, 'gitlab/merges/12/notes/1')).toMatchObject({ next_resource: 'gitlab/merges/12/notes/2' })
    expect(await readGitlab(h.commands, 'gitlab/merges/12/discussions/discussion-1')).toMatchObject({ messages: [{ id: '42' }, { id: '43', reply_to: '42' }] })
    expect((await readGitlab(h.commands, 'gitlab/jobs/9/trace') as { trace: string }).trace).toHaveLength(60000)
  })
  it('replies under the original discussion once, even if a successful POST lost its response', async () => {
    const h = harness(); let posted = false
    const message = { id: 'reply-1', channel: mergeChannel(account, 12, 'discussion-1'), text: 'Fixed', kind: 'reply' as const }
    const calls = route(h.commands, { 'merge_requests/12/discussions/discussion-1': () => ({ notes: posted ? [note({ author: { id: 24, username: 'agent' }, body: 'Fixed\n<!-- dsh-superagent:reply-1 -->' })] : [] }),
      'merge_requests/12/discussions/discussion-1/notes': () => { posted = true; return new CliError('response lost') } })
    await expect(sendGitlab(h.ctx, message)).rejects.toThrow('response lost')
    await expect(sendGitlab(h.ctx, message)).resolves.toBe('sent')
    expect(calls.paths.filter(path => path.endsWith('/notes'))).toHaveLength(1)
    await expect(sendGitlab(h.ctx, { ...message, channel: { ...message.channel, address: { ...message.channel.address, project: '999' } } })).rejects.toThrow('project')
  })
})

describe('associated MR polling and persistence', () => {
  const pipelineRoutes = () => ({ 'merge_requests': [merge()], 'merge_requests/12': merge(), 'merge_requests/12/discussions': [discussion()],
    'merge_requests/12/pipelines': [{ id: 7, sha: 'abc123', status: 'failed' }], 'pipelines/7': { id: 7, sha: 'abc123', status: 'failed' },
    'pipelines/7/jobs': [{ id: 9, name: 'test', status: 'failed' }] })
  it('does not scan GitLab events or Issues when there is no Feishu task', async () => {
    const h = harness(), calls = route(h.commands, {})
    await pollGitlab(h.ctx)
    expect(calls.paths).toEqual([])
    expect(h.store.tickets.list()).toEqual([])
  })
  it('recovers a missing MR report by exact agent branch ownership and forwards review/CI to that task', async () => {
    const h = harness(), ticket = h.accept(), calls = route(h.commands, pipelineRoutes())
    await pollGitlab(h.ctx)
    expect(h.store.tickets.get(ticket.id)?.follows?.[0]?.thread).toBe('gitlab:101:mr:12')
    expect(h.received.filter(item => !item.meta.ci)).toHaveLength(1)
    expect(h.received.find(item => item.meta.ci)?.text).toContain('failed jobs: test')
    expect(h.store.tickets.get(ticket.id)?.inputs.some(input => input.kind === 'trigger' && input.triggerId === h.received[0]!.id)).toBe(true)
    const count = h.store.read.triggers({}, 0, 100).items.length
    await pollGitlab(h.ctx)
    expect(h.store.read.triggers({}, 0, 100).items).toHaveLength(count)
    expect(calls.paths.every(path => !/issues|events|notifications/.test(path))).toBe(true)
  })
  it('keeps failed reads retryable without advancing the cursor, and clears the polling error on recovery', async () => {
    const h = harness(), ticket = h.accept()
    expect(claimMerge(h.ctx, ticket.id, merge())).toBeUndefined()
    const cursor = h.store.get(KV.gitlab.cursor(101, 12))
    const routes: Record<string, unknown> = { ...pipelineRoutes(), 'merge_requests/12/discussions': new CliError('HTTP 403', 403) }
    route(h.commands, routes)
    await expect(pollGitlab(h.ctx)).rejects.toThrow('403')
    expect(h.store.get(KV.gitlab.cursor(101, 12))).toBe(cursor)
    expect(h.store.threads.get('gitlab:101:mr:12')?.meta.pollError).toContain('403')
    routes['merge_requests/12/discussions'] = [discussion()]
    await pollGitlab(h.ctx)
    expect(h.store.threads.get('gitlab:101:mr:12')?.meta.pollError).toBeUndefined()
  })
  it('never treats an old, missing, canceled or manual Pipeline as passed', async () => {
    const h = harness()
    const routes: Record<string, unknown> = { 'merge_requests/12/pipelines': [{ id: 7, sha: 'old', status: 'success' }] }
    route(h.commands, routes)
    expect(await gitlabChecks(h.commands, merge())).toMatchObject({ status: 'outdated', jobs: [] })
    routes['merge_requests/12/pipelines'] = []
    expect(pipelineSummary(await gitlabChecks(h.commands, merge()))).toContain('not a passing result')
    for (const status of ['manual', 'canceled', 'skipped', 'pending']) {
      routes['merge_requests/12/pipelines'] = [{ id: 7, sha: 'abc123', status }]
      routes['pipelines/7'] = { id: 7, sha: 'abc123', status }; routes['pipelines/7/jobs'] = []
      expect((await gitlabChecks(h.commands, merge())).status).toBe(status)
    }
  })
  it('does not emit a snapshot when the source branch moves during the Pipeline read', async () => {
    const h = harness(), ticket = h.accept(); claimMerge(h.ctx, ticket.id, merge())
    let reads = 0
    route(h.commands, { ...pipelineRoutes(), 'merge_requests/12': () => merge({ sha: ++reads === 1 ? 'abc123' : 'newhead' }) })
    await pollGitlab(h.ctx)
    expect(h.received.filter(item => item.meta.ci)).toHaveLength(0)
    expect(h.store.get(KV.gitlab.ci(101, 12))).toBeUndefined()
  })
  it('accepts a merged-result Pipeline only when its synthetic commit includes the current source commit', async () => {
    const h = harness()
    const sha = 'a'.repeat(40)
    const routes: Record<string, unknown> = { 'merge_requests/12/pipelines': [{ id: 7, sha, status: 'success' }],
      [`repository/commits/${sha}`]: { parent_ids: ['abc123', 'targetsha'] },
      'pipelines/7': { id: 7, sha, status: 'success' }, 'pipelines/7/jobs': [] }
    route(h.commands, routes)
    const mr = merge({ head_pipeline: { id: 7, sha } })
    expect(await gitlabChecks(h.commands, mr)).toMatchObject({ head: 'abc123', status: 'success', pipeline: { sha } })
    routes[`repository/commits/${sha}`] = { parent_ids: ['oldsha', 'targetsha'] }
    expect(await gitlabChecks(h.commands, mr)).toMatchObject({ status: 'outdated' })
  })
  it('does not emit CI updates merely because Pipeline durations change', async () => {
    const h = harness(); h.accept()
    let duration = 10
    route(h.commands, { ...pipelineRoutes(), 'pipelines/7': () => ({ id: 7, sha: 'abc123', status: 'failed', duration: duration++ }) })
    await pollGitlab(h.ctx); await pollGitlab(h.ctx)
    expect(h.received.filter(item => item.meta.ci)).toHaveLength(1)
  })
  it('continues following a bound MR when the recovery list temporarily fails', async () => {
    const h = harness(), ticket = h.accept(); claimMerge(h.ctx, ticket.id, merge())
    route(h.commands, { ...pipelineRoutes(), 'merge_requests': new CliError('HTTP 502', 502) })
    await expect(pollGitlab(h.ctx)).rejects.toThrow('MR recovery')
    expect(h.received.find(item => item.meta.ci)).toBeDefined()
    expect(h.store.threads.get('gitlab:101:mr:12')?.meta.pollError).toBeUndefined()
  })
  it('retains binding, read cursor and CI fingerprint when SQLite is reopened', async () => {
    const h = harness(), ticket = h.accept(); route(h.commands, pipelineRoutes()); await pollGitlab(h.ctx)
    const before = h.store.get(KV.gitlab.ci(101, 12))
    const filename = h.store.db.location()!
    h.store.close(); stores.splice(stores.indexOf(h.store), 1)
    const reopened = new Store(filename); stores.push(reopened)
    expect(reopened.tickets.get(ticket.id)?.follows?.[0]?.thread).toBe('gitlab:101:mr:12')
    expect(reopened.get(KV.gitlab.ci(101, 12))).toEqual(before)
    expect(reopened.get(KV.gitlab.cursor(101, 12))).toBeDefined()
  })
  it('ends a ready task after merge, emits only a Feishu notice, and never resumes a human-stopped task', () => {
    const h = harness(), ticket = h.accept(); claimMerge(h.ctx, ticket.id, merge())
    h.engine.report(ticket.id, { state: 'ready', summary: 'Ready' })
    observeMerge(h.ctx, merge({ state: 'merged', merged_at: NOW }))
    const ended = h.store.tickets.get(ticket.id)!
    expect(ended.ended?.outcome).toBe('merged')
    expect(mergeEndNotices(ended, '修一下', account)).toEqual([expect.objectContaining({ channel: expect.objectContaining({ source: 'feishu' }), text: expect.stringContaining('已合并') })])
    const other = h.accept('Another change'); claimMerge(h.ctx, other.id, merge({ iid: 13 }))
    h.engine.stopTicket(other.id)
    h.engine.receive(gitlabNoteTrigger(account, merge({ iid: 13 }), discussion(), note()))
    expect(h.store.tickets.get(other.id)?.ended?.by).toBe('human')
  })
})

it('runs the full Runtime in GitLab mode from Feishu intake through MR reporting, review feedback and closure', async () => {
  const h = await startRuntime(undefined, 'gitlab')
  try {
    expect(h.runtime.configured()).toBe(true)
    expect(h.runtime.deployment.github).toBeUndefined()
    expect(h.runtime.deployment.gitlab?.projectId).toBe(101)
    const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '修复导出问题'))
    const mr = merge({ author: { id: 7, username: 'agent-bot' }, source_branch: `agent/${ticket.execution!.name}` })
    route(h.runtime.commands, { 'merge_requests': [mr], 'merge_requests/12': mr, 'merge_requests/12/discussions': [discussion()],
      'merge_requests/12/pipelines': [] })
    await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: mr.web_url, mr_number: 12 })
    const context = h.runtime.context(gitlabKind)
    await pollGitlab(context); await h.runtime.idle()
    const feedback = h.runtime.store.read.threadTriggers('gitlab:101:mr:12', 20).find(item => item.meta.noteId === 42)!
    expect(feedback).toBeDefined()
    expect(h.runtime.store.tickets.get(ticket.id)?.inputs.some(input => 'triggerId' in input && input.triggerId === feedback.id)).toBe(true)
    await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Need clarification', human_action: '请选择导出格式', question_for_trigger_id: feedback.id })
    expect(h.runtime.store.tickets.get(ticket.id)?.attention).toMatchObject({ triggerId: ticket.origin.triggerId })
    h.step(sessionId)
    await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Fix ready', human_action: null, mr_number: 12 })
    observeMerge(context, { ...mr, state: 'closed', closed_at: new Date().toISOString() })
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('closed')
    expect(h.runtime.store.read.droppedReplies(20)).toEqual([])
    const api = await h.api('GET', 'state')
    expect(api.body.setup).toMatchObject({ accounts: { platform: 'gitlab' }, problem: null })
    expect(h.runtime.sources.find('!12').threads).toContain('gitlab:101:mr:12')
  } finally { await h.stop() }
})

it('registers GitLab skills and produces GitLab instructions without inherited GitHub merge commands', () => {
  const h = harness()
  const variables = () => environmentOf({ deployment: h.deployment, sources: h.sources, settings: h.store.settings() })
  const prompts = new Prompts(h.store, () => 100000, variables, () => true)
  expect(prompts.skills(defaultPrompts()).map(([name]) => name)).toEqual(['feishu', 'gitlab'])
  const worker = prompts.compose(defaultPrompts(), 'worker')
  expect(worker).toContain('mr_number')
  expect(worker).toContain('Humans review and merge every MR')
  expect(worker).not.toContain('gh pr merge')
  expect(worker).not.toContain('GITHUB_ACCOUNT')
  expect(worker).toContain('DSH_SUPERAGENT_GITLAB_ACCOUNT')
})

it('keeps GitHub instructions when the installed GitLab plugin has no configured account', () => {
  const h = harness()
  delete h.deployment.gitlab
  h.deployment.github = { cli: '/bin/false', login: 'agent', noreply: 'agent@example.test' }
  h.sources.register(githubKind)
  const variables = () => environmentOf({ deployment: h.deployment, sources: h.sources, settings: h.store.settings() })
  const prompts = new Prompts(h.store, () => 100000, variables, () => true)
  expect(prompts.skills(defaultPrompts()).map(([name]) => name)).toEqual(['feishu', 'github'])
  const worker = prompts.compose(defaultPrompts(), 'worker')
  expect(worker).toContain('Use gh for ALL GitHub operations')
  expect(worker).not.toContain('## GitLab delivery')
})
