import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import type { Chat, Snapshot } from '@/lib/contracts';
import { api } from '@/lib/api';
import { agentName } from '@/lib/names';
import { active, chatPath, dateKey, displayTitle, localTime, needsInput } from '@/lib/review';
import { Button } from './ui/button';
import type { OpenChat } from './review';

function excerpt(snapshot: Snapshot) {
  if (snapshot.running || snapshot.background || snapshot.queued) return 'In progress';
  if (snapshot.error) return 'Session reported an error';
  if (snapshot.turns?.at(-1)?.status === 'unanswered') return 'Not answered';
  const message = snapshot.messages.findLast(m => m.provenance !== 'runtime' &&
    !(m.role === 'user' && m.provenance === 'agent' && m.text.startsWith('Reply from agent instance ')));
  if (!message || message.role !== 'assistant' || message.error || message.commentary || !message.text.trim()) return 'No final report recorded';
  const text = message.text.replace(/\s+/g,' ').trim();
  return text.length > 260 ? text.slice(0,260)+'…' : text;
}

function Report({chat,onChoose,disabled}: {chat:Chat; onChoose:OpenChat; disabled:boolean}) {
  const [report,setReport] = useState('');
  const status = needsInput(chat) ? 'Needs input' : active(chat) ? 'In progress' : '';
  useEffect(() => {
    if (status) return;
    const abort = new AbortController();
    setReport('');
    void api<Snapshot>(chatPath(chat.id),undefined,abort.signal).then(snapshot => {
      if (!abort.signal.aborted) setReport(excerpt(snapshot));
    }).catch(() => { if (!abort.signal.aborted) setReport('Report unavailable'); });
    return () => abort.abort();
  },[chat.id,status]);
  return <button className="review-row report" disabled={disabled} onClick={() => onChoose(chat.id)}>
    <span><strong>{displayTitle(chat)}</strong><small>{agentName(chat.agent)} · {localTime(chat.createdAt,true)}</small>
      <span>{status || report || 'Reading report…'}</span></span><ChevronRight/></button>;
}

export function DailyRecap({chats,onChoose,disabled}: {chats:Chat[]; onChoose:OpenChat; disabled:boolean}) {
  const [day,setDay] = useState(dateKey(new Date()));
  const [agent,setAgent] = useState('');
  const [page,setPage] = useState(0);
  const [refresh,setRefresh] = useState(0);
  const agents = useMemo(() => [...new Set(chats.map(c => c.agent))].sort(),[chats]);
  const groups = useMemo(() => {
    const groups = new Map<string,Chat[]>();
    const matches = chats.filter(c => !c.parentId && (!agent || c.agent === agent) && c.createdAt &&
      dateKey(new Date(c.createdAt)) === day).sort((a,b) => Date.parse(b.createdAt)-Date.parse(a.createdAt));
    for (const c of matches) {
      const key = c.scheduleId && !active(c) && !needsInput(c) ? JSON.stringify([c.agent,c.scheduleId]) : c.id;
      if (!groups.has(key)) groups.set(key,[]);
      groups.get(key)!.push(c);
    }
    return [...groups.values()].sort(([a],[b]) => Number(active(a) || needsInput(a))-Number(active(b) || needsInput(b)));
  },[day,agent,chats]);
  const size = 8;
  const offset = Math.min(page,Math.max(0,Math.ceil(groups.length/size)-1))*size;
  return <div className="review-scroll">
    <div className="review-line recap-fields">
      <input type="date" aria-label="Day" value={day} onChange={e => {setDay(e.target.value);setPage(0);}}/>
      <select aria-label="Filter by agent" value={agent} onChange={e => {setAgent(e.target.value);setPage(0);}}>
        <option value="">All agents</option>{agents.map(a => <option key={a} value={a}>{a}</option>)}</select>
      <Button variant="ghost" size="icon-sm" aria-label="Refresh recap" onClick={() => setRefresh(x => x+1)}><RefreshCw/></Button>
    </div>
    <p className="review-muted">Latest reports from sessions started on this date · Local time</p>
    {!groups.length && <p>No sessions for this selection.</p>}
    {groups.slice(offset,offset+size).map(([chat,...older]) => <div key={chat.id+':'+refresh}>
      <Report chat={chat} onChoose={onChoose} disabled={disabled}/>
      {!!older.length && <details><summary>{older.length} earlier {older.length === 1 ? 'run' : 'runs'}</summary>
        {older.map(item => <button key={item.id} disabled={disabled} className="review-link" onClick={() => onChoose(item.id)}>{localTime(item.createdAt,true)}<ChevronRight/></button>)}</details>}
    </div>)}
    {groups.length > size && <div className="review-line">
      <Button variant="outline" disabled={!offset} onClick={() => setPage(offset/size-1)}>Previous</Button>
      {offset+1}–{Math.min(groups.length,offset+size)} of {groups.length}
      <Button variant="outline" disabled={offset+size>=groups.length} onClick={() => setPage(offset/size+1)}>Next</Button></div>}
  </div>;
}
