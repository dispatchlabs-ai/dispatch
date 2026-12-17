import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronRight, CircleCheck, SquarePen } from 'lucide-react';
import { ConversationSidebar } from '../../src/components/conversation-sidebar';
import { Inspector, ReviewDialog, type InspectorView } from '../../src/components/review';
import { ScheduleDetails } from '../../src/components/schedules';
import { Button } from '../../src/components/ui/button';
import type { Chat, ChatMessage, Snapshot } from '../../src/lib/contracts';
import { localTime, pretty } from '../../src/lib/review';
import { Composer, empty, type Draft } from './composer';
import { conversations, delivery, fixture, people, schedules } from './examples';
import { Notes, Transcript, timeline } from '../../src/components/transcript';
import { Portrait } from './portrait';
import { Brand, Header, Question, InspectPanel } from '../../src/components/conversation-shell';
import '../../src/duo.css';
import './duo.css';

type Sheet = 'History' | 'Schedules' | 'New conversation';
export type Presentation = {
  start?: string;
  appearance?: 'System' | 'Light' | 'Dark';
  initialInspector?: InspectorView;
  initialSheet?: Sheet;
  profile?: ReactNode;
  disconnected?: boolean;
  draft?: Draft;
};

const clock = (at: string, full: boolean) => {
  const start = new Date(at);
  const sameDay = start.toDateString() === new Date().toDateString();
  return start.toLocaleString(undefined, {
    ...(!sameDay && { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
    ...(full && { second: '2-digit' }),
  });
};

export function History({
  chats,
  selected,
  choose,
  open,
  offline,
  pending,
  profile,
}: {
  chats: Chat[];
  selected: string;
  choose(id: string): void;
  open(sheet: Sheet): void;
  offline: boolean;
  pending: boolean;
  profile?: ReactNode;
}) {
  return (
    <aside className="sidebar duo-history" aria-label="Conversations">
      <div className="sidebar-heading">
        <Brand />
        <Button
          aria-label="New conversation"
          title="New conversation"
          variant="ghost"
          size="icon"
          onClick={() => open('New conversation')}
        >
          <SquarePen />
        </Button>
      </div>
      <ConversationSidebar
        chats={chats}
        selected={selected}
        keepOpen={pending ? selected : null}
        onChoose={choose}
        account="story-duo"
        ready
        stale={offline}
        avatars={[]}
        disabled={false}
        renderAvatar={(name) => <Portrait name={name} />}
        formatTime={clock}
      />
      <button className="duo-schedules" onClick={() => open('Schedules')}>
        <CalendarDays />
        Schedules
        <ChevronRight />
      </button>
      {profile ?? (
        <div className="duo-profile">
          <span>TM</span>Taylor Morgan<small>{offline ? 'Offline' : 'Connected'}</small>
        </div>
      )}
    </aside>
  );
}

function ScheduleList({ initial, chats, choose }: { initial?: string; chats: Chat[]; choose(id: string): void }) {
  const [id, setId] = useState(initial);
  const row = schedules.find((r) => r.id === id);
  return (
    <div className="review-scroll">
      {row ? (
        <>
          <button className="review-link" onClick={() => setId(undefined)}>
            All schedules
          </button>
          <ScheduleDetails row={row} chats={chats} onChoose={choose} disabled={false} />
        </>
      ) : (
        schedules.map((s) => (
          <button key={s.id} className="review-row" onClick={() => setId(s.id)}>
            <Portrait name={s.agent} />
            <span>
              <strong>{pretty(s.id)}</strong>
              <small>{s.agent} · Daily</small>
            </span>
            <time>{localTime(s.nextAt)}</time>
            <ChevronRight />
          </button>
        ))
      )}
    </div>
  );
}

function useNarrow(width: number) {
  const query = '(max-width: ' + width + 'px)';
  const [narrow, set] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const changed = () => set(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, [query]);
  return narrow;
}

// Only the workshop owns this session state. It has no host connection or send transport.
export function Workspace({
  start = delivery,
  appearance = 'System',
  initialInspector,
  initialSheet,
  profile,
  disconnected = false,
  draft = empty,
}: Presentation) {
  const [sessions, setSessions] = useState(() => conversations.map(fixture));
  const [selected, setSelected] = useState(start);
  const [sheet, open] = useState<Sheet | undefined>(initialSheet);
  const [assignment, setAssignment] = useState(() =>
    initialSheet === 'Schedules' ? sessions.find((s) => s.chat.id === start)?.chat.scheduleId : undefined
  );
  const [view, setView] = useState(initialInspector ? { section: initialInspector, revision: 0 } : undefined);
  function inspect(section?: InspectorView) {
    setView((prev) => section && { section, revision: (prev?.revision ?? 0) + 1 });
  }
  const [offline, setOffline] = useState(disconnected);
  useEffect(() => setOffline(disconnected), [disconnected]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({ [start]: draft });
  const [notice, setNotice] = useState('');
  const [showJump, jump] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const compact = useNarrow(760),
    dock = !useNarrow(1119);
  const chats = sessions.map((s) => s.chat);
  const snapshot = sessions.find((s) => s.chat.id === selected)!;
  const { chat } = snapshot;
  const current = drafts[selected] ?? empty;
  const change = (value: Draft) => setDrafts((prev) => ({ ...prev, [selected]: value }));
  const pinned = useRef(true);
  function latest() {
    pinned.current = true;
    jump(false);
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }
  useLayoutEffect(latest, [selected, snapshot.messages.length]);
  // Hold the last reply in view as Markdown and the composer settle. Let readers browse older steps.
  useLayoutEffect(() => {
    const el = list.current!;
    const resize = new ResizeObserver(() => {
      if (pinned.current) latest();
      else jump(el.scrollHeight - el.clientHeight - el.scrollTop > 90);
    });
    resize.observe(el);
    resize.observe(el.firstElementChild!);
    return () => resize.disconnect();
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 3200);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!compact && sheet === 'History') open(undefined);
  }, [compact, sheet]);
  useEffect(() => {
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented && !sheet && dock && !(e.target instanceof HTMLInputElement))
        inspect(undefined);
    }
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [dock, sheet]);

  function choose(id: string) {
    setSelected(id);
    open(undefined);
    setNotice('');
    inspect(dock && view ? 'Tools' : undefined);
  }
  function sheetFor(s: Sheet, scheduleId?: string) {
    setAssignment(scheduleId);
    open(s);
  }
  function startChat(agent: string) {
    const at = Date.now();
    const id = agent + ':' + at;
    const next = fixture({
      agent,
      id,
      title: 'New conversation',
      createdAt: new Date(at).toISOString(),
      source: 'web',
      transport: 'web',
      conversationId: at,
      activity: 'idle',
    });
    setSessions((all) => [next, ...all]);
    choose(id);
  }
  function update(next: Snapshot) {
    setSessions((all) => all.map((s) => (s.chat.id === selected ? next : s)));
  }
  function submit() {
    const at = Date.now();
    const message: ChatMessage = {
      id: 'draft-' + at,
      at,
      provenance: 'user',
      role: 'user',
      text: current.text,
      attachments: current.files.map((name) => ({ name, mimeType: 'text/plain', data: '' })),
    };
    const title = snapshot.messages.length ? chat.title : (current.text || current.files[0]).slice(0, 72);
    update({
      ...snapshot,
      messages: [...snapshot.messages, message],
      chat: { ...chat, title, questions: [], inbox: undefined, activity: snapshot.running ? 'working' : 'idle' },
    });
    change(empty);
    setNotice('Preview only · Nothing was sent');
  }
  function stop() {
    update({
      ...snapshot,
      running: false,
      chat: { ...chat, activity: 'idle' },
      toolCalls: snapshot.toolCalls?.map((c) => (c.status === 'running' ? { ...c, status: 'cancelled' } : c)),
    });
    setNotice('Preview stopped');
  }

  const history = (
    <History
      chats={chats}
      selected={selected}
      choose={choose}
      offline={offline}
      pending={!!(current.text || current.files.length)}
      open={sheetFor}
      profile={profile}
    />
  );
  return (
    <div className="duo" data-appearance={appearance}>
      {!compact && history}
      <main>
        <Header
          chat={chat}
          compact={compact}
          showing={!!view}
          history={() => sheetFor('History')}
          toggle={() => inspect(view ? undefined : 'Tools')}
          schedules={() => sheetFor('Schedules', chat.scheduleId)}
        />
        {offline && (
          <div className="duo-connection" role="status">
            Connection lost · Your draft is saved here
            <button onClick={() => setOffline(false)}>Reconnect</button>
          </div>
        )}
        <div
          className="duo-scroll"
          ref={list}
          onClickCapture={() => {
            pinned.current = false;
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
            pinned.current = distance < 4;
            jump(distance > 90);
          }}
        >
          <div className="duo-column">
            {!snapshot.messages.length ? (
              <div className="duo-greeting">
                <Portrait name={chat.agent} />
                <h2>Message {chat.agent}</h2>
              </div>
            ) : (
              <>
                <div className="duo-date" title={localTime(chat.createdAt, true)}>
                  {new Date(chat.createdAt).toLocaleDateString(undefined, {
                    weekday: 'long',
                    month: 'short',
                    day: 'numeric',
                  })}
                </div>
                <Transcript
                  portrait={(name) => <Portrait name={name} />}
                  key={chat.id}
                  chat={chat}
                  rows={timeline(snapshot)}
                  chats={chats}
                  choose={choose}
                  inspect={inspect}
                />
              </>
            )}
            {chat.activity === 'working' && (
              <div className="duo-busy" role="status">
                <i />
                {chat.agent} is working…
              </div>
            )}
            <Question
              chat={chat}
              use={(text) => {
                change({ ...current, text: [current.text, text].filter(Boolean).join(' ') });
                field.current?.focus();
              }}
            />
          </div>
        </div>
        <div className="duo-bottom">
          {showJump && (
            <Button variant="outline" size="icon" className="duo-jump" aria-label="Latest message" onClick={latest}>
              <ChevronDown />
            </Button>
          )}
          {notice && (
            <div className="duo-notice" role="status">
              <CircleCheck size={15} />
              {notice}
            </div>
          )}
          <Composer
            field={field}
            key={chat.id}
            chat={chat}
            draft={current}
            change={change}
            submit={submit}
            offline={offline}
            stop={stop}
            openParent={choose}
          />
        </div>
      </main>
      {view && (
        <InspectPanel dock={dock} close={() => inspect(undefined)}>
          <Inspector
            key={selected + view.revision}
            snapshot={snapshot}
            chat={chat}
            chats={chats}
            onChoose={choose}
            disabled={false}
            initialView={view.section}
            renderNotes={(items) => <Notes items={items} />}
          />
        </InspectPanel>
      )}
      {sheet && (
        <ReviewDialog title={sheet} close={() => open(undefined)}>
          {sheet === 'History' ? (
            history
          ) : sheet === 'Schedules' ? (
            <ScheduleList initial={assignment} chats={chats} choose={choose} />
          ) : (
            <div className="review-scroll">
              {people.map((name) => (
                <button className="review-row" key={name} onClick={() => startChat(name)}>
                  <Portrait name={name} />
                  <strong>{name}</strong>
                  <ChevronRight />
                </button>
              ))}
            </div>
          )}
        </ReviewDialog>
      )}
    </div>
  );
}
