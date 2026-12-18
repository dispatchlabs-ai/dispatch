import { useId, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, Route, Terminal } from 'lucide-react';
import { MessageBody, MessageFooter, type InspectorView } from '@/components/review';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Message } from '@/components/ui/message';
import { MessageResponse } from '@/components/ai-elements/message';
import { TaskInput, ReplyDetails } from '@/components/tool-trace';
import { localTime, chatPath } from '@/lib/review';
import type { Chat, ChatMessage, InboxQuestion, Snapshot, ToolCall } from '@/lib/contracts';

import { MessageScrollerItem } from './ui/message-scroller';
import { Question } from './conversation-shell';
import { FileChip } from './file-chip';
import { agentName, installationName } from '@/lib/names';
import type { ReactNode } from 'react';

const authorAgent = (agent: string, author?: string) => {
  if (!author) return agent;
  // Native peer authors are instance IDs; artwork belongs to their role.
  const role = author.replace(/:([1-9][0-9]*)$/, '');
  // Background replies may use the agent name without its installation prefix.
  if (role.toLowerCase() === agentName(agent).toLowerCase()) return agent;
  return role.includes('~') || !agent.includes('~') ? role : `${installationName(agent)}~${role}`;
};
export type Inspect = (view: InspectorView, turnId?: string) => void;
type Work = { steps: ChatMessage[]; calls: ToolCall[] };

export function Notes({ items }: { items: ChatMessage[] }) {
  return (
    <ol className="duo-notes">
      {items.map((s) => (
        <li key={s.id}>
          <MessageResponse>
            {[s.thinking, s.commentary, s.provenance === 'runtime' && s.text].filter(Boolean).join('\n')}
          </MessageResponse>
          <time>{localTime(s.at)}</time>
        </li>
      ))}
    </ol>
  );
}

export function Activity({ steps, calls, inspect }: Work & { inspect: Inspect }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (open) group.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  const failed = calls.filter((c) => c.status === 'failed').length;
  const running = calls.some((c) => c.status === 'running');
  const pending = calls.some((c) => c.status === 'pending' || c.status === 'waiting');
  return (
    <div className="duo-activity" ref={group}>
      <div className="duo-facts">
        {!!steps.length && (
          <button onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={open ? id : undefined}>
            <Route />
            {steps.length} {steps.length === 1 ? 'step' : 'steps'}
            {open ? <ChevronDown /> : <ChevronRight />}
          </button>
        )}
        {!!calls.length && (
          <button onClick={() => inspect('Tools', calls[0].turnId)}>
            <Terminal />
            {calls.length} tool {calls.length === 1 ? 'call' : 'calls'}
          </button>
        )}
        {!!failed && (
          <button className="duo-failed" onClick={() => inspect('Errors', calls[0].turnId)}>
            <AlertCircle />
            {failed} failed
          </button>
        )}
        {running ? <span>Running</span> : pending && <span>No result yet</span>}
      </div>
      {open && (
        <div id={id}>
          <Notes items={steps} />
        </div>
      )}
    </div>
  );
}

// Project all calls from the same native turn at its first tool boundary, including child calls.
// A call-only envelope has an ID but never creates a blank reply or footer.
export function timeline(snapshot: Snapshot, questions = snapshot.chat.questions) {
  const rows: { message?: ChatMessage; question?: InboxQuestion; work: Work }[] = [];
  const byTurn = new Map<string, ToolCall[]>();
  for (const call of snapshot.toolCalls ?? []) {
    if (call.name === 'request_status') continue;
    const group = byTurn.get(call.turnId);
    if (group) group.push(call);
    else byTurn.set(call.turnId, [call]);
  }
  const anchors = new Map<string, ToolCall[][]>();
  for (const group of byTurn.values()) {
    const id = group[0].afterMessageId;
    anchors.set(id, [...(anchors.get(id) ?? []), group]);
  }
  let work: Work = { steps: [], calls: [] };
  function flush(message?: ChatMessage) {
    if (message || work.steps.length || work.calls.length) rows.push({ message, work });
    work = { steps: [], calls: [] };
  }
  // Keep native message and tool order. Only the independent inbox needs sorting.
  const pending = [...(questions ?? [])].sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  let next = 0;
  function insertQuestions(before: number) {
    while (next < pending.length && (pending[next].at ?? Infinity) <= before) {
      flush();
      rows.push({ question: pending[next++], work: { steps: [], calls: [] } });
    }
  }
  for (const m of snapshot.messages) {
    if (m.at != null) insertQuestions(m.at);
    if (m.provenance !== 'agent' || (work.steps.length && work.steps[0].author !== m.author)) flush();
    if (m.thinking && m.provenance === 'agent') work.steps.push(m);
    if (m.text || m.commentary || m.error || m.details || m.attachments?.length || m.artifacts?.length) flush(m);
    for (const group of anchors.get(m.id) ?? []) {
      if (work.calls.length) flush();
      work.calls = group;
    }
    anchors.delete(m.id);
  }
  flush();
  for (const groups of anchors.values()) for (const calls of groups) rows.push({ work: { calls, steps: [] } });
  insertQuestions(Infinity);
  return rows;
}

export function Transcript({
  chat,
  rows,
  chats,
  inspect,
  choose,
  portrait,
  turns,
  useRecommendation,
  disabled = false,
  scrolled = false,
}: {
  chat: Chat;
  rows: ReturnType<typeof timeline>;
  chats: Chat[];
  inspect: Inspect;
  choose(id: string): void;
  portrait(name: string): ReactNode;
  turns?: Snapshot['turns'];
  useRecommendation?(text: string): void;
  disabled?: boolean;
  scrolled?: boolean;
}) {
  return (
    <div className="duo-messages" role="region" aria-label="Conversation">
      {rows.map(({ message: m, question, work }) => {
        const activity = work.steps.length || work.calls.length ? <Activity {...work} inspect={inspect} /> : null;
        const id = question ? 'question-' + question.id : m?.id ?? work.steps[0]?.id ?? 'activity-' + work.calls[0].turnId;
        const own = m?.provenance === 'user';
        const author = authorAgent(chat.agent, m?.author);
        const content = question ? (
          <Question prompt={question} use={useRecommendation} />
        ) : !m ? (
          activity
        ) : m.provenance === 'runtime' ? (
          <TaskInput text={m.text} />
        ) : (
          <Message align={own ? 'end' : 'start'} className={own ? 'duo-user' : 'duo-answer'}>
            {!own && portrait(author)}
            <div className="duo-body">
              {!own && (
                <strong className="duo-author" title={m.author ?? author}>
                  {m.author || agentName(author)}
                </strong>
              )}
              {own && m.author && <strong className="duo-author">{m.author}</strong>}
              {m.interrupted && <p className="message-note">Interrupted · partial reply</p>}
              {m.commentary && m.commentary.trim() !== m.text.trim() && <p className="commentary">{m.commentary}</p>}
              {m.text && (
                <Bubble align={own ? 'end' : 'start'} variant={own ? 'muted' : 'ghost'}>
                  <BubbleContent>
                    <MessageBody message={m} chat={chat} chats={chats} onChoose={choose} disabled={disabled} />
                  </BubbleContent>
                </Bubble>
              )}
              {turns
                ?.filter((turn) => turn.status === 'unanswered' && String(turn.entryId) === m.id.split(':')[0])
                .map((turn) => (
                  <p key={turn.submissionId} className="message-note">
                    {turn.reason === 'aborted'
                      ? 'Stopped · this turn was not completed'
                      : 'Not answered (' + turn.reason + ')'}
                  </p>
                ))}
              {m.error && <p role="alert">{m.error}</p>}
              {m.attachments?.map((file, i) => (
                <FileChip key={i} file={file} />
              ))}
              {m.artifacts?.map((a) =>
                chat.capabilities?.artifacts === false ? (
                  <span key={a.id} className="artifact-link">
                    {a.name} · Download unavailable
                  </span>
                ) : (
                  <a
                    key={a.id}
                    className="artifact-link"
                    href={chatPath(chat.id) + '/artifacts/' + encodeURIComponent(a.id)}
                  >
                    Download {a.name}
                  </a>
                )
              )}
              {m.details && <ReplyDetails details={m.details} />}
              {activity}
              {own ? <time>{localTime(m.at)}</time> : m.text && <MessageFooter text={m.text} at={m.at} />}
            </div>
          </Message>
        );
        return scrolled ? (
          <MessageScrollerItem key={id} messageId={id} scrollAnchor={own}>
            {content}
          </MessageScrollerItem>
        ) : (
          <div key={id}>{content}</div>
        );
      })}
    </div>
  );
}
