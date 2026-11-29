/** GitLab-only cross-repository tools; upstream tool names and single-repository calls remain compatible. */
import { z } from 'zod'
import { liveTicket, type Ticket } from '../../core/index.ts'
import { runAsWorker } from '../../infra/environment.ts'
import { gitlabProjectContext, gitlabRepository } from '../../sources/gitlab-projects.ts'
import { claimMerge, readMerge } from '../../sources/gitlab-merge.ts'
import { MergeSchema } from '../../sources/gitlab-trigger.ts'
import { gitlabWorkspaceHeads, repositoryDirectory } from '../gitlab-workspace.ts'
import type { ExecutorToolsHost } from './executor.ts'
import { tool, type Tool } from './tool.ts'

export function gitlabTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  if (!ticket.gitlab || ticket.gitlab.legacy || !host.gitlab) return []
  const current = () => {
    const stored = host.store.tickets.get(ticket.id)
    if (!stored?.gitlab || !liveTicket(stored)) throw new Error('GitLab ticket ended')
    return stored
  }
  return [
    tool({ name: 'orchestrator_gitlab_plan', description: 'Record the affected repositories and human merge order for this GitLab ticket. Decide the implementation yourself.',
      schema: z.object({ repositories: z.array(z.object({ project_id: z.number().int().positive(),
        action: z.enum(['modify', 'reference', 'no-change']), reason: z.string().trim().min(1).max(1000) }).strict()),
        merge_order: z.array(z.number().int().positive()).default([]) }).strict(),
      execute: async args => host.store.atomic(() => {
        const stored = current(), work = stored.gitlab!
        if (new Set(args.repositories.map(item => item.project_id)).size !== work.repositories.length
          || args.repositories.length !== work.repositories.length) throw new Error('Classify every repository exactly once')
        for (const item of args.repositories) {
          const repository = gitlabRepository(host.gitlab!.deployment, item.project_id, stored)
          if (item.action === 'modify' && repository.access !== 'write') throw new Error('Reference repository cannot be modified')
          if (work.delivery?.[item.project_id] && item.action !== 'modify') throw new Error('An associated delivery MR must stay in the delivery plan')
        }
        if (new Set(args.merge_order).size !== args.merge_order.length
          || args.merge_order.some(id => !args.repositories.some(item => item.project_id === id && item.action === 'modify'))) throw new Error('Merge order must name delivery repositories without duplicates')
        work.plan = Object.fromEntries(args.repositories.map(({ project_id, ...item }) => [project_id, item]))
        work.mergeOrder = args.merge_order
        delete work.readyHeads
        host.store.tickets.save(stored)
        return { recorded: true, repositories: work.plan }
      }),
    }),
    tool({ name: 'orchestrator_gitlab_merge', description: 'Create/update this task branch MR in one authorized GitLab project, or adopt an explicitly requested existing MR. Then report progress with the project ID, IID and URL.',
      schema: z.object({ project_id: z.number().int().positive(), iid: z.number().int().positive().optional(),
        title: z.string().trim().min(1).max(255).optional(), description: z.string().max(30000).optional() }).strict(),
      execute: async (args, signal) => {
        let stored = current()
        const repository = gitlabRepository(host.gitlab!.deployment, args.project_id, stored)
        if (repository.access !== 'write') throw new Error('Repository is reference-only')
        const ctx = gitlabProjectContext(host.gitlab!, repository), commands = ctx.commands.withSignal(signal)
        const prepared = stored.gitlab!.prepared?.[args.project_id]
        if (!prepared) throw new Error('Repository preparation is incomplete')
        let mr
        if (args.iid) {
          mr = await readMerge(ctx, args.iid, signal)
          const refused = claimMerge(ctx, stored.id, mr)
          if (refused) throw new Error(refused)
          if (mr.source_branch !== prepared.branch) {
            await gitlabWorkspaceHeads({ context: host.resources.context, store: host.store, lifetime: signal }, stored)
            const directory = repositoryDirectory(stored, repository)
            await commands.run('git', ['fetch', 'origin', `refs/heads/${mr.source_branch}:refs/remotes/origin/${mr.source_branch}`], directory)
            const exists = await commands.run('git', ['show-ref', '--verify', `refs/heads/${mr.source_branch}`], directory).then(() => true, () => false)
            await commands.run('git', exists ? ['switch', '--', mr.source_branch] : ['switch', '-c', mr.source_branch, `refs/remotes/origin/${mr.source_branch}`], directory)
            host.store.atomic(() => {
              const updated = current()
              updated.gitlab!.prepared![args.project_id]!.branch = mr!.source_branch
              delete updated.gitlab!.readyHeads
              host.store.tickets.save(updated)
            })
          }
        } else {
          const matches = (await commands.gitlabPages(MergeSchema, `merge_requests?state=opened&source_branch=${encodeURIComponent(prepared.branch)}`))
            .filter(item => item.source_branch === prepared.branch && item.source_project_id === repository.projectId)
          if (matches.length > 1) throw new Error('Several open MRs match this task branch')
          mr = matches[0]
          if (!mr) {
            if (!args.title) throw new Error('A title is required when creating an MR')
            mr = await commands.gitlab(MergeSchema, 'merge_requests', '--method', 'POST', '-f', `source_branch=${prepared.branch}`,
              '-f', `target_branch=${repository.defaultBranch}`, '-f', `title=${args.title}`, '-f', `description=${args.description ?? ''}`)
          }
        }
        const existingRefusal = claimMerge(ctx, stored.id, mr)
        if (existingRefusal) throw new Error(existingRefusal)
        if (args.title !== undefined || args.description !== undefined) {
          const flags = ['--method', 'PUT']
          if (args.title !== undefined) flags.push('-f', `title=${args.title}`)
          if (args.description !== undefined) flags.push('-f', `description=${args.description}`)
          mr = await commands.gitlab(MergeSchema, `merge_requests/${mr.iid}`, ...flags)
        }
        stored = current()
        const refused = claimMerge(ctx, stored.id, mr)
        if (refused) throw new Error(refused)
        return { project_id: repository.projectId, iid: mr.iid, url: mr.web_url, source_branch: mr.source_branch,
          next: 'Report progress with mr_project_id, mr_number and this URL in summary.' }
      },
    }),
    tool({ name: 'orchestrator_gitlab_check', description: 'Run a relevant check chosen by the worker in one repository and record its successful result against the committed workspace version.',
      schema: z.object({ project_id: z.number().int().positive(), command: z.string().trim().min(1).max(10000) }).strict(),
      execute: async (args, signal) => {
        const stored = current(), repository = gitlabRepository(host.gitlab!.deployment, args.project_id, stored)
        const context = { context: host.resources.context, store: host.store, lifetime: signal }
        const before = await gitlabWorkspaceHeads(context, stored)
        const output = await runAsWorker(host.resources.context.subprocess, ['sh', '-c', args.command], repositoryDirectory(stored, repository),
          AbortSignal.any([signal, AbortSignal.timeout(300_000)]))
        const after = await gitlabWorkspaceHeads(context, current())
        if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Workspace commits changed during the check')
        host.store.atomic(() => {
          const updated = current()
          updated.gitlab!.checks = { ...updated.gitlab!.checks, [args.project_id]: {
            sha: after[args.project_id]!, command: args.command, summary: output.slice(-12000), at: new Date().toISOString() } }
          host.store.tickets.save(updated)
        })
        return { passed: true, project_id: args.project_id, sha: after[args.project_id], output: output.slice(-12000) }
      },
    }),
    tool({ name: 'orchestrator_gitlab_validate', description: 'Run the configured joint validation in this ticket workspace against clean committed repository heads. Saves successful evidence for these exact commits.',
      schema: z.object({}).strict(),
      execute: async (_args, signal) => {
        const stored = current(), command = stored.gitlab!.validationCommand
        if (!command) throw new Error('No joint validation command configured. Run available checks and report missing verification accurately.')
        const context = { context: host.resources.context, store: host.store, lifetime: signal }
        const before = await gitlabWorkspaceHeads(context, stored)
        const output = await runAsWorker(host.resources.context.subprocess, ['sh', '-c', command], stored.execution!.directory,
          AbortSignal.any([signal, AbortSignal.timeout(300_000)]))
        const heads = await gitlabWorkspaceHeads(context, current())
        if (JSON.stringify(before) !== JSON.stringify(heads)) throw new Error('Commits changed while joint validation was running')
        host.store.atomic(() => {
          const updated = current()
          updated.gitlab!.validation = { heads, summary: output.slice(-12000), at: new Date().toISOString() }
          host.store.tickets.save(updated)
        })
        return { passed: true, heads, output: output.slice(-12000) }
      },
    }),
  ]
}
