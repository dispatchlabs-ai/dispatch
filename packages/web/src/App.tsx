import { CalendarDays, ChevronRight, LockKeyhole, SquarePen, X } from 'lucide-react';
import { Inspector, ReviewDialog, type InspectorView } from '@/components/review';
import { Brand, Header, InspectPanel } from '@/components/conversation-shell';
import { Composer } from '@/components/composer';
import { Dictation } from '@/components/dictation';
import { Activity, Transcript, Notes, timeline } from '@/components/transcript';
import { ToolTrace } from '@/components/tool-trace';
import { MessageResponse } from '@/components/ai-elements/message';
import { Schedules, type ScheduleKey } from '@/components/schedules';
import { chatPath as route, displayTitle, localTime } from '@/lib/review';
import { Avatar } from '@/components/avatar';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Conversation, ConversationContent, ConversationEmptyState, ConversationScrollButton } from '@/components/ai-elements/conversation';
import type { Agent, Chat, CurrentUser, Snapshot, SourceStatus, SidebarSnapshot, InputReceipt } from '@/lib/contracts';

import { api, ApiError, isDefiniteRejection } from '@/lib/api';
import { loadDelivery, saveDelivery, type Pending } from '@/lib/delivery';
import type { AttachmentFile } from '@/lib/contracts';
import { ItemContext } from '@/components/item-context';
import { ConversationSidebar } from '@/components/conversation-sidebar';
import { agentName, installationName } from '@/lib/names';
export default function App() {
  const [link, setLink] = useState(() => {
    const query = new URLSearchParams(location.search);
    return query.has('installation') || query.has('chat') || query.has('key') ? query : null;
  });
  const [linkReady, setLinkReady] = useState(false);
  const [linkError, setLinkError] = useState('');
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const resize = () => {
      document.documentElement.style.setProperty('--app-height', `${viewport.height}px`);
      document.documentElement.style.setProperty('--app-top', `${viewport.offsetTop}px`);
    };
    resize(); viewport.addEventListener('resize', resize); viewport.addEventListener('scroll', resize);
    window.addEventListener('resize', resize); document.addEventListener('focusin', resize);
    return () => { viewport.removeEventListener('resize', resize); viewport.removeEventListener('scroll', resize); window.removeEventListener('resize', resize); document.removeEventListener('focusin', resize); };
  }, []);
  const [readingFiles, setReadingFiles] = useState(false);
  const [files, setFiles] = useState<AttachmentFile[]>([]);
  const [deliveryReady, setDeliveryReady] = useState(false);

  const [sources, setSources] = useState<SourceStatus[]>([]);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [avatars, setAvatars] = useState<string[]>([]);
  const [sidebarConnection, setSidebarConnection] = useState('Connecting…');
  const [sidebarRetry, setSidebarRetry] = useState(0);
  const [me, setMe] = useState<CurrentUser | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  useEffect(() => {
    void fetch('/api/me', { credentials: 'same-origin' })
      .then(async response => {
        if (response.status === 401) { setSessionExpired(true); return; }
        if (response.ok) setMe(await response.json() as CurrentUser);
      })
      .catch(() => {});
  }, [sidebarRetry]);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = Number(localStorage.getItem('dispatch-web:sidebar-width'));
    return Number.isFinite(saved) && saved >= 220 ? saved : Math.round(Math.min(328,Math.max(270,innerWidth*.23)));
  });
  const [viewportWidth, setViewportWidth] = useState(innerWidth);
  const resizeWidth = (width: number) => {
    const value = Math.max(220, Math.min(width, innerWidth - 360));
    setSidebarWidth(value); localStorage.setItem('dispatch-web:sidebar-width', String(value));
  };
  useEffect(() => { const resize = () => setViewportWidth(innerWidth); addEventListener('resize', resize); return () => removeEventListener('resize', resize); }, []);
  const [chats, setChats] = useState<Chat[]>([]);
  const [agent, setAgent] = useState('');
  const [selected, setSelected] = useState<string | null>(() => link ? null : localStorage.getItem('dispatch-web:selected') ?? localStorage.getItem('agent-chat:selected'));
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [connection, setConnection] = useState('Connecting…');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem('dispatch-web:pending') ?? sessionStorage.getItem('agent-chat:pending') ?? 'null')?.text ?? ''; } catch { return ''; }
  });
  const [reviewDelivery, setReviewDelivery] = useState(false);
  const [checking, setChecking] = useState(false);
  const [admission, setAdmission] = useState<InputReceipt | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopNotice, setStopNotice] = useState<{id: string; text: string} | null>(null);
  const [pending, setPending] = useState<Pending | null>(() => {
    try { return JSON.parse(sessionStorage.getItem('dispatch-web:pending') ?? sessionStorage.getItem('agent-chat:pending') ?? 'null'); } catch { return null; }
  });
  useEffect(() => { void loadDelivery().then(value => {if(value){setDraft(value.text);setFiles(value.attachments);setPending(value.pending);if(value.pending)setSelected(value.pending.chatId);}setDeliveryReady(true);}).catch(() => setError('Local draft storage unavailable. Sending is disabled to preserve recovery.')); }, []);
  useEffect(() => { if(deliveryReady) void saveDelivery({text:draft, attachments:files, pending}).catch(() => {setDeliveryReady(false);setError('Cannot retain draft/files locally. Free browser storage before sending.');}); }, [draft, files, pending, deliveryReady]);
  useEffect(() => {
    if (!deliveryReady) return;
    // The outbox owns selection until reconciled. Do not create a linked chat
    // when clearing a receipt or substitute the link target for the pending ID.
    if (pending) {
      setSelected(pending.chatId);
      if (link) { history.replaceState(null, '', location.pathname); setLink(null); setLinkError(''); }
      return;
    }
    if (!link) return;
    let active = true;
    setLinkReady(false); setLinkError('');
    if (link.has('key') && (link.has('chat') || !link.get('title') || !link.get('key'))) {
      setLinkError('Invalid keyed conversation link.'); setLinkReady(true); return;
    }
    const request = link.has('key')
      ? api<Chat>('/api/chat-link', { installation: link.get('installation') ?? undefined, key: link.get('key'), title: link.get('title') })
      : api<Chat>(`/api/chat-link?${link}`);
    void request.then(chat => {
      if (!active) return;
      setSelected(chat.id);
      setLinkReady(true);
    }).catch(failure => { if (active) { setLinkError(`Conversation link unavailable. ${(failure as Error).message}`); setLinkReady(true); } });
    return () => { active = false; };
  }, [link, deliveryReady, pending]);
  async function selectFiles(list: FileList | null) {
    if (!list) return;
    setReadingFiles(true);
    try {
      const added = await Promise.all(Array.from(list).map(file => new Promise<AttachmentFile>((resolve,reject) => {const reader=new FileReader();reader.onload=()=>resolve({name:file.name,mimeType:file.type,data:String(reader.result).split(',')[1]});reader.onerror=()=>reject(new Error(`Cannot read ${file.name}`));reader.readAsDataURL(file);})));setFiles(current=>{const attachments=[...current,...added];void saveDelivery({text:draft,attachments,pending}).catch(()=>setDeliveryReady(false));return attachments;});
    } catch(failure){setError((failure as Error).message);}
    setReadingFiles(false);

  }
  const [reveal,setReveal] = useState(0);
  const [panel,setPanel] = useState<'new' | 'schedules' | ScheduleKey>();
  const [inspect,setInspect] = useState<boolean>();
  const [focus,setFocus] = useState<{section:InspectorView; turnId?:string; revision:number}>({section:'Tools',revision:0});
  function showInspector(section:InspectorView='Tools',turnId?:string) {
    setFocus(prev=>({section,turnId,revision:prev.revision+1}));
    setInspect(true);
  }
  const [navigation, setNavigation] = useState(false);
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 760px)').matches);
  const sidebar = useRef<HTMLElement>(null);
  useEffect(() => {
    const media = matchMedia('(max-width: 760px)');
    const change = () => { setNarrow(media.matches); setNavigation(false); };
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  useEffect(() => {
    if (!navigation || !narrow) return;
    const before = document.activeElement as HTMLElement;
    const controls = () => [...sidebar.current!.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, select')];
    controls()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setNavigation(false); }
      if (event.key === 'Tab') {
        const items = controls(), first = items[0], last = items.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); if (sidebar.current?.contains(document.activeElement)) before?.focus(); };
  }, [navigation, narrow]);
  const [ready, setReady] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const returnFocus = useRef(false);
  const [sendCompleted, setSendCompleted] = useState(0);
  useEffect(() => {
    const cancel = () => { returnFocus.current = false; };
    const moved = (event: FocusEvent) => {
      if (event.target !== composer.current && event.target !== document.body) cancel();
    };
    // Disabling the textarea may move focus to BODY. An intentional click, tab
    // to another control, or leaving the window instead relinquishes our intent.
    document.addEventListener('pointerdown', cancel, true);
    document.addEventListener('focusin', moved, true);
    window.addEventListener('blur', cancel);
    return () => {
      document.removeEventListener('pointerdown', cancel, true);
      document.removeEventListener('focusin', moved, true);
      window.removeEventListener('blur', cancel);
    };
  }, []);
  useEffect(() => {
    if (sending) return;
    const restore = returnFocus.current;
    returnFocus.current = false;
    if (restore && !pending && document.hasFocus() &&
      (document.activeElement === document.body || document.activeElement === composer.current)) {
      composer.current?.focus();
    }
  }, [sending, pending, sendCompleted]);
  const refresh = () => setSidebarRetry(value => value + 1);
  // A new conversation needs an agent that permits creation. Selecting a restricted
  // agent's chat sets `agent`; replace it (drafts/files untouched) once composing anew.
  useEffect(() => {
    if (selected || link || agents.some(item => item.id === agent && item.capabilities?.create !== false)) return;
    const eligible = agents.find(item => item.capabilities?.create !== false)?.id;
    if (eligible) setAgent(eligible);
  }, [selected, link, agents, agent]);
  useEffect(() => {
    const events = new EventSource('/api/sidebar/events');
    events.addEventListener('snapshot', event => {
      const value = JSON.parse((event as MessageEvent).data) as SidebarSnapshot;
      setSources(value.sources); setAgents(value.agents); setChats(value.chats); setAvatars(value.avatars ?? []);
      setReady(true); setSidebarConnection('Live');
      setAgent(current => value.agents.some(agent => agent.id === current) ? current : value.agents.find(agent => agent.capabilities?.create !== false)?.id ?? '');
    });
    // Keep last known activity; the stale flag renders it as unconfirmed.
    const disconnected = () => setSidebarConnection('Reconnecting…');
    events.addEventListener('failure', disconnected); events.onerror = disconnected;
    return () => events.close();
  }, [sidebarRetry]);
  const outboxLocked = useEffectEvent(() => !!pending || sending);
  useEffect(() => {
    if (!selected) { if (link) { setSnapshot(null); setConnection(''); return; } localStorage.removeItem('dispatch-web:selected'); localStorage.removeItem('agent-chat:selected'); setSnapshot(null); setConnection(''); return; }
    localStorage.setItem('dispatch-web:selected', selected); setSnapshot(null); setConnection('Connecting…');
    let active = true;
    const events = new EventSource(`${route(selected)}/events`);
    events.addEventListener('snapshot', event => {
      if (!active) return;
      const value = JSON.parse((event as MessageEvent).data) as Snapshot;
      setSnapshot(value); setAgent(value.chat.agent); setConnection('Connected');
    });
    events.addEventListener('failure', () => { if (active) setConnection('Observation interrupted. Reconnecting…'); });
    events.onerror = () => { if (active) setConnection('Disconnected. Reconnecting to saved history…'); };
    // A missing saved selection is actionable; EventSource does not expose HTTP errors.
    void api<Snapshot>(route(selected)).catch(failure => {
      if (!active) return;
      if (failure instanceof ApiError && failure.status === 401) { setSessionExpired(true); return; }
      if (failure instanceof ApiError && (failure.status === 403 || failure.status === 404) && !link && !outboxLocked()) {
        localStorage.removeItem('dispatch-web:selected');
        localStorage.removeItem('agent-chat:selected');
        setSelected(null);
        return;
      }
      setError((failure as Error).message);
    });
    return () => { active = false; events.close(); };
  }, [selected, link, sidebarRetry]);
  async function clearDelivery() {
    await saveDelivery({text:'',attachments:[],pending:null});
    sessionStorage.removeItem('dispatch-web:pending'); sessionStorage.removeItem('agent-chat:pending');
    setPending(null); setDraft(''); setFiles([]); setReviewDelivery(false);
  }
  async function checkReceipt() {
    if (!pending || !canCheck) return;
    setChecking(true); setError('');
    try {
      const {chatId, requestId} = pending;
      const receipt = await api<InputReceipt | null>(`${route(chatId)}/receipt`, {requestId});
      if (!receipt) throw new Error('No receipt visible. Check with the original owner before retrying.');
      if (receipt.chatId !== chatId || receipt.requestId !== requestId || !Number.isSafeInteger(receipt.submissionId) ||
          receipt.submissionId < 1 || !['queued', 'placed', 'done', 'unanswered'].includes(receipt.status))
        throw new Error('Cannot verify the input receipt.');
      await clearDelivery();
      setAdmission(receipt);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) setSessionExpired(true);
      setError((failure as Error).message);
    } finally { setChecking(false); }
  }
  async function deliver(value: Pending) {
    // Existing pending state is already uncertain. Never discard its identity on
    // a later ownership/validation rejection: an earlier owner may have admitted.
    const previouslyUncertain = pending?.requestId === value.requestId;
    setSending(true); setError(''); setAdmission(null);
    try {
      await saveDelivery({text:value.draftText ?? value.text,attachments:value.attachments ?? [],pending:value});
      const receipt = await api<{ submissionId: number }>(`${route(value.chatId)}/messages`, { text: value.text, requestId: value.requestId, attachments:value.attachments ?? [] });
      if (!Number.isSafeInteger(receipt?.submissionId) || receipt.submissionId < 1) throw new Error('Invalid admission receipt.');
      await clearDelivery(); setStopNotice(null);
    } catch (failure) {
      if (isDefiniteRejection(failure, previouslyUncertain)) {
        await saveDelivery({text:value.draftText ?? value.text,attachments:value.attachments ?? [],pending:null});
        sessionStorage.removeItem('dispatch-web:pending'); sessionStorage.removeItem('agent-chat:pending');
        setPending(null); setDraft(value.draftText ?? value.text); setFiles(value.attachments ?? []);
        setError(`${failure.message} Message was not admitted. Edit it or choose another conversation.`);
      } else {
        setPending(value);
        if (failure instanceof ApiError && failure.status === 401) setSessionExpired(true);
        setError((failure as Error).message);
      }
    }
    finally { setSending(false); }
  }
  async function send() {
    if (pending || readingFiles || (!draft.trim() && !files.length) || !canSend) return;
    returnFocus.current = document.activeElement === composer.current;
    setSending(true); setError('');
    try {
      const requestId = crypto.randomUUID();
      let id = selected;
      if (!id) {
        const chat = await api<Chat>('/api/chats', { agent, key: crypto.randomUUID() });
        id = chat.id; setSelected(id); setChats(current => [chat, ...current]);
      }
      const chatId = id;
      const submit = async () => {
        let text = draft;
        if (link?.has('key')) {
          const current = await api<Snapshot>(route(chatId));
          if (!current.messages.some(message => message.provenance === 'user'))
            text = `About this item: ${link.get('title')}\n${link.get('context') ?? ''}\n\n${draft}`;
        }
        await deliver({ chatId, text, draftText: draft, requestId, attachments: files });
      };
      // Serialize native first-message observation/admission across this origin's tabs.
      // The retained payload, not this composition step, is used for uncertain retries.
      if (link?.has('key')) await navigator.locks.request(`dispatch-web:first-message:${chatId}`, submit);
      else await submit();
    } catch (failure) { setError((failure as Error).message); }
    finally { setSending(false); setSendCompleted(value => value + 1); }
  }
  async function stop() {
    if (!selected || !showStop || !canAct || performance.now() - stopShownAt.current < 500) return;
    setStopping(true); setError('');
    try { await api(`${route(selected)}/stop`, {}); setStopNotice({id: selected, text: "Stop accepted for this conversation’s work."}); }
    catch (failure) { setError((failure as Error).message); }
    finally { setStopping(false); }
  }
  function follow(id: string) {
    if (pending || sending) return;
    setReveal(n => n+1);
    choose(id);
  }
  function choose(id: string | null) {
    if (pending || sending) return;
    setPanel(undefined); setAdmission(null);
    if (!dock || !id) setInspect(false);
    if (id !== selected) setFocus({section:'Tools',revision:0});
    if (id !== selected) setSnapshot(null);
    history.replaceState(null, '', location.pathname); setLink(null); setLinkError(''); setSelected(id); setError(''); setNavigation(false); composer.current?.focus(); }
  const listedChat = chats.find(chat => chat.id === selected);
  const selectedChat = snapshot?.chat ?? listedChat;
  const canCreate = (selectedChat ?? agents.find(item => item.id === agent))?.capabilities?.create !== false;
  // New conversation depends on the agent catalog, not on the selected conversation.
  const anyCreate = agents.some(item => item.capabilities?.create !== false);
  const viewer = ready && !anyCreate;
  const locked = sending || !!pending;
  const account = me?.userId ?? me?.handle ?? (me?.authMode === 'none' ? 'local' : undefined);
  const dock = !narrow && viewportWidth - sidebarWidth >= 790;
  const visibleInspector = !!(snapshot && (inspect ?? (dock && viewer)));
  useEffect(() => {
    if(!visibleInspector || !dock || panel) return;
    function escape(e:KeyboardEvent) {
      if(e.key==='Escape' && !e.defaultPrevented && !(e.target instanceof HTMLInputElement) && !document.querySelector('dialog[open]')) setInspect(false);
    }
    document.addEventListener('keydown',escape);
    return ()=>document.removeEventListener('keydown',escape);
  },[visibleInspector,dock,panel]);
  const scheduleId = listedChat?.scheduleId ?? selectedChat?.scheduleId;
  function openPanel(value: NonNullable<typeof panel>) {
    setNavigation(false);
    setPanel(value);
  }
  useEffect(() => {
    if (viewer && !selected && !link && !locked && deliveryReady) {
      const latest = chats.find(c => !c.parentId);
      if (latest) setSelected(latest.id);
    }
  },[viewer,selected,link,locked,deliveryReady,chats]);
  const chatAgent = selectedChat?.agent ?? agent;
  const parentId = selectedChat?.parentId;
  const parent = parentId ? chats.find(chat => chat.id === parentId) : undefined;
  // Older adapters only send the sentence; every such sentence means sending here is unavailable.
  const readOnly = snapshot?.readOnly ?? (parentId ? 'worker' : undefined) ?? (viewer || selectedChat?.addressable === false ? 'owner' : undefined) ?? (snapshot?.readOnlyReason ? 'owner' : undefined);
  const canAttach = (selectedChat ?? agents.find(item => item.id === agent))?.capabilities?.attachments !== false;
  const linkBlocked = !!link && (!linkReady || !!linkError);
  const suspended = snapshot?.chat.activity === 'suspended';
  const busy = !!snapshot && (suspended || snapshot.running || snapshot.background || snapshot.queued > 0 || snapshot.tools.length > 0);
  // A locked outbox is not an editable draft. Stop never consumes it.
  const showStop = busy && !readOnly && (!!pending || !(draft.trim() || files.length));
  // Stop appears where Send was tapped; a repeated tap meant for Send must not stop the work.
  const stopShownAt = useRef(0);
  useLayoutEffect(() => { if (showStop) stopShownAt.current = performance.now(); }, [showStop, selected]);
  // The sidebar and selected stream can observe a generated title in either order.
  const heading = listedChat?.nativeTitle ? listedChat : snapshot?.chat ?? listedChat;
  const title = heading ? displayTitle(heading) : link ? 'Linked conversation' : viewer ? 'Session history' : 'New conversation';

  // Before the first message, keyed item context is the conversation's content; afterwards the first message carries it.
  const itemContext = link?.has('key') && linkReady && !linkError && snapshot && !snapshot.messages.some(message => message.provenance === 'user') && !snapshot.partial && !snapshot.partialThinking ? link.get('context') : null;
  const activity = suspended ? 'Suspended · Sending may restart work across the service'
    : snapshot?.observation ?? (snapshot?.retry ? `Retry ${snapshot.retry.attempt} scheduled for ${new Date(snapshot.retry.at).toLocaleTimeString()}` : snapshot?.tools.length ? `Using ${snapshot.tools.join(', ')}` : snapshot?.background ? 'Working…' : snapshot?.running ? 'Replying…' : snapshot?.queued ? 'Input pending' : '');
  const stale = ready && sidebarConnection !== 'Live';
  const lastTurn = snapshot?.turns?.at(-1);
  // Stopped/unanswered outcomes stay visible when idle; completion needs no status.
  const outcome = lastTurn?.status === 'unanswered' ? lastTurn.reason === 'aborted' ? 'Stopped · this turn was not completed' : `Not answered (${lastTurn.reason})` : '';
  const status = readingFiles ? 'Reading files…' : busy ? `${activity}${stopNotice?.id === selected ? ' · Stop requested' : ''}${snapshot?.queued ? ` · ${snapshot.queued} pending` : ''}` : outcome;
  const failure = error || snapshot?.error;
  const fieldLocked = locked || !deliveryReady || linkBlocked || sessionExpired || (!!selected && !snapshot);
  const disconnected = stale || !!(selected && snapshot && connection !== 'Connected');
  const target = !!selected && selected === snapshot?.chat.id && (!pending || pending.chatId === selected);
  const available = deliveryReady && !sessionExpired && !sending && !stopping;
  const writable = available && ready && !disconnected && !linkBlocked && !readOnly;
  const canAct = writable && target;
  const canSend = writable && (selected ? target : canCreate);
  const canCheck = available && !checking && !!me?.inputReceipts && !!pending && pending.chatId === selected;
  const canRetry = canAct && !!me && !!pending && !checking && !readingFiles &&
    (!pending.attachments?.length || (canAttach && pending.attachments.every(file => file.mimeType !== 'audio/mp4' || me.dictationAudio)));
  const name = me?.name || me?.handle || me?.userId;
  const portrait = (id:string) => <span className="duo-portrait"><Avatar identity={id} available={avatars}/></span>;
  function edit(text:string) {
    setDraft(text);
    void saveDelivery({text,attachments:files,pending}).catch(()=>setDeliveryReady(false));
  }
  const questions = listedChat?.questions ?? selectedChat?.questions;
  return <div className="app-shell duo">
    {navigation && <button className="nav-scrim" aria-label="Close conversation navigation" onClick={() => setNavigation(false)}/>}
    <aside style={narrow ? undefined : { width: Math.max(220, Math.min(sidebarWidth, viewportWidth - 360)) }} ref={sidebar} inert={narrow && !navigation} className={navigation ? 'sidebar duo-history open' : 'sidebar duo-history'} aria-label="Conversations">
      <div className="sidebar-heading"><Brand/>
        {ready && anyCreate && !linkBlocked && <Button variant="ghost" size="icon-sm" aria-label="New conversation" title="New conversation" disabled={sending || !!pending} onClick={() => openPanel('new')}><SquarePen/></Button>}
        <Button variant="ghost" size="icon-sm" className="mobile-only" aria-label="Close navigation" onClick={() => setNavigation(false)}><X/></Button></div>
      <ConversationSidebar key={account ?? 'loading'} account={account} chats={chats} keepOpen={pending?.chatId ?? (sending || draft.trim() || files.length ? selected : null)} selected={selected} avatars={avatars} ready={ready} renderAvatar={portrait} stale={stale} disabled={sending || !!pending} onChoose={choose} reveal={reveal}/>
      {me?.authenticated && <button className="duo-schedules" onClick={() => openPanel('schedules')}><CalendarDays/>Schedules<ChevronRight/></button>}
      <div className="sidebar-footer">
        <div className="duo-profile">
          {me?.authenticated && <><Avatar user identity={account ?? ''} available={avatars}/><div className="duo-account" title={me.handle ?? me.userId}>{name}</div></>}
          <small role="status" data-stale={stale || !ready}>{sidebarConnection==='Live'?'Connected':sidebarConnection}</small>
          {me?.authenticated && me.canSignOut && <form method="post" action="/logout" onSubmit={() => { localStorage.removeItem('dispatch-web:selected'); localStorage.removeItem('agent-chat:selected'); sessionStorage.removeItem('dispatch-web:pending'); sessionStorage.removeItem('agent-chat:pending'); }}><Button variant="ghost" size="sm" type="submit">Sign out</Button></form>}
        </div>
        {sidebarConnection !== 'Live' && <button onClick={refresh}>Reconnect</button>}
        {sources.flatMap(source=>source.issues.map((issue,index)=><p key={source.id+':'+index} role="status">{source.label}: {issue}</p>))}
      </div>
    </aside>
    {!narrow && <div className="sidebar-resizer" role="separator" aria-label="Resize conversation sidebar" aria-orientation="vertical" aria-valuemin={220} aria-valuemax={Math.max(220, viewportWidth - 360)} aria-valuenow={Math.max(220, Math.min(sidebarWidth, viewportWidth - 360))} tabIndex={0}
      onKeyDown={event => { if (['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) { event.preventDefault(); resizeWidth(event.key === 'Home' ? 220 : event.key === 'End' ? innerWidth - 360 : Math.min(sidebarWidth, innerWidth - 360) + (event.key === 'ArrowLeft' ? -20 : 20)); } }}
      onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeWidth(event.clientX); }}
      onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)}/>}
    <main inert={narrow && navigation}>
      <Header chat={heading && {...heading,activity:snapshot?.chat.activity ?? heading.activity,scheduleId}} compact={narrow} title={title}
        agent={selected ? chatAgent : undefined} navigation={navigation} history={()=>setNavigation(true)}
        schedules={()=>{if(heading && scheduleId)openPanel({agent:heading.agent,id:scheduleId});}}
        showing={visibleInspector} toggle={snapshot?()=>visibleInspector?setInspect(false):showInspector():undefined}/>
      {disconnected && <div className="duo-connection" role="status">Connection lost · Reconnecting…
        <button onClick={refresh}>Reconnect</button></div>}
      <Conversation key={selected ?? 'new'} className="conversation" aria-label="Message history" aria-busy={snapshot?.running ?? false}>
        <ConversationContent className="message-list">
          {itemContext && <ItemContext title={link!.get('title') ?? ''} context={itemContext}/>}
          {!selected && !link && ready && anyCreate ? <div className="duo-greeting">
            {portrait(agent)}<h2>Message {agentName(agent)}</h2>
            <button className="review-link" disabled={locked} onClick={()=>openPanel('new')}>Choose agent<ChevronRight/></button>
            <p>{agents.find(item=>item.id===agent)?.description}</p>
          </div> : (!selected && !link || snapshot && !snapshot.messages.length && !questions?.length && !snapshot.partial && !snapshot.partialThinking && !itemContext) &&
            <ConversationEmptyState title={viewer ? "No messages to display" : 'Message '+(agentName(chatAgent)||'an agent')} description=""/>}
          {link && !linkReady && <p className="empty-loading">Opening linked conversation…</p>}
          {selected && !snapshot && <p className="empty-loading">{connection}</p>}
          {snapshot && <>
            {snapshot.messages.length>0 && Date.parse(snapshot.chat.createdAt)>0 &&
              <div className="duo-date" title={localTime(snapshot.chat.createdAt,true)}>{new Date(snapshot.chat.createdAt).toLocaleDateString(undefined,{weekday:'long',month:'short',day:'numeric'})}</div>}
            <Transcript scrolled chat={snapshot.chat} rows={timeline(snapshot, questions)} chats={chats} choose={follow}
              useRecommendation={readOnly || fieldLocked ? undefined : text=>{
                edit([draft,text].filter(Boolean).join(' '));composer.current?.focus();
              }}
              portrait={portrait} disabled={locked} turns={snapshot.turns} inspect={showInspector}/>
            {(snapshot.partial || snapshot.partialThinking) && <div className="duo-answer duo-stream">
              {portrait(chatAgent)}<div className="duo-body"><strong className="duo-author">{agentName(chatAgent)}</strong>
                {snapshot.partial && <MessageResponse>{snapshot.partial}</MessageResponse>}
                {snapshot.partialThinking && <Activity steps={[{id:'partial',text:'',role:'assistant',provenance:'agent',thinking:snapshot.partialThinking}]} calls={[]} inspect={showInspector}/>}
              </div>
            </div>}
          </>}
        </ConversationContent>
        <ConversationScrollButton aria-label="Scroll to latest message"/>
      </Conversation>
      <div className="composer-region">
        {!!snapshot?.toolCalls?.some(call => call.name === 'request_status') && <details className="request-activity"><summary>Request details</summary><ToolTrace calls={snapshot.toolCalls.filter(call => call.name === 'request_status')}/></details>}
        {status && <div className="activity" role="status">{busy && !suspended && !readOnly && <i className="dot working"/>}{status}</div>}
        {sessionExpired ? <div className="error-banner" role="alert"><p>Your session expired. Sign in to continue; your local draft is preserved.</p><a href={`/login?${new URLSearchParams({ returnTo: location.pathname + location.search })}`}>Sign in</a></div>
          : pending ? <div className="notice-banner review-line" role="status">
              <div className="w-full"><p>Delivery uncertain. {failure || 'Text and files preserved.'}</p></div>
              {!ready && <Button type="button" variant="outline" size="sm" onClick={refresh}>Reconnect</Button>}
              {me?.inputReceipts && <Button type="button" variant="outline" size="sm" disabled={!canCheck} onClick={()=>void checkReceipt()}>
                {checking ? 'Checking…' : 'Check receipt'}</Button>}
              <Button type="button" variant="outline" size="sm" disabled={!deliveryReady || checking || sending} onClick={()=>setReviewDelivery(true)}>Review</Button>
            </div>
          : failure ? <div className="error-banner" role="alert"><p>{failure}</p>{!ready && <Button variant="outline" size="sm" onClick={() => { setError(''); void refresh(); }}>Reconnect</Button>}{error && <Button variant="ghost" size="icon-sm" aria-label="Dismiss error" onClick={() => setError('')}><X/></Button>}</div>
          : admission && admission.chatId === selected ? <div className="notice-banner" role="status">
              <p>Input {admission.submissionId} admitted · {admission.status} at lookup. Nothing resent.</p>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Dismiss receipt" onClick={()=>setAdmission(null)}><X/></Button>
            </div>
          : linkError ? <div className="error-banner" role="alert"><p>{linkError}</p><Button variant="outline" size="sm" onClick={() => setLink(new URLSearchParams(link!))}>Retry link</Button></div> : null}
        {readOnly ? <div className="duo-locked" role="status">
          <LockKeyhole size={16}/><p>{readOnly==='worker' && parent?.addressable===false?'Worker conversation run by a task.':snapshot?.readOnlyReason ?? 'Read-only conversation.'}</p>
          {parent && <button disabled={locked} onClick={()=>follow(parent.id)}>Open parent</button>}
        </div> : <Composer field={composer} agent={agentName(chatAgent)||'agent'} text={draft} files={files} setText={edit}
          attach={selectFiles} remove={i=>setFiles(current=>current.filter((_,n)=>n!==i))}
          busy={busy} suspended={suspended} pending={!!pending} sending={sending} stopping={stopping} stopDisabled={!canAct} locked={fieldLocked}
          attachDisabled={!canAttach || readingFiles} sendDisabled={!canSend || readingFiles}
          stop={()=>void stop()} send={()=>void send()}
          microphone={!fieldLocked && <Dictation key={selected??agent} insert={text=>{edit(text);composer.current?.focus();}} error={setError}/>}/>}
      </div>
    </main>
    {visibleInspector && snapshot && <InspectPanel dock={dock} close={()=>setInspect(false)}>
      <Inspector key={JSON.stringify([snapshot.chat.id,focus.revision])} snapshot={snapshot} chat={snapshot.chat} chats={chats}
        initialView={focus.section} initialTurn={focus.turnId} renderNotes={items=><Notes items={items}/>}
        onChoose={follow} disabled={locked}/>
    </InspectPanel>}
    {reviewDelivery && pending && <DeliveryReview key={`${pending.requestId}:${canRetry}`} pending={pending} canRetry={canRetry} close={()=>setReviewDelivery(false)}
      retry={()=>{ if (canRetry) { setReviewDelivery(false); void deliver(pending); } }}/>}
    {panel && <ReviewDialog title={panel==='new'?'New conversation':'Schedules'} close={()=>setPanel(undefined)}>
      {panel==='new'?<div className="review-scroll">
        {agents.filter(item=>item.capabilities?.create!==false).map(item=><button key={item.id} className="review-row" disabled={locked}
          onClick={()=>{setAgent(item.id);choose(null);requestAnimationFrame(()=>composer.current?.focus());}}>
          {portrait(item.id)}<span><strong>{agentName(item.id)} · {installationName(item.id)}</strong><small>{item.description}</small></span><ChevronRight/>
        </button>)}
      </div>:<Schedules initial={panel==='schedules'?undefined:panel} chats={chats} avatars={avatars} onChoose={follow} disabled={locked}/>}
    </ReviewDialog>}
  </div>;
}

function DeliveryReview({pending, canRetry, close, retry}: {
  pending: Pending; canRetry: boolean; close(): void; retry(): void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return <ReviewDialog title="Review uncertain delivery" close={close}>
    <div className="review-scroll schedule-detail">
      <p>{pending.chatId} · Request {pending.requestId}</p>
      {pending.text && <pre>{pending.text}</pre>}
      {pending.attachments?.map((file, i)=><p key={i}>{file.name}</p>)}
      <p className="my-4">A missing receipt doesn’t rule out admission. Retry can send this input or restart work across the service.</p>
      {canRetry ? <label>
        <input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>{' '}
        I checked prior effects with the original owner and authorize execution.
      </label> : <p role="status">Retry unavailable. Check connection, access and file support.</p>}
      <div className="review-line mt-4">
        <Button type="button" variant="outline" onClick={close}>Cancel</Button>
        <Button type="button" disabled={!canRetry || !confirmed} onClick={retry}>Retry and resume</Button>
      </div>
    </div>
  </ReviewDialog>;
}
