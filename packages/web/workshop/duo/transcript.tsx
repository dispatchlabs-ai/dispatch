import { useId, useLayoutEffect, useRef, useState } from 'react';
import { AlertCircle, ChevronDown, ChevronRight, FileText, Route, Terminal } from 'lucide-react';
import { MessageBody, MessageFooter, type InspectorView } from '../../src/components/review';
import { Bubble, BubbleContent } from '../../src/components/ui/bubble';
import { Message } from '../../src/components/ui/message';
import { MessageResponse } from '../../src/components/ai-elements/message';
import { TaskInput, ReplyDetails } from '../../src/components/tool-trace';
import { localTime } from '../../src/lib/review';
import type { Chat, ChatMessage, Snapshot, ToolCall } from '../../src/lib/contracts';

// Illustrated stand-ins for the portraits normally provided by the host.
export function Portrait({ name }: { name: string }) {
  const ellis = name === 'Ellis',
    curls = name === 'Mira',
    bob = name === 'June';
  const skin = curls ? '#98573c' : bob ? '#efb38b' : ellis ? '#eec39e' : '#ce895e';
  const hair = curls ? '#2f212a' : bob ? '#713623' : ellis ? '#584032' : '#292730';
  const shirt = ellis ? '#293a56' : curls ? '#eeb269' : bob ? '#8c4b56' : '#27786a';
  return (
    <span className="duo-portrait" aria-hidden="true">
      <svg viewBox="0 0 48 48" width="36" height="36">
        <circle cx="24" cy="24" r="24" fill={ellis ? '#f1e6d8' : curls ? '#e6dcf6' : bob ? '#ffddd0' : '#d2ebe4'} />
        {bob && <path fill={hair} d="M9 19Q10 4 24 4t15 15l2 16H7z" />}
        {curls &&
          [11, 18, 25, 32, 37].map((x, i) => <circle key={x} fill={hair} cx={x} cy={8 + Math.abs(i - 2) * 4} r="8" />)}
        <path fill={shirt} d="M2 52q3-17 18-18h8q15 1 18 18" />
        <path fill={skin} d="M19 28h10v7q-5 8-10 0z" />
        {ellis && (
          <>
            <path fill="#fff" d="M17 34l7 14 7-14-7 3z" />
            <path fill="#934b3c" d="M18 35l6 2 6-2v6l-6-2-6 2z" />
          </>
        )}
        <path fill={skin} d="M12 20a3 3 0 0 0 0 7q2 7 12 7t12-7a3 3 0 0 0 0-7Q36 8 24 8T12 20" />
        <path
          fill={hair}
          d={bob ? 'M11 23Q7 5 24 5t13 18l-9-12q-4 6-14 8z' : 'M12 23Q5 12 14 9q2-6 11-5 17 0 11 19l-5-11q-5 5-16 5z'}
        />
        {ellis && (
          <path d="M14 13Q17 7 26 7m-5 6 8-5" fill="none" stroke="#a98a72" strokeWidth="2" strokeLinecap="round" />
        )}
        <path d="M16 20q2-1 4 0m8 0q2-1 4 0" stroke={hair} strokeWidth="1.6" fill="none" strokeLinecap="round" />
        {[18, 30].map((x) => (
          <ellipse key={x} cx={x} cy="23.5" rx="1.35" ry="1.9" fill="#2d2023" />
        ))}
        {ellis && <path fill={hair} d="M24 26q-3-1-5 1l-2 1q4 2 7 0 3 2 7 0l-2-1q-2-2-5-1" />}
        <path d="M21.5 30q2.5 2 5 0" stroke="#78392d" strokeWidth="1.3" fill="none" strokeLinecap="round" />
        {!ellis && !bob && !curls && (
          <g fill="none" stroke={hair} strokeWidth="1.3">
            <circle cx="18" cy="24" r="4.5" />
            <circle cx="30" cy="24" r="4.5" />
            <path d="M22.5 23h3" />
          </g>
        )}
      </svg>
    </span>
  );
}

export type Inspect = (view: InspectorView) => void;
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
  const pending = calls.some((c) => c.status === 'running' || c.status === 'pending' || c.status === 'waiting');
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
          <button onClick={() => inspect('Tools')}>
            <Terminal />
            {calls.length} tool {calls.length === 1 ? 'call' : 'calls'}
          </button>
        )}
        {!!failed && (
          <button className="duo-failed" onClick={() => inspect('Errors')}>
            <AlertCircle />
            {failed} failed
          </button>
        )}
        {pending && <span>Running</span>}
      </div>
      {open && (
        <div id={id}>
          <Notes items={steps} />
        </div>
      )}
    </div>
  );
}

function thinkingOnly(m: ChatMessage) {
  return (
    m.provenance === 'agent' &&
    m.thinking &&
    !m.text &&
    !m.commentary &&
    !m.error &&
    !m.attachments?.length &&
    !m.artifacts?.length &&
    !m.details
  );
}

// An activity group belongs to the next agent update, never across a new input.
export function timeline(snapshot: Snapshot) {
  const rows: { message?: ChatMessage; work: Work }[] = [];
  const byMessage = new Map<string, ToolCall[]>();
  for (const call of snapshot.toolCalls ?? []) {
    if (call.name === 'request_status') continue;
    const group = byMessage.get(call.afterMessageId) ?? [];
    group.push(call);
    byMessage.set(call.afterMessageId, group);
  }
  let work: Work = { steps: [], calls: [] };
  function flush(message?: ChatMessage) {
    if (message || work.steps.length || work.calls.length) rows.push({ message, work });
    work = { steps: [], calls: [] };
  }
  for (const m of snapshot.messages) {
    if (m.provenance !== 'agent' || (work.steps.length && work.steps[0].author !== m.author)) flush();
    if (thinkingOnly(m)) work.steps.push(m);
    else flush(m);
    work.calls.push(...(byMessage.get(m.id) ?? []));
    byMessage.delete(m.id);
  }
  for (const calls of byMessage.values()) work.calls.push(...calls);
  flush();
  return rows;
}

export function Transcript({
  chat,
  rows,
  chats,
  inspect,
  choose,
}: {
  chat: Chat;
  rows: ReturnType<typeof timeline>;
  chats: Chat[];
  inspect: Inspect;
  choose(id: string): void;
}) {
  return (
    <div className="duo-messages" role="region" aria-label="Conversation">
      {rows.map(({ message: m, work }) => {
        const activity = work.steps.length || work.calls.length ? <Activity {...work} inspect={inspect} /> : null;
        if (!m) return <div key={work.steps[0]?.id ?? work.calls[0].id}>{activity}</div>;
        if (m.provenance === 'runtime') return <TaskInput key={m.id} text={m.text} />;
        const own = m.provenance === 'user';
        const author = m.author || chat.agent;
        return (
          <Message key={m.id} align={own ? 'end' : 'start'} className={own ? 'duo-user' : 'duo-answer'}>
            {!own && <Portrait name={author} />}
            <div className="duo-body">
              {!own && <strong className="duo-author">{author}</strong>}
              {m.thinking && <Activity steps={[m]} calls={[]} inspect={inspect} />}
              {m.commentary && m.commentary !== m.text && <p>{m.commentary}</p>}
              {m.text && (
                <Bubble align={own ? 'end' : 'start'} variant={own ? 'muted' : 'ghost'}>
                  <BubbleContent>
                    <MessageBody message={m} chat={chat} chats={chats} onChoose={choose} disabled={false} />
                  </BubbleContent>
                </Bubble>
              )}
              {m.error && <p role="alert">{m.error}</p>}
              {m.attachments?.map((a, i) => (
                <span className="duo-attachment" key={i}>
                  <FileText />
                  {a.name}
                </span>
              ))}
              {m.details && <ReplyDetails details={m.details} />}
              {activity}
              {own ? <time>{localTime(m.at)}</time> : m.text && <MessageFooter text={m.text} at={m.at} />}
            </div>
          </Message>
        );
      })}
    </div>
  );
}
