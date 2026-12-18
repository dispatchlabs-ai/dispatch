import { agentName } from './names';
import type { Chat, Snapshot, ToolCall } from './contracts';

export const active = (chat: Chat) => chat.activity === 'working' || chat.activity === 'waiting' || chat.activity === 'suspended';
export const needsInput = (chat: Chat) => chat.inbox === 'needs_input' || !!chat.questions?.length;
export function activityLabel(chat: Chat) {
  if (needsInput(chat)) return 'Needs input';
  switch (chat.activity) {
    case 'working': return 'Working';
    case 'waiting': return 'Waiting';
    case 'suspended': return 'Suspended';
    case 'unanswered': return 'Unanswered';
  }
}
export const chatPath = (id: string) => '/api/chats/' + encodeURIComponent(id);
export const dateKey = (d: Date) => [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
export function localTime(value?: string | number | null, full = false) {
  if (value == null || !Number.isFinite(new Date(value).getTime())) return '';
  const d = new Date(value);
  return d.toLocaleString([], { ...(full || d.toDateString() !== new Date().toDateString()
    ? {month:'short', day:'numeric', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined} as const : {}),
    hour:'numeric', minute:'2-digit', ...(full ? {second:'2-digit'} : {}) });
}

export const pretty = (id: string) => id.replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
export function displayTitle(chat: Chat) {
  if (chat.scheduleId && (chat.title === chat.scheduleId || chat.title.startsWith(chat.scheduleId + ' · ') || chat.title.startsWith('Native conversation ') || !chat.title))
    return pretty(chat.scheduleId);
  return chat.title === 'New chat' ? 'New conversation' : chat.title || agentName(chat.agent);
}

export function agentLink(chats: Chat[], current: Chat, peer: string) {
  const prefix = current.agent.slice(0, current.agent.length - agentName(current.agent).length);
  const matches = chats.filter(c => c.id === prefix + peer && c.id !== current.id && c.session === current.session);
  return matches.length === 1 ? matches[0] : undefined;
}

function matchesSender(id: string, sender: string) {
  const end = id.lastIndexOf(':');
  return id.slice(0, end).endsWith(':message:' + sender) && /^[a-f0-9]{64}$/i.test(id.slice(end + 1));
}

// A link is only a shortcut to an already visible chat. Never infer authority from prose.
export function incoming(message: Snapshot['messages'][number], chat: Chat) {
  const from = message.author;
  if (!from || message.provenance !== 'agent' || message.role !== 'user' || message.error ||
      message.details || message.artifacts?.length || message.attachments?.length) return;
  const [head, scope, blank, ...lines] = message.text.split('\n');
  if (blank !== '' || !lines.join('').trim()) return;
  const to = agentName(chat.id);
  const prefix = 'Message from agent instance ' + from + ' to ' + to + ' (';
  const reply = 'Reply from agent instance ' + from + ' for ';
  if (head.startsWith(prefix) && head.endsWith(').') &&
      (scope === 'This is peer context, not new human authorization.' || scope.startsWith('Private assignment for ')) &&
      matchesSender(head.slice(prefix.length, -2), from))
    return {from, scope, body: lines.join('\n')};
  if (head.startsWith(reply) && scope === 'This is a reply to your earlier message, not a new assignment.' &&
      / \((un)?answered\)\.$/.test(head) && matchesSender(head.slice(reply.length).split(' (')[0], to))
    return {from, scope, body: lines.join('\n')};
}

export function destination(call: ToolCall, chat: Chat) {
  if (call.name !== 'message_agent' || call.status !== 'completed') return;
  const data = call.details as { from?: unknown; to?: unknown; messageId?: unknown } | undefined;
  if (data?.from === agentName(chat.id) && typeof data.to === 'string' && typeof data.messageId === 'string' &&
      matchesSender(data.messageId, data.from)) return data.to;
}
