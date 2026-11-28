/** Regression coverage for receive-all policy and project selection at acceptance. No remote services are used. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Engine, threadKey, type GitlabRepository, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { deferGitlabAcceptance, routeGitlab } from '../src/app/gitlab-routing.ts'
import { SettingsSchema, assessmentOutcome, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { gitlabKind } from '../src/sources/gitlab.ts'
import { testMachine } from './fixtures/deployment.ts'
import { feishu, startRuntime } from './fixtures/host.ts'
import type { Deployment } from '../src/deployment.ts'

const cleanup: (() => void)[] = []
afterEach(() => { vi.restoreAllMocks(); cleanup.splice(0).reverse().forEach(run => run()) })
const outcome = { kind: 'accept' as const, title: 'Upload asset archive', scope: 'requested', reason: 'requested',
  name: 'upload-archive', acknowledgement: '合并资产上传入口。' }

function harness(listen: 'all' | 'mentions' = 'all', mode: 'off' | 'observe' | 'auto' = 'observe', multiple = false) {
  const directory = mkdtempSync(join(tmpdir(), 'gitlab-intake-'))
  let store = new Store(join(directory, 'state.sqlite'))
  cleanup.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const repositories: GitlabRepository[] = ['ui', 'api', ...multiple ? ['other'] : []].map((alias, i) => ({
    host: 'https://git.example.test', projectId: i + 1, workspace: alias === 'other' ? 'other' : 'demo', alias,
    path: `group/${alias}`, webUrl: `https://git.example.test/group/${alias}`, cloneUrl: `https://git.example.test/group/${alias}.git`,
    defaultBranch: 'master', access: 'write' }))
  const deployment: Deployment = { ...testMachine({ stateDir: directory }), repository: 'group/ui', gitlabRepositories: repositories,
    gitlab: { ...repositories[0]!, cli: 'glab-agent', login: 'agent', userId: 1, noreply: 'agent@example.test' },
    feishu: { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Bot' } }
  store.saveSettings(SettingsSchema.parse({ eval: { mode }, sources: {
    feishu: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen }] } },
    gitlab: { enabled: true, config: { host: 'https://git.example.test', repositories: repositories.map(repo => ({
      workspace: repo.workspace, alias: repo.alias, path: repo.path, enabled: 'yes', access: repo.access })) } },
  }, policy: { rules: [{ id: 'uploads', name: 'Uploads', enabled: true, instruction: 'Requested asset upload improvements.' }],
    sources: { feishu: { allowed: [{ id: 'ou_alice' }] } } } }))
  const sources = new SourceRegistry(() => store.settings(), new HealthBoard())
  sources.register(feishuKind); sources.register(gitlabKind)
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const assessor = { request: vi.fn() }
  const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const createEngine = () => new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), outbox, assessor, executor,
    deferAcceptance: trigger => deferGitlabAcceptance({ store, deployment, outbox }, trigger),
    prepareTicket: ticket => ({ ...ticket, gitlab: store.triggers.get(ticket.origin.triggerId)!.meta.gitlabWork as typeof ticket.gitlab }) })
  let engine = createEngine()
  const receive = (trigger: Trigger) => !sources.scope(trigger).listened ? engine.receive(trigger)
    : routeGitlab({ store, deployment, outbox, receive: item => engine.receive(item), reevaluate: id => engine.reevaluate(id) }, trigger)
  return { get store() { return store }, get engine() { return engine }, deployment, outbox, assessor, executor, receive,
    reopen: () => { store.close(); store = new Store(join(directory, 'state.sqlite')); engine = createEngine() } }
}

for (const listen of ['all', 'mentions'] as const) for (const mode of ['off', 'observe', 'auto'] as const) {
  it.each([true, false])(`records unmentioned messages under ${listen}/${mode} and respects admission (listed=%s)`, listed => {
    const h = harness(listen, mode)
    const message = feishu('10', '希望合并 SOUL 和 skills 上传，改为上传整个资产压缩包。', {
      mentions: [], sender_id: listed ? 'ou_alice' : 'ou_guest' })
    expect(h.receive(message)).toBe('stored')
    expect(h.store.triggers.get(message.id)?.text).toBe(message.text)
    expect(h.receive(message)).toBe('duplicate')
    h.engine.evaluateDue()
    const admitted = listed && listen === 'all' && mode !== 'off'
    expect(h.engine.candidate(message.id)?.strength).toBe(admitted ? 'inferred' : undefined)
    if (!admitted) {
      const disposition = h.store.triggers.disposition(message.id)!
      expect(h.store.decisions.get(disposition.decisionId!)?.kind).toBe('ignore')
    }
    expect(h.outbox.send).not.toHaveBeenCalled()
    expect(h.executor.start).not.toHaveBeenCalled()
  })
}

it('does not ask for a project for discussion, even with a mention and several configured projects', () => {
  const h = harness('all', 'observe', true), message = feishu('10', '你可以访问哪些仓库？')
  h.receive(message); h.engine.evaluateDue()
  expect(h.engine.candidate(message.id)?.strength).toBe('explicit')
  h.engine.decide(message.id, { kind: 'ignore', reason: 'Answer without creating a ticket' })
  expect(h.outbox.send).not.toHaveBeenCalled()
  expect(h.store.triggers.get(message.id)).toEqual(message)
})

it('preserves unmentioned thread replies after a direct answer without inventing a ticket', () => {
  const h = harness(), original = feishu('10', '理解这个需求吗？')
  h.receive(original); h.engine.evaluateDue()
  h.engine.decide(original.id, { kind: 'ignore', reason: 'Direct answer' })
  h.engine.reply({ purpose: 'answer', triggerId: original.id, text: '已理解。' })
  const followup = feishu('11', '我新提的需求你理解了没有？', { root_id: 'om_10', mentions: [] })
  h.receive(followup); h.engine.evaluateDue()
  expect(h.store.triggers.get(followup.id)).toEqual(followup)
  expect(h.engine.candidate(followup.id)?.strength).toBe('inferred')
  expect(h.store.tickets.list()).toHaveLength(0)
})

it.each([true, false])('defers project selection until acceptance and preserves the original through restart (mention=%s)', mentioned => {
  const h = harness('all', 'auto', true), original = feishu('10', '请合并整个资产上传入口')
  h.receive(original); h.engine.evaluateDue()
  expect(h.engine.decide(original.id, outcome).kind).toBe('ignore')
  expect(h.store.tickets.list()).toHaveLength(0)
  expect(h.outbox.send).toHaveBeenCalledTimes(1)
  h.reopen()
  const confirmation = feishu('11', '项目：demo，仓库：ui', { root_id: 'om_10', mentions: mentioned ? [{ id: 'ou_bot' }] : [] })
  expect(h.receive(confirmation)).toBe('stored')
  expect(h.receive(confirmation)).toBe('duplicate')
  h.engine.evaluateDue()
  expect(h.engine.candidate(original.id)?.triggers.map(trigger => trigger.id)).toEqual([original.id])
  const decision = h.engine.decide(original.id, outcome), ticket = h.store.tickets.get(decision.ticketId!)!
  expect(ticket.origin.triggerId).toBe(original.id)
  expect(ticket.gitlab?.repositories.map(repo => [repo.alias, repo.access])).toEqual([['ui', 'write'], ['api', 'read']])
  expect(h.store.triggers.get(original.id)?.text).toBe(original.text)
  expect(h.store.triggers.get(confirmation.id)?.meta.gitlabSelectionFor).toBe(original.id)
})

it('does not let another sender or thread confirm a pending project', () => {
  const h = harness('all', 'auto', true), original = feishu('10', '修改上传')
  h.receive(original); h.engine.evaluateDue(); h.engine.decide(original.id, outcome)
  h.receive(feishu('11', '项目：demo', { root_id: 'om_10', sender_id: 'ou_guest', mentions: [] }))
  h.receive(feishu('12', '项目：demo', { mentions: [] }))
  expect(h.store.triggers.get(original.id)?.meta.gitlabWork).toBeUndefined()
  expect(h.outbox.send).toHaveBeenCalledTimes(1)
  expect(h.store.tickets.list()).toHaveLength(0)
})

it('keeps confirmation from promoting an inferred request or bypassing a policy change', () => {
  const h = harness('all', 'auto', true), original = feishu('10', '修改上传', { mentions: [] })
  h.receive(original); h.engine.evaluateDue()
  expect(h.engine.decide(original.id, { ...outcome, rules: ['uploads'] }).kind).toBe('ignore')
  const settings = h.store.settings()
  settings.eval.mode = 'off'; h.store.saveSettings(settings)
  h.receive(feishu('11', '项目：demo', { root_id: 'om_10' }))
  h.engine.evaluateDue()
  expect(h.engine.candidate(original.id)).toBeUndefined()
  expect(h.store.tickets.list()).toHaveLength(0)
  expect(h.executor.start).not.toHaveBeenCalled()
})

it('accepts an inferred request only in auto mode with a matching rule', () => {
  const h = harness('all', 'auto'), message = feishu('10', '修改资产上传', { mentions: [] })
  h.receive(message); h.engine.evaluateDue()
  expect(() => h.engine.decide(message.id, outcome)).toThrow('explicit')
  expect(h.outbox.send).not.toHaveBeenCalled()
  const decision = h.engine.decide(message.id, { ...outcome, rules: ['uploads'] })
  expect(h.store.tickets.get(decision.ticketId!)?.mandate.strength).toBe('inferred')
})

it('honors explicit admission for unlisted people when binding a project', () => {
  const h = harness(), settings = h.store.settings()
  settings.policy.sources.feishu!.admission = { oc_team: { unlistedAddressed: 'explicit' } }
  h.store.saveSettings(settings)
  const message = feishu('10', '项目：demo，修改资产上传', { sender_id: 'ou_guest' })
  h.receive(message); h.engine.evaluateDue()
  const decision = h.engine.decide(message.id, outcome)
  expect(h.store.tickets.get(decision.ticketId!)?.gitlab?.workspace).toBe('demo')
})

it('does not ask for a project when observe mode records a positive proactive assessment', () => {
  const h = harness('all', 'observe', true), message = feishu('10', '修改资产上传', { mentions: [] })
  h.receive(message); h.engine.evaluateDue()
  const assessed = assessmentOutcome({ decision: 'accept', title: outcome.title, scope: outcome.scope, reason: 'requested',
    intent_evidence: message.text, rule_assessments: [{ rule_id: 'uploads', matched: true, reason: 'requested' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: message.text } },
  h.store.settings(), 'inferred')
  expect(h.engine.decide(message.id, assessed)).toMatchObject({ kind: 'ignore', audit: { would_accept: true } })
  expect(h.outbox.send).not.toHaveBeenCalled()
  expect(h.store.tickets.list()).toHaveLength(0)
})

it('records invalid confirmations and lets the author correct the project and repository', () => {
  const h = harness('all', 'auto', true), original = feishu('10', '项目：typo，仓库：wrong，修改上传')
  h.receive(original); h.engine.evaluateDue(); h.engine.decide(original.id, outcome)
  const invalid = feishu('11', '项目：missing', { root_id: 'om_10' })
  expect(h.receive(invalid)).toBe('filtered')
  expect(h.store.triggers.disposition(invalid.id)?.filtered?.code).toBe('gitlab_selection_invalid')
  h.receive(feishu('12', '项目：demo，仓库：api', { root_id: 'om_10' }))
  h.engine.evaluateDue()
  const decision = h.engine.decide(original.id, outcome)
  const ticket = h.store.tickets.get(decision.ticketId!)!
  expect(ticket.origin.triggerId).toBe(original.id)
  expect(ticket.gitlab?.repositories.map(repo => [repo.alias, repo.access])).toEqual([['ui', 'read'], ['api', 'write']])
})

it('records messages outside the configured source scope without project prompts', () => {
  const h = harness('all', 'auto', true), message = feishu('10', '修改上传', { chat_id: 'oc_unknown' })
  expect(h.receive(message)).toBe('filtered')
  expect(h.store.triggers.get(message.id)?.text).toBe(message.text)
  expect(h.store.triggers.disposition(message.id)?.filtered?.code).toBe('chat_not_allowed')
  expect(h.outbox.send).not.toHaveBeenCalled()
})

it('recovers a pending selection saved by the earlier intake implementation', () => {
  const h = harness('all', 'auto', true), original = feishu('10', '修改上传')
  h.store.set(`gitlab-selection:${threadKey(original.threads[0]!)}:${original.actor.id}`, { trigger: original, prompt: 'Select project' })
  h.receive(feishu('11', '项目：demo', { root_id: 'om_10', mentions: [] }))
  h.engine.evaluateDue()
  expect(h.engine.candidate(original.id)?.strength).toBe('explicit')
  expect(h.store.triggers.get(original.id)?.meta.gitlabWork).toMatchObject({ workspace: 'demo' })
})

it('uses the runtime intake and main tool paths for receive-all and deferred project selection', async () => {
  const h = await startRuntime(undefined, 'gitlab')
  try {
    const account = h.runtime.deployment.gitlab!
    const repository: GitlabRepository = { ...account, path: 'acme/widgets', workspace: 'demo', alias: 'ui', access: 'write' }
    h.runtime.deployment.gitlabRepositories = [repository, { ...repository, workspace: 'other', alias: 'other' }]
    const settings = h.runtime.store.settings()
    settings.sources.gitlab!.config.repositories = h.runtime.deployment.gitlabRepositories.map(repo => ({
      workspace: repo.workspace, alias: repo.alias, path: repo.path, access: repo.access, enabled: 'yes' }))
    h.runtime.store.saveSettings(settings)
    const unmentioned = feishu('10', '请合并上传入口', { mentions: [] })
    h.runtime.receive(unmentioned); await h.runtime.idle()
    expect(h.runtime.store.triggers.get(unmentioned.id)?.text).toBe(unmentioned.text)
    expect(h.candidates()).toContain(unmentioned.id)
    const explicit = feishu('20', '请合并上传入口')
    h.runtime.receive(explicit); await h.runtime.idle()
    const result = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: explicit.id,
      title: outcome.title, worktree_name: outcome.name, acknowledgement: outcome.acknowledgement }] })
    expect(result).toMatchObject({ results: [{ refused: expect.stringContaining('请明确业务项目') }] })
    expect(h.runtime.store.tickets.list()).toHaveLength(0)
    const disposition = h.runtime.store.triggers.disposition(explicit.id)!
    expect(h.runtime.store.decisions.get(disposition.decisionId!)?.kind).toBe('ignore')
  } finally { await h.stop() }
})

it('continues own-thread followups in mentions-only/off mode and records conflicting ones', () => {
  const h = harness('mentions', 'off'), original = feishu('10', '修改资产上传')
  h.receive(original); h.engine.evaluateDue()
  const decision = h.engine.decide(original.id, outcome), ticketId = decision.ticketId!
  const followup = feishu('11', '继续原需求', { root_id: 'om_10', mentions: [] })
  h.receive(followup)
  expect(h.store.tickets.get(ticketId)?.inputs.some(input => input.kind === 'trigger' && input.triggerId === followup.id)).toBe(true)
  const conflict = feishu('12', '项目：other，修改另一项目', { root_id: 'om_10', mentions: [] })
  expect(h.receive(conflict)).toBe('filtered')
  expect(h.store.triggers.get(conflict.id)?.text).toBe(conflict.text)
  expect(h.store.triggers.disposition(conflict.id)).toMatchObject({ filtered: { code: 'gitlab_scope_conflict' }, fanout: [] })
  expect(h.store.tickets.get(ticketId)?.inputs.some(input => input.kind === 'trigger' && input.triggerId === conflict.id)).toBe(false)
  expect(h.store.threads.get(threadKey(original.threads[0]!))?.subscriptions).toEqual([ticketId])
})
