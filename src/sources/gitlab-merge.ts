/** MR ownership checks, durable ticket binding, lifecycle reconciliation and Feishu terminal notices. */
import { key, liveTicket, type OutboundMessage, type Ticket } from '../core/index.ts'
import type { GitlabAccount } from '../deployment.ts'
import { ticketBranch } from './github-pull.ts'
import type { SourceContext } from './host.ts'
import { GITLAB, MergeSchema, mentionedMerge, mergeNumber, mergeThread, mergeThreadId, type Merge } from './gitlab-trigger.ts'
import { KV } from '../kv.ts'

export const readMerge = (ctx: SourceContext, iid: number, signal?: AbortSignal): Promise<Merge> =>
  ctx.commands.withSignal(signal).gitlab(MergeSchema, `merge_requests/${iid}`)

/** Validate explicit adoption or the agent's own task branch before adding any durable association. */
export function claimMerge(ctx: SourceContext, ticketId: string, mr: Merge): string | undefined {
  const account = ctx.deployment.gitlab
  const ticket = ctx.tickets.get(ticketId)
  if (!account || !ticket || !liveTicket(ticket)) return 'No active GitLab ticket'
  if (ticket.gitlab && !ticket.gitlab.repositories.some(repository => repository.projectId === account.projectId && repository.access === 'write')) return 'MR project is outside this ticket write scope'
  if (mr.target_project_id !== account.projectId || mr.source_project_id !== account.projectId) return 'MR must use the configured source and target project'
  if (mr.state !== 'opened') return 'Only an open MR can be associated with a task'
  const bound = ticket.follows?.some(item => item.thread === mergeThread(account.projectId, mr.iid))
  const own = mr.author.id === account.userId && ticketBranch(ticket, mr.source_branch)
  const triggers = new Set([...ticket.origin.triggerIds, ...ticket.inputs.flatMap(input => 'triggerId' in input && input.triggerId ? [input.triggerId] : [])])
  const adopted = [...triggers].some(id => {
    const trigger = ctx.triggers.get(id)
    return trigger?.source === 'feishu' && trigger.human && mentionedMerge(trigger.text, account, mr.iid)
  })
  if (!bound && !own && !adopted) return 'MR must belong to this task branch or be explicitly named in its Feishu request'
  if (ctx.tickets.open().some(other => other.id !== ticketId && other.follows?.some(item => item.thread === mergeThread(account.projectId, mr.iid) && !item.closed))) {
    return 'MR already belongs to another active ticket'
  }
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: GITLAB, id: mergeThreadId(account.projectId, mr.iid) }, own)
    describeMerge(ctx, mr)
    const current = ctx.tickets.get(ticketId)
    if (current?.gitlab && !current.gitlab.legacy) {
      current.gitlab.delivery = { ...current.gitlab.delivery, [account.projectId]: {
        iid: mr.iid, url: mr.web_url, sha: mr.sha ?? '', state: mr.state } }
      ctx.tickets.updateGitlab?.(ticketId, current.gitlab)
    }
    const cursor = KV.gitlab.cursor(account.projectId, mr.iid)
    if (!ctx.state.get(cursor)) ctx.state.set(cursor, new Date(Date.now() - 5000).toISOString())
  })
  return undefined
}
export function describeMerge(ctx: SourceContext, mr: Merge): void {
  const project = ctx.deployment.gitlab!.projectId
  const thread = mergeThread(project, mr.iid)
  ctx.threads.patch(thread, { projectId: project, number: mr.iid, isMr: true, url: mr.web_url, sha: mr.sha, mrAuthor: mr.author.username })
  ctx.threads.describe(thread, { label: `!${mr.iid} ${mr.title}`, url: mr.web_url, facts: {
    number: { value: `!${mr.iid}` }, state: { label: { zh: 'MR 状态', en: 'MR state' }, value: mr.state },
  } })
}
export function observeMerge(ctx: SourceContext, mr: Merge): void {
  describeMerge(ctx, mr)
  for (const ticket of ctx.tickets.open()) {
    const work = ticket.gitlab
    const delivery = work?.delivery?.[ctx.deployment.gitlab!.projectId]
    if (!work || !delivery || delivery.iid !== mr.iid) continue
    if (work.readyHeads?.[ctx.deployment.gitlab!.projectId] !== mr.sha) delete work.readyHeads
    delivery.sha = mr.sha ?? ''; delivery.state = mr.state
    ctx.tickets.updateGitlab?.(ticket.id, work)
  }
  if (mr.state === 'merged' || mr.state === 'closed') {
    ctx.tickets.threadClosed({ source: GITLAB, id: mergeThreadId(ctx.deployment.gitlab!.projectId, mr.iid) },
      mr.state === 'merged' ? 'merged' : 'closed', mr.merged_at ?? mr.closed_at ?? mr.updated_at)
  }
}
export function mergeEndNotices(ticket: Ticket, request: string, account: GitlabAccount): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  if (outcome !== 'merged' && outcome !== 'closed') return []
  if (ticket.gitlab) {
    const repositories = ticket.gitlab.repositories
    const lines = Object.entries(ticket.gitlab.delivery ?? {}).map(([project, delivery]) => {
      const alias = repositories.find(item => item.projectId === Number(project))?.alias ?? project
      return `[${alias} !${delivery.iid}](${delivery.url})`
    })
    const text = `${outcome === 'merged' ? '全部交付 MR 已合并。' : '工单已关闭。'} ${lines.join(' · ')}`
    return ticket.channels.filter(channel => channel.source === 'feishu').map(channel => ({
      id: key('gitlab-workspace-terminal', ticket.id, outcome, JSON.stringify(channel.address)),
      channel, text, kind: 'notice', ticketId: ticket.id,
    }))
  }
  const followed = (ticket.follows ?? []).filter(item => item.closed && mergeNumber(item.thread, account.projectId))
  const latest = (items: typeof followed) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(followed.filter(item => item.own)) ?? latest(followed)
  if (!follow) return []
  const iid = mergeNumber(follow.thread, account.projectId)!
  const url = `${account.webUrl}/-/merge_requests/${iid}`
  const chinese = /\p{Script=Han}/u.test(request)
  const text = chinese ? `[MR !${iid}](${url}) ${outcome === 'merged' ? '已合并。' : '已关闭，未合并。'}`
    : `[MR !${iid}](${url}) ${outcome === 'merged' ? 'has merged.' : 'was closed without merging.'}`
  return ticket.channels.filter(channel => channel.source === 'feishu').map(channel => ({
    id: key('gitlab-terminal', String(account.projectId), String(iid), JSON.stringify(channel.address), outcome),
    channel, text, kind: 'notice', ticketId: ticket.id,
  }))
}
