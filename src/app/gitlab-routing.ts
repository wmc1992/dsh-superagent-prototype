/** Preserve ordinary intake; bind GitLab projects only when policy permits creating a ticket. */
import { key, threadKey, type GitlabWork, type ReceiveResult, type Trigger } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { record } from '../kv.ts'
import { gitlabMergeLinks, gitlabRepositories } from '../sources/gitlab-projects.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

interface Pending { trigger: Trigger; resolved?: string; prompt?: string }
interface RoutingHost {
  store: Store
  deployment: Deployment
  outbox: Pick<Outbox, 'send'>
  receive(trigger: Trigger): ReceiveResult
  reevaluate(triggerId: string): boolean
}
const selection = (text: string, name: string) => new RegExp(`${name}\\s*[:：]\\s*([a-zA-Z0-9_./-]+)`).exec(text)?.[1]

type SelectionHost = Pick<RoutingHost, 'store' | 'deployment' | 'outbox'>
const pendingKey = (trigger: Trigger) => record<Pending>(`gitlab-selection:${threadKey(trigger.threads[0]!)}:${trigger.actor.id}`)

function selectWork({ store, deployment }: SelectionHost, trigger: Trigger, confirmation = ''): { work?: GitlabWork; problem?: string } {
  const bound = trigger.meta.gitlabWork as GitlabWork | undefined
  const project = selection(confirmation, '项目') ?? bound?.workspace ?? selection(trigger.text, '项目')
  const repositoryName = selection(confirmation, '仓库') ?? (bound ? undefined : selection(trigger.text, '仓库'))
  const rows = (store.settings().sources.gitlab?.config.repositories ?? []) as { workspace: string; alias: string; path: string; enabled: string }[]
  const enabled = gitlabRepositories(deployment).filter(repository => rows.some(row => row.workspace === repository.workspace
    && row.alias === repository.alias && row.enabled !== 'no'))
  const links = gitlabMergeLinks(confirmation || trigger.text, enabled)
  const candidates = [...new Set(enabled.filter(repository => (!project || repository.workspace === project)
    && (!repositoryName || repository.alias === repositoryName || repository.path === repositoryName)
    && (!links.length || links.every(link => link.repository.workspace === repository.workspace))).map(repository => repository.workspace))]
  const chosen = candidates.length === 1 ? candidates[0] : undefined
  const foreignLink = ((confirmation || trigger.text).match(/https?:\/\/[^\s<>\]]+/g) ?? [])
    .some(url => url.includes('/-/merge_requests/') && !gitlabMergeLinks(url, enabled).length)
  const problem = foreignLink ? '这条消息指定了未配置的项目或仓库，请核对后重新发送需求。'
    : !chosen ? `请明确业务项目。可选项目 ${[...new Set(enabled.map(repo => repo.workspace))].join('、')}。回复“项目：别名”，可附“仓库：别名”限定写入范围。`
    : deployment.gitlabErrors?.some(error => error.workspace === chosen) ? `项目 ${chosen} 有仓库连接失败，请在来源设置检查后重新发送需求。` : undefined
  if (problem) return { problem }
  // A previously confirmed scope may shrink with configuration changes, but must not silently gain write access.
  const snapshot = bound && bound.workspace === chosen && !confirmation ? bound.repositories : undefined
  const repositories = enabled.filter(repository => repository.workspace === chosen
    && (!snapshot || snapshot.some(repo => repo.projectId === repository.projectId && repo.host === repository.host)))
    .map(repository => ({ ...repository, access: (repositoryName && repository.alias !== repositoryName && repository.path !== repositoryName)
      || snapshot?.some(repo => repo.projectId === repository.projectId && repo.access === 'read') ? 'read' as const : repository.access }))
  if (!repositories.length) return { problem: '已确认的仓库不再可用，请重新指定项目和仓库。' }
  return { work: { workspace: chosen!, repositories } }
}

function prompt(host: SelectionHost, original: Trigger, problem: string): void {
  host.store.set(pendingKey(original), { trigger: original, prompt: problem })
  if (original.channel) host.outbox.send({ id: key('gitlab-selection', original.id, problem), channel: original.channel,
    text: problem, kind: 'notice' })
}

/** Called inside the accept transaction, after authorization and proactive assessment have succeeded. */
export function deferGitlabAcceptance(host: SelectionHost, trigger: Trigger): string | undefined {
  if (!host.deployment.gitlabRepositories) return
  const { work, problem } = selectWork(host, trigger)
  if (problem) { prompt(host, trigger, problem); return problem }
  host.store.triggers.save({ ...trigger, meta: { ...trigger.meta, gitlabWork: work } })
  return undefined
}

/** Reject a conflicting follow-up without losing its text or its filtering reason. */
function reject(host: SelectionHost, trigger: Trigger, code: string, problem: string): ReceiveResult {
  return host.store.atomic(() => {
    recordFiltered(host.store, trigger, code)
    if (trigger.channel) host.outbox.send({ id: key('gitlab-selection', trigger.id, problem), channel: trigger.channel,
      text: problem, kind: 'notice' })
    return 'filtered'
  })
}

function recordFiltered(store: Store, trigger: Trigger, code: string): void {
  store.triggers.save(trigger)
  store.triggers.saveDisposition(trigger.id, { filtered: { code }, fanout: [], at: new Date().toISOString() })
}

export function routeGitlab(host: RoutingHost, trigger: Trigger): ReceiveResult {
  const { store, deployment } = host
  if (trigger.source !== 'feishu' || !deployment.gitlabRepositories) return host.receive(trigger)
  if (store.triggers.get(trigger.id)) return 'duplicate'
  if (!deployment.feishu || !trigger.human) return host.receive(trigger)
  const scope = trigger.threads.map(threadKey)
  const tickets = store.tickets.list().filter(ticket => ticket.gitlab && ticket.ended?.by !== 'human'
    && scope.some(thread => store.threads.get(thread)?.subscriptions.includes(ticket.id)))
  const owner = tickets.length === 1 ? tickets[0] : undefined
  if (owner) {
    const available = owner.gitlab!.repositories
    const project = selection(trigger.text, '项目'), repositoryName = selection(trigger.text, '仓库')
    const foreignLink = (trigger.text.match(/https?:\/\/[^\s<>\]]+/g) ?? [])
      .some(url => url.includes('/-/merge_requests/') && !gitlabMergeLinks(url, available).length)
    if (foreignLink || (project && project !== owner.gitlab!.workspace)
      || (repositoryName && !available.some(repo => repo.alias === repositoryName || repo.path === repositoryName))) {
      return reject(host, trigger, 'gitlab_scope_conflict', '这条消息指定了当前工单之外的项目或仓库，请在群里新建一条需求。')
    }
    return host.receive(trigger)
  }
  const waiting = store.get(pendingKey(trigger))
  const confirms = selection(trigger.text, '项目') || selection(trigger.text, '仓库')
  if (waiting && !waiting.resolved && confirms && trigger.at >= waiting.trigger.at && trigger.id !== waiting.trigger.id) {
    const original = store.triggers.get(waiting.trigger.id) ?? waiting.trigger
    const { work, problem } = selectWork(host, original, trigger.text)
    if (problem) {
      return store.atomic(() => {
        prompt(host, original, problem)
        recordFiltered(store, trigger, 'gitlab_selection_invalid')
        return 'filtered'
      })
    }
    return store.atomic(() => {
      const resolved = { ...original, meta: { ...original.meta, gitlabWork: work } }
      store.set(pendingKey(trigger), { ...waiting, resolved: trigger.id })
      if (store.triggers.get(original.id)) {
        store.triggers.save(resolved)
        host.reevaluate(original.id)
      } else host.receive(resolved) // Recover a pending selection saved by the earlier intake implementation.
      // A project choice supplies context, not a new mandate or a replacement for the original request.
      recordFiltered(store, { ...trigger, meta: { ...trigger.meta, gitlabSelectionFor: original.id } }, 'gitlab_selection_applied')
      return 'stored'
    })
  }
  // Every other message goes through the normal receive-all, admission, and evaluation path.
  return host.receive(trigger)
}
