/** GitLab repository identity and explicit project contexts shared by tools and polling. */
import type { GitlabRepository, Ticket } from '../core/model.ts'
import type { Deployment } from '../deployment.ts'
import type { SourceContext } from './host.ts'

export function gitlabRepositories(deployment: Deployment): GitlabRepository[] {
  if (deployment.gitlabRepositories) return deployment.gitlabRepositories
  const account = deployment.gitlab
  return account ? [{ host: account.host, projectId: account.projectId, path: deployment.repository,
    alias: 'repository', workspace: 'default', access: 'write', webUrl: account.webUrl,
    cloneUrl: account.cloneUrl, defaultBranch: account.defaultBranch }] : []
}

export function gitlabRepository(deployment: Deployment, projectId?: number, ticket?: Ticket): GitlabRepository {
  const repositories = ticket?.gitlab?.repositories ?? gitlabRepositories(deployment)
  const matches = repositories.filter(repository => projectId === undefined || repository.projectId === projectId)
  const unique = [...new Map(matches.map(repository => [repository.projectId, repository])).values()]
  if (unique.length !== 1) throw new Error('Name one authorized GitLab project ID; this request is ambiguous or outside the ticket scope')
  const repository = unique[0]!
  if (repository.host !== deployment.gitlab?.host) throw new Error('GitLab instance differs from the ticket binding')
  return repository
}

export function gitlabProjectContext(ctx: SourceContext, repository: GitlabRepository): SourceContext {
  const commands = ctx.commands.forGitlabProject(repository)
  return { ...ctx, commands, deployment: commands.deployment }
}

export function gitlabMergeLinks(text: string, repositories: readonly GitlabRepository[]): { repository: GitlabRepository; iid: number }[] {
  const links: { repository: GitlabRepository; iid: number }[] = []
  for (const raw of text.match(/https?:\/\/[^\s<>"\])，。]+/g) ?? []) {
    let url: URL
    try { url = new URL(raw.replace(/[.,;]+$/, '')) } catch { continue }
    for (const repository of repositories) {
      const base = new URL(repository.webUrl)
      if (url.origin !== base.origin || url.username || url.password) continue
      const prefix = `${base.pathname.replace(/\/$/, '')}/-/merge_requests/`
      if (!url.pathname.startsWith(prefix)) continue
      const match = /^([1-9]\d*)\/?$/.exec(url.pathname.slice(prefix.length))
      if (match) links.push({ repository, iid: Number(match[1]) })
    }
  }
  return links
}
