import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Check, ChevronRight, Copy, Search, Share, X } from 'lucide-react';
import type { Chat, InboxQuestion, Snapshot } from '@/lib/contracts';
import { agentName } from '@/lib/names';
import { agentLink, destination, displayTitle, incoming, localTime } from '@/lib/review';
import { Button } from './ui/button';
import { ToolTrace } from './tool-trace';
import { MessageResponse } from './ai-elements/message';

export type OpenChat = (id: string) => void;

export function ReviewDialog({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} aria-label={title} className="review-dialog" onCancel={close}
    onClick={e => { if (e.target === e.currentTarget) close(); }}>
    <div className="review-frame">
      <div className="review-head"><h2>{title}</h2>
        <Button variant="ghost" size="icon-sm" aria-label={'Close ' + title} onClick={close}><X/></Button>
      </div>
      {children}
    </div>
  </dialog>;
}

export function MessageFooter({text, at}: {text: string; at?: number}) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), 2400);
    return () => clearTimeout(timer);
  }, [status]);
  async function act(share: boolean) {
    try {
      if (share) await navigator.share({text});
      else { await navigator.clipboard.writeText(text); setStatus('Copied'); }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') setStatus(share ? 'Sharing unavailable' : 'Select the text to copy');
    }
  }
  return <div className="message-footer">
    {text && typeof navigator.share === 'function' && <Button size="icon-sm" variant="ghost" aria-label="Share message" title="Share message" onClick={() => act(true)}><Share/></Button>}
    {text && <Button size="icon-sm" variant="ghost" aria-label="Copy message" title="Copy message" onClick={() => act(false)}>{status === 'Copied' ? <Check/> : <Copy/>}</Button>}
    <span role="status">{status}</span>
    {at != null && <time title={localTime(at,true)}>{localTime(at)}</time>}
  </div>;
}

export function Questions({items}: {items?: InboxQuestion[]}) {
  if (!items?.length) return null;
  return <section className="questions" aria-label="Open questions">{items.map(item =>
    <div key={item.id}><strong>Needs input</strong><MessageResponse>{item.text}</MessageResponse>
      {item.recommendation && <details><summary>Recommendation</summary><MessageResponse>{item.recommendation}</MessageResponse></details>}
    </div>)}</section>;
}

type Context = {chat: Chat; chats: Chat[]; onChoose: OpenChat; disabled: boolean};

function PeerLink({peer, chat, chats, onChoose, disabled}: Context & {peer:string}) {
  const source = agentLink(chats, chat, peer);
  return source ? <button className="review-link" disabled={disabled} onClick={() => onChoose(source.id)}>
    {agentName(source.agent)} · {displayTitle(source)}<ChevronRight/></button> : <span>{peer}</span>;
}

export function MessageBody({message, ...context}: Context & {message: Snapshot['messages'][number]}) {
  const exchange = incoming(message, context.chat);
  if (!exchange) return <MessageResponse>{message.text}</MessageResponse>;
  return <div className="agent-exchange">
    <div>From <PeerLink peer={exchange.from} {...context}/></div>
    <MessageResponse>{exchange.body}</MessageResponse>
    <details><summary>Routing details</summary><p>{exchange.scope}</p><pre>{message.text.split('\n')[0]}</pre></details>
  </div>;
}

export type InspectorView = 'Tools' | 'Notes' | 'Run' | 'Errors';
export function Inspector({snapshot, initialView = 'Tools', initialTurn, renderNotes, ...context}: Context & {
  snapshot: Snapshot; initialView?: InspectorView; initialTurn?:string; renderNotes?(notes: Snapshot['messages']): ReactNode;
}) {
  const [section, setSection] = useState<string>(initialView === 'Errors' ? 'Tools' : initialView);
  const [errorsOnly, setErrorsOnly] = useState(initialView === 'Errors');
  const [query, setQuery] = useState('');
  const {chat, chats, onChoose, disabled} = context;
  const [turn, setTurn] = useState(initialTurn);
  const allCalls = snapshot.toolCalls ?? [];
  const calls = turn ? allCalls.filter(c => c.name !== 'request_status' && c.turnId === turn) : allCalls;
  const failed = calls.filter(c => c.status === 'failed').length;
  const notes = snapshot.messages.filter(m => m.thinking || m.commentary || m.provenance === 'runtime');
  const related = chats.filter(c => c.id === chat.parentId || c.parentId === chat.id);
  const artifacts = snapshot.messages.flatMap(m => m.artifacts ?? []);
  const term = query.toLowerCase().trim();
  const filtered = calls.filter(call => (!errorsOnly || call.status === 'failed') &&
    (!term || [call.name, call.status, call.callId, JSON.stringify(call.input)].some(v => v?.toLowerCase().includes(term))));
  const recipients = [...new Set(allCalls.map(c => destination(c,chat)).filter((x): x is string => !!x))];
  return <div className="inspector-body">
    <div className="review-tabs" role="group" aria-label="Inspector views">
      {['Tools','Notes','Run'].map(s => <button key={s} aria-pressed={section === s} onClick={() => setSection(s)}>{s}</button>)}
    </div>
    {section === 'Tools' && <>
      {turn && <div className="review-line"><span>Turn {turn}</span><button className="review-link" onClick={()=>setTurn(undefined)}>Show all turns</button></div>}
      <label className="history-search"><Search size={15}/><input type="search" aria-label="Search tools" placeholder="Search tools and inputs" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <div className="review-line"><span role="status">{filtered.length} of {calls.length} calls</span>
        <button className="error-toggle" aria-pressed={errorsOnly} onClick={() => setErrorsOnly(!errorsOnly)}>Errors only · {failed}</button></div>
      {filtered.length ? <ToolTrace calls={filtered}/> : <p className="review-muted">{calls.length ? 'No matching calls.' : 'No recorded tool calls.'}</p>}
    </>}
    {section === 'Notes' && <>
      {snapshot.partialThinking && <p>{snapshot.partialThinking}</p>}
      {renderNotes && notes.length ? renderNotes(notes) : notes.map(m => <details key={m.id}><summary>{m.provenance === 'runtime' ? 'Task input' : 'Agent notes'} · {localTime(m.at)}</summary>
        <pre>{[m.thinking,m.commentary,m.provenance === 'runtime' ? m.text : ''].filter(Boolean).join('\n')}</pre></details>)}
      {!notes.length && !snapshot.partialThinking && <p className="review-muted">No recorded notes.</p>}
    </>}
    {section === 'Run' && <>
      <dl className="review-facts">{[['Agent',chat.agent],['Source',chat.transport ?? chat.source],['Started',localTime(chat.createdAt,true)],
        ['Session',chat.session],['Conversation',chat.id],['State',snapshot.activity ?? chat.activity],['Last turn',snapshot.turns?.at(-1)?.status]].map(([k,v]) =>
        v && <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      {related.map(c => <button key={c.id} className="review-link" disabled={disabled} onClick={() => onChoose(c.id)}>
        {c.id === chat.parentId ? 'Parent' : 'Worker'} · {displayTitle(c)}<ArrowRight/></button>)}
      {recipients.map(p => <div key={p}>Sent to <PeerLink peer={p} {...context}/></div>)}
      {!!artifacts.length && <h3>Artifacts</h3>}
      {artifacts.map((a,i) => chat.capabilities?.artifacts === false ? <span key={i}>{a.name} · Download unavailable</span>
        : <a key={i} className="review-link" href={'/api/chats/'+encodeURIComponent(chat.id)+'/artifacts/'+encodeURIComponent(a.id)}>{a.name}</a>)}
    </>}
  </div>;
}
