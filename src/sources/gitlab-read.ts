import { gitlabRepository } from './gitlab-projects.ts'
/** Read-only repository, MR discussion and current-commit Pipeline resources for GitLab. */
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'
import { DiscussionSchema, MergeSchema, NoteSchema, type Discussion, type GitlabNote, type Merge } from './gitlab-trigger.ts'

export const PipelineSchema = z.looseObject({ id: z.number().int().positive(), sha: z.string(), status: z.string(), web_url: z.string().optional() })
export const JobSchema = z.looseObject({ id: z.number().int().positive(), name: z.string(), status: z.string(),
  stage: z.string().optional(), allow_failure: z.boolean().optional(), web_url: z.string().optional() })
export interface GitlabChecks {
  head: string | null; status: string; pipeline?: z.infer<typeof PipelineSchema>; jobs: z.infer<typeof JobSchema>[]
}
export async function gitlabChecks(commands: Commands, mr: Merge): Promise<GitlabChecks> {
  const listed = await commands.gitlab(z.array(PipelineSchema), `merge_requests/${mr.iid}/pipelines?per_page=100`)
  let current = listed.filter(item => !!mr.sha && item.sha === mr.sha).sort((a, b) => b.id - a.id)[0]
  if (!current && mr.sha && mr.head_pipeline) {
    // Merged-result Pipelines run on a synthetic commit. Verify its actual parents instead of trusting a stale head_pipeline.
    const candidate = listed.find(item => item.id === mr.head_pipeline!.id && item.sha === mr.head_pipeline!.sha)
    if (candidate && /^[0-9a-f]{7,64}$/i.test(candidate.sha)) {
      const commit = await commands.gitlab(z.looseObject({ parent_ids: z.array(z.string()) }), `repository/commits/${candidate.sha}`)
      if (commit.parent_ids.includes(mr.sha)) current = candidate
    }
  }
  if (!current) return { head: mr.sha, status: listed.length ? 'outdated' : 'none', jobs: [] }
  const pipeline = await commands.gitlab(PipelineSchema, `pipelines/${current.id}`)
  if (pipeline.sha !== current.sha) return { head: mr.sha, status: 'outdated', jobs: [] }
  const jobs = await commands.gitlabPages(JobSchema, `pipelines/${pipeline.id}/jobs`)
  return { head: mr.sha, status: pipeline.status, pipeline, jobs: jobs.sort((a, b) => a.id - b.id) }
}
export function pipelineSummary(checks: GitlabChecks): string {
  const status = checks.status === 'none' ? 'No Pipeline for the current commit (not a passing result)'
    : checks.status === 'outdated' ? 'Only Pipelines for older or different commits are available (not a passing result)'
      : `Pipeline ${checks.pipeline?.id}: ${checks.status}`
  const failed = checks.jobs.filter(job => job.status === 'failed' && !job.allow_failure).map(job => job.name)
  return `${status}; commit ${checks.head ?? 'unknown'}${failed.length ? `; failed jobs: ${failed.join(', ')}` : ''}`
}
export async function readGitlabRepositoryPath(commands: Commands, path: string, kind: 'file' | 'directory'): Promise<string> {
  const parts = path.split('/').filter(part => part && part !== '.')
  if (parts.some(part => part === '..' || part.startsWith('.') || part === 'node_modules')) throw new Error('Only non-hidden repository source paths are available')
  const branch = commands.deployment.gitlab?.defaultBranch
  if (!branch) throw new Error('No GitLab default branch is configured')
  const ref = encodeURIComponent(branch)
  if (kind === 'file') {
    if (!parts.length) throw new Error('Name a repository file')
    return commands.gitlabRaw(`repository/files/${encodeURIComponent(parts.join('/'))}/raw?ref=${ref}`)
  }
  const entries = await commands.gitlabPages(z.looseObject({ name: z.string() }), `repository/tree?ref=${ref}&path=${encodeURIComponent(parts.join('/'))}`)
  return entries.map(item => item.name).filter(name => !name.startsWith('.') && name !== 'node_modules').sort().join('\n')
}
export function noteMessage(note: GitlabNote, mr: Merge, root?: number): ContextMessage {
  const path = note.position?.new_path ?? note.position?.old_path
  const line = note.position?.new_line ?? note.position?.old_line
  return { id: String(note.id), from: note.author.username, at: note.created_at, text: note.body,
    url: `${mr.web_url}#note_${note.id}`, ...(note.author.bot || note.system ? { bot: true } : {}),
    ...(root && root !== note.id ? { reply_to: String(root) } : {}), ...(path ? { path, ...(line != null ? { line } : {}) } : {}) }
}
export function discussionMessages(discussion: Discussion, mr: Merge): ContextMessage[] {
  return discussion.notes.map(note => noteMessage(note, mr, discussion.notes[0]?.id))
}
export async function readGitlab(commands: Commands, resource: string): Promise<unknown> {
  const file = /^gitlab\/repository\/(file|directory)\/(.+)$/.exec(resource)
  if (file) return { content: await readGitlabRepositoryPath(commands, decodeURIComponent(file[2]!), file[1] as 'file' | 'directory') }
  const job = /^gitlab\/jobs\/([1-9]\d*)\/trace$/.exec(resource)
  if (job) return { job: Number(job[1]), trace: (await commands.gitlabRaw(`jobs/${job[1]}/trace`)).slice(-60000) }
  const match = /^gitlab\/merges\/([1-9]\d*)(?:\/(notes|discussions|checks|approvals)(?:\/([a-zA-Z0-9_-]+))?)?$/.exec(resource)
  if (!match) throw new Error('Use gitlab/merges/<iid>, /notes/<page>, /discussions/<id>, /checks, /approvals, or gitlab/jobs/<id>/trace')
  const [, iid, part, tail] = match
  const mr = await commands.gitlab(MergeSchema, `merge_requests/${iid}`)
  if (part === 'checks') {
    if (tail) throw new Error('Checks do not take a page')
    return gitlabChecks(commands, mr)
  }
  if (part === 'approvals') {
    if (tail) throw new Error('Approvals do not take a page')
    return commands.gitlab(z.unknown(), `merge_requests/${iid}/approvals`)
  }
  if (part === 'discussions') {
    if (!tail) throw new Error('Name a discussion ID')
    const discussion = await commands.gitlab(DiscussionSchema, `merge_requests/${iid}/discussions/${tail}`)
    return { messages: discussionMessages(discussion, mr) }
  }
  if (part === 'notes') {
    if (tail && !/^[1-9]\d*$/.test(tail)) throw new Error('Notes require a positive page number')
    const notes = await commands.gitlab(z.array(NoteSchema), `merge_requests/${iid}/notes?sort=asc&order_by=created_at&per_page=20&page=${tail ?? '1'}`)
    return { messages: notes.map(note => noteMessage(note, mr)),
      ...(notes.length === 20 ? { next_resource: `gitlab/merges/${iid}/notes/${Number(tail ?? 1) + 1}` } : {}) }
  }
  return { iid: mr.iid, title: mr.title, text: mr.description ?? '', state: mr.state, draft: mr.draft,
    url: mr.web_url, author: mr.author.username, head: mr.sha, source_branch: mr.source_branch, target_branch: mr.target_branch }
}
export const gitlabThreadContext: ThreadContext<unknown> = {
  messageId: trigger => String(trigger.meta.noteId ?? trigger.id),
  read: async (commands, trigger, part, cursor) => {
    commands = commands.forGitlabProject(gitlabRepository(commands.deployment, Number(trigger.meta.projectId)))
    const iid = Number(trigger.meta.number)
    const mr = await commands.gitlab(MergeSchema, `merge_requests/${iid}`)
    if (trigger.meta.ci) {
      const message = { id: trigger.id, from: 'CI', at: trigger.at, text: trigger.text, bot: true as const }
      return { messages: [message], body: { messages: [message] } }
    }
    if (part === 'root') {
      const root: ContextMessage = { id: `mr:${iid}`, from: mr.author.username, at: mr.created_at, text: `${mr.title}\n\n${mr.description ?? ''}`, url: mr.web_url }
      return { messages: [root], body: { messages: [root] } }
    }
    if (typeof trigger.meta.discussionId === 'string') {
      const discussion = await commands.gitlab(DiscussionSchema, `merge_requests/${iid}/discussions/${encodeURIComponent(trigger.meta.discussionId)}`)
      const messages = discussionMessages(discussion, mr)
      const chosen = part === 'parent' ? messages.slice(0, 1) : messages
      return { messages: chosen, body: { messages: chosen } }
    }
    const page = Number(cursor ?? 1)
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('Invalid GitLab page cursor')
    const notes = await commands.gitlab(z.array(NoteSchema), `merge_requests/${iid}/notes?sort=asc&order_by=created_at&per_page=100&page=${page}`)
    const messages = notes.map(note => noteMessage(note, mr))
    return { messages, body: { messages }, ...(notes.length === 100 ? { next: String(page + 1) } : {}) }
  },
}
