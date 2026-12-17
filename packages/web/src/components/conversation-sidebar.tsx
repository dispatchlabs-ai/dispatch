import { active as isActive, displayTitle, localTime, needsInput, dateKey } from '@/lib/review';
import { Archive, ArchiveRestore, ListFilter, Search, ChevronRight, ChevronLeft, Clock3, MessageCircle, Workflow, GitBranch } from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { Avatar } from '@/components/avatar';
import { Button } from '@/components/ui/button';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar';
import { agentName } from '@/lib/names';
import type { Chat } from '@/lib/contracts';

const humanTransports = new Set(['teams', 'cli', 'web', 'slack', 'google-chat', 'phone', 'email', 'imsg']);
const page = 100;
const day = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
const known = (chat: Chat) => Date.parse(chat.createdAt) > 0;
const newest = (a: Chat, b: Chat) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
const searchText = (chat: Chat) => `${displayTitle(chat)} ${chat.scheduleId ?? ''} ${chat.createdAt} ${dateKey(new Date(chat.createdAt))} ${chat.activity} ${chat.title} ${chat.nativeTitle ?? ''} ${chat.agent} ${chat.source} ${chat.sourceLabel ?? ''} ${chat.transport ?? ''} ${chat.session ?? ''} ${chat.id} ${chat.conversationId}`.toLowerCase();

function Origin({chat}: {chat:Chat}) {
  const scheduled = !!chat.scheduleId || chat.transport === 'schedule';
  const conversation = humanTransports.has(chat.transport ?? '');
  const Icon = chat.parentId ? GitBranch : scheduled ? Clock3 : conversation ? MessageCircle : Workflow;
  const label = chat.parentId ? 'Worker' : scheduled ? 'Scheduled run' : conversation ? 'Chat' : 'Run';
  return <span className="history-origin" title={label + ' · ' + (chat.transport || chat.sourceLabel || chat.source)}>
    <Icon aria-hidden="true"/><span className="sr-only">{label}</span>
  </span>;
}

function dated(chats: Chat[]) {
  const today = day(new Date()), yesterday = new Date(today), groups: { title: string; chats: Chat[] }[] = [];
  yesterday.setDate(yesterday.getDate()-1);
  for (const chat of chats) {
    const at = known(chat) ? day(new Date(chat.createdAt)) : 0;
    const title = at >= today ? 'Today' : at >= yesterday.getTime() ? 'Yesterday' : 'Earlier';
    if (groups.at(-1)?.title !== title) groups.push({ title, chats: [] });
    groups.at(-1)!.chats.push(chat);
  }
  return groups;
}

export function ConversationSidebar({ chats, keepOpen, selected, avatars, ready, stale, disabled, onChoose, account, reveal, renderAvatar, formatTime = localTime }: {
  chats: Chat[]; keepOpen: string | null; selected: string | null; avatars: string[]; ready: boolean; stale: boolean; disabled: boolean;
  renderAvatar?(agent: string): React.ReactNode; formatTime?(at: string, full: boolean): string;
  onChoose(id: string): void; account?: string; reveal?: number;
}) {
  const storageKey = 'dispatch-web:archive:' + (account ?? '');
  const [overrides,setOverrides] = useState<Record<string,boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; } catch { return {}; }
  });
  const [archiveError,setArchiveError] = useState(false);
  const [focus,setFocus] = useState('All');
  const archiveKey = (c: Chat) => JSON.stringify([c.id,c.createdAt]);
  function move(chat: Chat) {
    const next = {...overrides, [archiveKey(chat)]: chat.inbox !== 'archived'};
    try { localStorage.setItem(storageKey,JSON.stringify(next)); setOverrides(next); setArchiveError(false); }
    catch { setArchiveError(true); }
  }
  const [filter, setFilter] = useState('');
  const [archive, setArchive] = useState(false);
  const [limit, setLimit] = useState(page);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  function browseArchive(show: boolean) {
    setArchive(show);
    setLimit(page);
    setFocus('All');
    setFilter('');
  }
  const { byId, children, tops } = useMemo(() => {
    const byId = new Map<string, Chat>();
    for (const c of chats) {
      const local = overrides[archiveKey(c)];
      const archived = local ?? (c.inbox === 'archived');
      const show = c.id === keepOpen || isActive(c) || needsInput(c);
      byId.set(c.id, c.inbox && c.inbox !== 'archived' ? c :
        {...c, inbox: archived && !show ? 'archived' : undefined});
    }
    const children = new Map<string, Chat[]>();
    const tops: Chat[] = [];
    for (const chat of [...byId.values()].sort(newest)) {
      if (chat.parentId && byId.has(chat.parentId)) children.set(chat.parentId, [...children.get(chat.parentId) ?? [], chat]);
      else tops.push(chat);
    }
    return { byId, children, tops };
  }, [chats, keepOpen, overrides]);
  // Reveal a selection made elsewhere (link, restored state, Open parent).
  const selectedChat = selected ? byId.get(selected) : undefined;
  let selectedRoot = selectedChat;
  for (const seen = new Set<string>(); selectedRoot?.parentId && byId.has(selectedRoot.parentId) && !seen.has(selectedRoot.id);) { seen.add(selectedRoot.id); selectedRoot = byId.get(selectedRoot.parentId); }
  const archivedSelection = selectedRoot && selectedRoot.inbox === 'archived';
  useEffect(() => {
    if (!selectedChat || archivedSelection === undefined) return;
    setArchive(archivedSelection);
    const ancestors: string[] = [];
    for (let at = selectedChat.parentId; at && byId.has(at) && !ancestors.includes(at); at = byId.get(at)!.parentId) ancestors.push(at);
    if (ancestors.some(id => !expanded.has(id))) setExpanded(current => new Set([...current, ...ancestors]));
  }, [selected, archivedSelection]); // eslint-disable-line react-hooks/exhaustive-deps

  // A direct link from a schedule or the inspector can fall outside the current filter.
  useEffect(() => {
    if (reveal) { setFilter(''); setFocus('All'); setArchive(!!archivedSelection); }
  },[reveal]);

  const query = filter.trim().toLowerCase();
  const include = (chat: Chat) => focus === 'All' ||
    (focus === 'Active' && (isActive(chat) || needsInput(chat))) ||
    (focus === 'Questions' && needsInput(chat)) ||
    (focus === 'Unanswered' && chat.activity === 'unanswered');
  const results = query ? [...byId.values()].filter(c => include(c) && searchText(c).includes(query)).sort(newest) : [];
  const current = (chat: Chat) => isActive(chat) || needsInput(chat);
  const rows = tops.filter(c => (c.inbox === 'archived') === archive && (include(c) || children.get(c.id)?.some(include)));
  const active = rows.filter(current), history = rows.filter(chat => !current(chat));
  // "Show older" limits rendering only; an older selection stays visible.
  const shown = Math.max(limit, history.indexOf(selectedRoot!) + 1);
  const toggle = (id: string) => setExpanded(current => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next; });

  const duplicates = useMemo(() => {
    const seen = new Set<string>(), repeated = new Set<string>();
    for (const chat of chats) {
      const name = chat.agent + ':' + displayTitle(chat);
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
    }
    return repeated;
  },[chats]);
  const row = (chat: Chat, nested = false, context?: string): React.ReactNode => {
    const workers = children.get(chat.id) ?? [];
    const open = expanded.has(chat.id);
    const status = needsInput(chat) ? 'Needs input' : chat.activity === 'working' ? 'Working' : chat.activity === 'waiting' ? 'Waiting' : chat.activity === 'unanswered' ? 'Unanswered' : '';
    const duplicate = !query && !archive && duplicates.has(chat.agent + ':' + displayTitle(chat));
    const full = archive || !!query;
    const canMove = account && !nested && !chat.parentId && !current(chat) && chat.id !== keepOpen &&
      !chat.questions?.length && chat.inbox !== 'blocked' && chat.activity !== 'unavailable' && !workers.some(current);
    const moveTitle = (chat.inbox === 'archived' ? 'Restore' : 'Archive') + ' on this browser';
    return <SidebarMenuItem key={chat.id}>
      <div className="chat-row">
        <SidebarMenuButton isActive={selected === chat.id} tooltip={`${chat.title}\n${chat.agent} · ${chat.sourceLabel ?? chat.source} · ${chat.session ?? ''} · ${chat.id}`}
          className="chat-item" aria-current={selected === chat.id ? 'page' : undefined} disabled={disabled} onClick={() => onChoose(chat.id)}>
          {renderAvatar ? renderAvatar(chat.agent) : <Avatar identity={chat.agent} available={avatars}/>}
          <span className="chat-copy">
            <span className="chat-title">{displayTitle(chat)}</span>
            {!nested && <span className="chat-meta">
              {(isActive(chat) || chat.activity === 'unavailable') && <i className={`dot ${chat.activity}`}/>}
              <Origin chat={chat}/>
              <span>{[agentName(chat.agent), context ?? status].filter(Boolean).join(' · ')}</span>
              {known(chat) && <time title={localTime(chat.createdAt,true)}>
                {duplicate && day(new Date(chat.createdAt))===day(new Date()) ? new Date(chat.createdAt).toLocaleTimeString() : formatTime(chat.createdAt,full || duplicate)}
              </time>}
            </span>}
          </span>
        </SidebarMenuButton>
        {canMove && <button className="archive-action" disabled={disabled} title={moveTitle} aria-label={moveTitle+' · '+displayTitle(chat)}
          onClick={() => move(chat)}>{chat.inbox === 'archived' ? <ArchiveRestore/> : <Archive/>}</button>}
        {!!workers.length && !context && <button type="button" className="expand" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} ${workers.length} worker${workers.length === 1 ? '' : 's'}`} onClick={() => toggle(chat.id)}>{workers.length}<ChevronRight/></button>}
      </div>
      {open && !context && !!workers.length && <SidebarMenu className="workers" aria-label={`Workers of ${chat.title}`}>{workers.map(worker => row(worker, true))}</SidebarMenu>}
    </SidebarMenuItem>;
  };
  const section = (title: string, items: Chat[]) => !!items.length && <section key={title} aria-label={title}>
    <h2 className="history-group">{title}{title === 'Active' && <span className="active-count">{items.length}</span>}</h2><SidebarMenu>{items.map(chat => row(chat))}</SidebarMenu></section>;

  return <>
    {archiveError && <p role="alert">Couldn’t save the archive change on this browser.</p>}
    <div className="search-row"><label className="history-search"><Search size={15}/><span className="sr-only">Search conversations</span>
      <input aria-label="Search conversations" type="search" placeholder="Search history" value={filter} onChange={event => { setFilter(event.target.value); setLimit(page); }}/></label>
    <label className={'filter-menu'+(focus === 'All' ? '' : ' filtered')} title="Filter activity"><ListFilter/>
      <select aria-label="Filter activity" value={focus} onChange={e => {setFocus(e.target.value); setLimit(page);}}>
        <option value="All">All sessions</option><option value="Active">Active work and questions</option>
        <option value="Questions">Questions</option><option value="Unanswered">Unanswered</option>
      </select>
    </label></div>
    {focus !== 'All' && <button className="clear-filter" onClick={() => setFocus('All')}>{focus === 'Active' ? 'Active work and questions' : focus} ×</button>}
    {archive && !query && <button className="history-back" onClick={() => browseArchive(false)}><ChevronLeft/>Back to history</button>}
    <nav key={archive ? 'archive' : 'history'} aria-label="Conversations" className={stale ? 'stale' : undefined}>
      {archive && !query && <h2 className="archive-title">Archive</h2>}
      {!ready && <p className="nav-note">Loading conversations…</p>}
      {ready && !chats.length && <p className="nav-note">Your conversations will appear here.</p>}
      {query ? <>
        {!!results.length && <section aria-label="Results"><h2 className="history-group">Results</h2><SidebarMenu>{results.slice(0, limit).map(chat => {
          const parent = chat.parentId ? byId.get(chat.parentId) : undefined;
          return row(chat, false, parent ? `worker of ${parent.title}` : undefined);
        })}</SidebarMenu></section>}
        {ready && !results.length && <p className="nav-note">No matching conversations.</p>}
        {results.length > limit && <Button variant="ghost" size="sm" className="show-older" onClick={() => setLimit(value => value + page)}>Show older</Button>}
      </> : <>
        {section('Active', active)}
        {dated(history.slice(0, shown)).map(group => <Fragment key={group.title}>{section(group.title, group.chats)}</Fragment>)}
        {history.length > shown && <Button variant="ghost" size="sm" className="show-older" onClick={() => setLimit(value => value + page)}>Show older</Button>}
        {ready && !!chats.length && !rows.length && <p className="nav-note">{focus !== 'All' ? 'No matching conversations.' : archive ? 'Archive is empty.' : 'No open conversations.'}</p>}
      </>}
    </nav>
    {!archive && tops.some(c=>c.inbox==='archived') && <button className="history-archive" onClick={()=>browseArchive(true)}>
      <Archive/>Archive<ChevronRight/>
    </button>}
  </>;
}
