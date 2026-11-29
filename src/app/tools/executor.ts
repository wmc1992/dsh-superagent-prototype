/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import { gitlabChecks } from '../../sources/gitlab-read.ts'
import { gitlabTools } from './gitlab.ts'
import { gitlabDeliverySummary, verifyGitlabDelivery } from '../gitlab-workspace.ts'
import { gitlabMergeLinks, gitlabProjectContext, gitlabRepository } from '../../sources/gitlab-projects.ts'
import { claimMerge, readMerge } from '../../sources/gitlab-merge.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  readonly gitlab?: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    ...gitlabTools(host, ticket),
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`GitHub only: the ticket's source PR, or one by ${host.github.deployment.github?.login ?? 'the agent'} from this ticket's branch (DSH_SUPERAGENT_NAME).`),
        ...ticket.gitlab && !ticket.gitlab.legacy ? { mr_project_id: z.number().int().positive().optional().describe('GitLab project ID for the reported MR.') } : {},
        mr_number: z.number().int().positive().nullish().describe('GitLab only: this task branch\'s MR, or an existing MR explicitly named in this ticket\'s Feishu request. Include its actual URL in summary.'),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        if (args.pr_number != null && args.mr_number != null) throw new Error('Report one delivery platform at a time')
        if (args.pr_number != null && !host.github.deployment.github) throw new Error('Use mr_number in GitLab mode')
        if (args.mr_number != null && !host.gitlab?.deployment.gitlab) throw new Error('GitLab is not configured')
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        let gitlab = current.gitlab?.legacy
          ? gitlabProjectContext(host.gitlab!, gitlabRepository(host.gitlab!.deployment, undefined, current)) : host.gitlab
        if (current.gitlab && !current.gitlab.legacy && args.mr_number != null) {
          const links = gitlabMergeLinks(args.summary, current.gitlab.repositories)
          const ids = [...new Set(links.filter(link => link.iid === args.mr_number).map(link => link.repository.projectId))]
          const requested = 'mr_project_id' in args ? args.mr_project_id as number | undefined : undefined
          if (ids.length > 1 || (requested && ids.some(id => id !== requested))) throw new Error('MR project parameter conflicts with its URL')
          const repository = gitlabRepository(host.gitlab!.deployment, requested ?? ids[0], current)
          if (links.some(link => link.iid !== args.mr_number)) throw new Error('Report one MR per progress call; use a separate aggregate summary')
          gitlab = gitlabProjectContext(host.gitlab!, repository)
        }
        const merge = args.mr_number != null ? await readMerge(gitlab!, args.mr_number, signal) : undefined
        if (current.gitlab && !current.gitlab.legacy && merge) {
          const expected = new URL(merge.web_url)
          const urls = (args.summary.match(/https?:\/\/[^\s<>"\])，。]+/g) ?? []).filter(url => url.includes('/-/merge_requests/'))
          if (!urls.length || urls.some(raw => {
            try { const url = new URL(raw.replace(/[.,;]+$/, '')); return url.origin !== expected.origin || url.pathname !== expected.pathname }
            catch { return true }
          })) throw new Error('Include exactly this MR actual URL in its progress report')
          const refused = claimMerge(gitlab!, ticketId, merge)
          if (refused) throw new Error(refused)
          if (merge.draft && args.state === 'ready') throw new Error('Draft MR is not review-ready')
        }
        const beforeVerification = host.store.tickets.get(ticketId)!
        const readyHeads = current.gitlab && !current.gitlab.legacy && args.state === 'ready'
          ? await verifyGitlabDelivery({ context: host.resources.context, store: host.store, lifetime: signal }, beforeVerification) : undefined
        const pipelineStates: string[] = []
        if (readyHeads) {
          for (const [project, delivery] of Object.entries(beforeVerification.gitlab!.delivery ?? {})) {
            const repository = gitlabRepository(host.gitlab!.deployment, Number(project), beforeVerification)
            const live = await readMerge(gitlabProjectContext(host.gitlab!, repository), delivery.iid, signal)
            if (live.draft || live.state === 'closed' || live.sha !== readyHeads[project]) throw new Error(`MR ${repository.alias} is not ready for this commit`)
            const checks = await gitlabChecks(host.gitlab!.commands.withSignal(signal).forGitlabProject(repository), live)
            if (['failed', 'running', 'pending', 'preparing', 'created', 'outdated'].includes(checks.status)) throw new Error(`Current Pipeline in ${repository.alias}: ${checks.status}`)
            pipelineStates.push(`${repository.alias} Pipeline ${checks.status}`)
          }
        }
        const questionTrigger = args.question_for_trigger_id && host.gitlab?.deployment.gitlab
          ? host.gitlab.triggers.get(args.question_for_trigger_id) : undefined
        const askedBy = questionTrigger?.source === 'gitlab' ? current.origin.triggerId : args.question_for_trigger_id
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const mergeRefused = merge && claimMerge(gitlab!, ticketId, merge)
          if (mergeRefused) throw new Error(mergeRefused)
          if (readyHeads) {
            const latest = host.store.tickets.get(ticketId)!
            if (JSON.stringify(latest.gitlab) !== JSON.stringify(beforeVerification.gitlab)) throw new Error('Ticket scope changed during verification; retry report')
            latest.gitlab!.readyHeads = readyHeads
            host.store.tickets.save(latest)
          }
          const report = { state: args.state, summary: readyHeads ? gitlabDeliverySummary(host.store.tickets.get(ticketId)!, [args.summary, ...pipelineStates].join('\n')) : args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(askedBy ? { askedBy } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
