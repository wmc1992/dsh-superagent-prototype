import { gitlabRepository } from './gitlab-projects.ts'
/** Idempotent GitLab MR notes and replies to the original review discussion. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import type { SourceContext } from './host.ts'
import { NoteSchema } from './gitlab-trigger.ts'

export async function sendGitlab(host: Pick<SourceContext, 'commands'> & Partial<Pick<SourceContext, 'tickets'>>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { project, number, discussion } = message.channel.address
  const ticket = message.ticketId ? host.tickets?.get(message.ticketId) : undefined
  const commands = host.commands.forGitlabProject(gitlabRepository(host.commands.deployment, Number(project), ticket))
  const account = commands.deployment.gitlab
  if (!account || Number(project) !== account.projectId || !/^[1-9]\d*$/.test(number ?? '')) throw new Error('Invalid GitLab reply project or MR')
  if (discussion && !/^[a-zA-Z0-9_-]+$/.test(discussion)) throw new Error('Invalid GitLab discussion ID')
  const prefix = `merge_requests/${number}`
  const target = discussion ? `${prefix}/discussions/${discussion}/notes` : `${prefix}/notes`
  const marker = `<!-- dsh-superagent:${message.id} -->`
  try {
    const notes = discussion
      ? (await commands.gitlab(z.looseObject({ notes: z.array(NoteSchema) }), `${prefix}/discussions/${discussion}`)).notes
      : await commands.gitlabPages(NoteSchema, target)
    if (notes.some(note => note.author.id === account.userId && note.body.includes(marker))) return 'sent'
    await commands.gitlab(z.unknown(), target, '--method', 'POST', '-f', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    // A private project's 404 can mean revoked access; keep delivery retryable rather than claiming it was deleted.
    if (error instanceof CliError && error.code === 403 && /locked/i.test(error.message)) return 'gone'
    throw error
  }
}
