/** GitLab merge requests and discussions normalized into existing task threads and inputs. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import type { GitlabAccount } from '../deployment.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const GITLAB = 'gitlab'
export const GitlabUserSchema = z.looseObject({ id: z.number().int().positive(), username: z.string(), bot: z.boolean().optional() })
export const MergeSchema = z.looseObject({
  iid: z.number().int().positive(), title: z.string(), description: z.string().nullish(), state: z.string(), web_url: z.string(),
  author: GitlabUserSchema, source_branch: z.string(), target_branch: z.string(), sha: z.string().nullable(),
  source_project_id: z.number().nullable(), target_project_id: z.number(),
  created_at: z.string(), updated_at: z.string(), merged_at: z.string().nullish(), closed_at: z.string().nullish(),
  draft: z.boolean().optional(), diff_refs: z.looseObject({ head_sha: z.string(), base_sha: z.string(), start_sha: z.string() }).nullish(),
  head_pipeline: z.looseObject({ id: z.number().int().positive(), sha: z.string() }).nullish(),
})
export type Merge = z.infer<typeof MergeSchema>
export const NoteSchema = z.looseObject({ id: z.number(), body: z.string(), author: GitlabUserSchema,
  created_at: z.string(), updated_at: z.string(), system: z.boolean().default(false),
  resolvable: z.boolean().optional(), resolved: z.boolean().optional(),
  position: z.looseObject({ new_path: z.string().nullish(), old_path: z.string().nullish(), new_line: z.number().nullish(), old_line: z.number().nullish() }).nullish(),
})
export type GitlabNote = z.infer<typeof NoteSchema>
export const DiscussionSchema = z.looseObject({ id: z.string(), individual_note: z.boolean(), notes: z.array(NoteSchema) })
export type Discussion = z.infer<typeof DiscussionSchema>
export const mergeThreadId = (project: number, iid: number): string => `${project}:mr:${iid}`
export const mergeThread = (project: number, iid: number): string => `${GITLAB}:${mergeThreadId(project, iid)}`
export function mergeNumber(thread: string, project: number): number | undefined {
  const match = new RegExp(`^gitlab:${project}:mr:([1-9]\\d*)$`).exec(thread)
  return match ? Number(match[1]) : undefined
}
export const mergeChannel = (account: GitlabAccount, iid: number, discussion?: string, note?: number): ChannelRef => ({
  source: GITLAB, thread: mergeThread(account.projectId, iid), address: {
    project: String(account.projectId), number: String(iid), url: `${account.webUrl}/-/merge_requests/${iid}${note ? `#note_${note}` : ''}`,
    ...(discussion ? { discussion } : {}),
  },
})
/** Match only this instance's canonical project URL; another project's identical IID is unrelated. */
export function mentionedMerge(text: string, account: GitlabAccount, iid: number): boolean {
  const url = `${escapeRegExp(account.webUrl)}/-/merge_requests/${iid}(?![0-9])(?=$|[\\s/#?)>\\]])`
  return new RegExp(url).test(text) || new RegExp(`(?:^|[\\s(])!${iid}(?![0-9])(?=$|[\\s,.)])`).test(text)
}
export function gitlabNoteTrigger(account: GitlabAccount, mr: Merge, discussion: Discussion, note: GitlabNote): Trigger {
  const position = note.position
  const path = position?.new_path ?? position?.old_path
  const line = position?.new_line ?? position?.old_line
  const place = path ? `${path}${line != null ? `:${line}` : ''}` : ''
  const channel = mergeChannel(account, mr.iid, discussion.individual_note ? undefined : discussion.id, note.id)
  const bot = note.author.bot || /(?:^|_)project_\d+_bot/.test(note.author.username)
  return { id: key('gitlab-note', String(account.projectId), String(note.id), note.updated_at), source: GITLAB,
    threads: [{ source: GITLAB, id: mergeThreadId(account.projectId, mr.iid) }],
    actor: { source: GITLAB, id: note.author.username }, human: !bot && !note.system && note.author.id !== account.userId,
    at: note.updated_at, text: [place, note.body].filter(Boolean).join('\n\n'), channel, url: channel.address.url,
    meta: { projectId: account.projectId, number: mr.iid, isMr: true, mrAuthor: mr.author.username,
      noteId: note.id, ...discussion.individual_note ? {} : { discussionId: discussion.id }, kind: position ? 'inline' : 'conversation',
      ...(path ? { path, line } : {}), ...(sameName(note.author.username, account.login) ? { own: true } : {}) } }
}
