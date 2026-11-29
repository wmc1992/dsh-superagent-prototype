/** Restart-safe multi-repository preparation and delivery checks. */
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { key, latestAssignment, liveTicket, type GitlabRepository, type Outbox, type Ticket } from '../core/index.ts'
import { runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Store } from './store.ts'

export interface WorkspaceHost {
  context: Context
  store: Pick<Store, 'tickets' | 'atomic'>
  lifetime: AbortSignal
}
export const repositoryDirectory = (ticket: Ticket, repository: GitlabRepository) => join(ticket.execution!.directory, repository.alias)
const branch = (ticket: Ticket) => `codex/${ticket.execution!.name}`

async function checkedDirectory(ticket: Ticket, repository: GitlabRepository): Promise<string> {
  const directory = repositoryDirectory(ticket, repository)
  const root = await realpath(ticket.execution!.directory)
  if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== join(root, repository.alias)) throw new Error('Repository directory escapes this workspace')
  return directory
}
type PreparationHost = WorkspaceHost & { store: Pick<Store, 'triggers'>; outbox: Pick<Outbox, 'send'> }

/** Queue a bounded status notice directly, since a clone failure happens before a worker Session exists. */
function notifyCloneFailure(host: PreparationHost, ticket: Ticket, repository: GitlabRepository, error: unknown, timedOut: boolean): void {
  const current = host.store.tickets.get(ticket.id)
  const assignment = latestAssignment(ticket)
  if (host.lifetime.aborted || !current || !liveTicket(current) || latestAssignment(current)?.id !== assignment?.id) return
  const channel = host.store.triggers.get(ticket.origin.triggerId)?.channel ?? ticket.channels[0]
  if (channel?.source !== 'feishu') return
  const diagnostic = error instanceof Error ? error.message : String(error)
  const reason = timedOut ? '准备仓库超过 5 分钟时限'
    : /authentication|access denied|permission denied|not found|401|403/i.test(diagnostic) ? '仓库不存在或没有访问权限'
    : /disconnect|connection|resolve host|network|timed?\s*out|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/i.test(diagnostic) ? '网络连接失败或传输中断'
    : 'Git 拉取出错，详情见工单记录'
  // A launch may retry or resume after a restart; keep one notice per repository and Assignment.
  host.outbox.send({ id: key('gitlab-clone-failed', ticket.id, assignment?.id ?? '', String(repository.projectId)),
    channel, ticketId: ticket.id, kind: 'notice',
    text: `仓库 ${repository.alias} 拉取失败：${reason}。当前任务尚未开始分析。请检查网络或仓库权限，恢复后重试。` })
}

export async function prepareGitlabWorkspace(host: PreparationHost, ticket: Ticket): Promise<void> {
  const root = ticket.execution!.directory
  await mkdir(root, { recursive: true })
  const signal = AbortSignal.any([host.lifetime, AbortSignal.timeout(300_000)])
  const run = (argv: string[], cwd = root) => runAsWorker(host.context.subprocess, argv, cwd, signal)
  for (const repository of ticket.gitlab!.repositories) {
    const directory = repositoryDirectory(ticket, repository)
    if (!await lstat(directory).catch(() => undefined)) {
      try { await run(['git', 'clone', '--no-tags', '--single-branch', '--branch', repository.defaultBranch, repository.cloneUrl, directory]) }
      catch (error) {
        notifyCloneFailure(host, ticket, repository, error, signal.aborted)
        throw error
      }
    }
    await checkedDirectory(ticket, repository)
    await verifyDirectory(directory, host.context.subprocess, signal)
    const remote = (await run(['git', 'remote', 'get-url', 'origin'], directory)).trim()
    if (remote.replace(/\.git$/, '') !== repository.cloneUrl.replace(/\.git$/, '')) throw new Error(`Wrong GitLab remote in ${repository.alias}`)
    const prepared = host.store.tickets.get(ticket.id)?.gitlab?.prepared?.[repository.projectId]
    if (!prepared) {
      const status = await run(['git', 'status', '--porcelain'], directory)
      if (status.trim()) throw new Error(`Unrecorded preparation contains changes in ${repository.alias}; inspect it before retrying`)
      const base = (await run(['git', 'rev-parse', 'HEAD'], directory)).trim()
      const name = branch(ticket)
      const currentBranch = (await run(['git', 'branch', '--show-current'], directory)).trim()
      if (currentBranch !== name) await run(['git', 'switch', '-c', name], directory)
      host.store.atomic(() => {
        const current = host.store.tickets.get(ticket.id)!
        current.gitlab!.prepared = { ...current.gitlab!.prepared, [repository.projectId]: { base, branch: name } }
        host.store.tickets.save(current)
      })
    }
  }
  const instructions = ['# GitLab workspace', 'Repository instructions below apply only inside the named directory. Read nested AGENTS.md before editing its directory.']
  for (const repository of ticket.gitlab!.repositories) {
    const content = await readFile(join(repositoryDirectory(ticket, repository), 'AGENTS.md'), 'utf8').catch(() => '')
    if (content) instructions.push(`## ${repository.alias}/AGENTS.md`, content)
  }
  await writeFile(join(root, 'AGENTS.md'), instructions.join('\n\n') + '\n', { mode: 0o600 })
}

export async function gitlabWorkspaceHeads(host: WorkspaceHost, ticket: Ticket, requireClean = true): Promise<Record<string, string>> {
  const heads: Record<string, string> = {}
  for (const repository of ticket.gitlab!.repositories) {
    const directory = await checkedDirectory(ticket, repository)
    const run = (args: string[]) => runAsWorker(host.context.subprocess, ['git', ...args], directory, host.lifetime)
    const remote = (await run(['remote', 'get-url', 'origin'])).trim()
    if (remote.replace(/\.git$/, '') !== repository.cloneUrl.replace(/\.git$/, '')) throw new Error(`Wrong remote in ${repository.alias}`)
    if (requireClean && (await run(['status', '--porcelain', '--untracked-files=normal'])).trim()) throw new Error(`Commit or remove unfinished changes in ${repository.alias} before reporting ready`)
    const name = (await run(['branch', '--show-current'])).trim()
    if (name !== ticket.gitlab!.prepared?.[repository.projectId]?.branch) throw new Error(`Unexpected branch in ${repository.alias}`)
    heads[repository.projectId] = (await run(['rev-parse', 'HEAD'])).trim()
    const prepared = ticket.gitlab!.prepared?.[repository.projectId]
    if (!prepared) throw new Error(`Repository ${repository.alias} has no completed preparation record`)
    if (repository.access === 'read' && heads[repository.projectId] !== prepared.base) throw new Error(`Reference repository ${repository.alias} was modified`)
  }
  return heads
}

export async function verifyGitlabDelivery(host: WorkspaceHost, ticket: Ticket): Promise<Record<string, string>> {
  const work = ticket.gitlab!
  const heads = await gitlabWorkspaceHeads(host, ticket)
  for (const repository of work.repositories) {
    const id = String(repository.projectId), plan = work.plan?.[id]
    if (!plan) throw new Error(`Record the repository plan for ${repository.alias} before reporting ready`)
    const changed = heads[id] !== work.prepared?.[id]?.base
    if (changed && plan.action !== 'modify') throw new Error(`Changed repository ${repository.alias} is missing from the delivery plan`)
    if (plan.action !== 'modify') continue
    if (repository.access !== 'write') throw new Error(`Reference repository ${repository.alias} cannot have a delivery MR`)
    if (work.checks?.[id]?.sha !== heads[id]) throw new Error(`Record a relevant check for the committed version of ${repository.alias}`)
    const delivery = work.delivery?.[id]
    if (!delivery || delivery.sha !== heads[id]) throw new Error(`Push and report the current MR head for ${repository.alias}`)
    if (delivery.state === 'closed') throw new Error(`Required MR in ${repository.alias} was closed without merge`)
    const remoteHead = (await runAsWorker(host.context.subprocess,
      ['git', 'ls-remote', 'origin', `refs/heads/${work.prepared![id]!.branch}`], repositoryDirectory(ticket, repository), host.lifetime)).trim().split(/\s+/)[0]
    if (remoteHead !== heads[id]) throw new Error(`Current commit in ${repository.alias} has not been pushed`)
  }
  if (work.validationCommand && JSON.stringify(work.validation?.heads) !== JSON.stringify(heads)) throw new Error('Run the configured joint validation for the current repository commits before reporting ready')
  return heads
}

export function gitlabDeliverySummary(ticket: Ticket, summary: string): string {
  const work = ticket.gitlab!
  const lines = work.repositories.map(repository => {
    const id = String(repository.projectId), delivery = work.delivery?.[id]
    return delivery ? `- ${repository.alias} [!${delivery.iid}](${delivery.url}), ${delivery.sha}, ${delivery.state}`
      : `- ${repository.alias}, ${work.plan?.[id]?.action ?? 'unclassified'}`
  })
  const order = work.mergeOrder?.map(id => work.repositories.find(repository => repository.projectId === id)?.alias).join(' → ')
  return [summary, ...lines, work.validation ? `联合验证已通过，记录于 ${work.validation.at}。`
    : '联合验证未记录，请以本次实际验证范围和限制为准。', order ? `人工合并顺序 ${order}` : ''].filter(Boolean).join('\n')
}
