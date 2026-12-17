import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronRight, RefreshCw } from 'lucide-react';
import type { ScheduleSummary } from '@dispatch/runner';
import { api, ApiError } from '@/lib/api';
import type { Chat } from '@/lib/contracts';
import { agentName } from '@/lib/names';
import { localTime, pretty } from '@/lib/review';
import { Avatar } from './avatar';
import { Button } from './ui/button';
import type { OpenChat } from './review';

export type ScheduleKey = Pick<ScheduleSummary,'agent'|'id'>;

export function cadence(cron: string) {
  const [m,h,d,month,week,...rest] = cron.trim().split(/\s+/);
  if (rest.length || d !== '*' || month !== '*' || !['*','1-5'].includes(week)) return cron;
  const days = week === '1-5' ? ' · Weekdays' : '';
  if (h === '*' && m === '*') return 'Every minute'+days;
  if (h === '*' && /^\*\/\d+$/.test(m)) return 'Every '+m.slice(2)+' minutes'+days;
  if (/^\d+$/.test(m) && /^\d+(,\d+)*$/.test(h))
    return h.split(',').map(hour => hour.padStart(2,'0')+':'+m.padStart(2,'0')).join(', ')+(days || ' · Daily');
  return cron;
}

type ScheduleReview = { chats: Chat[]; onChoose: OpenChat; disabled: boolean };

export function ScheduleDetails({row,chats,onChoose,disabled}: ScheduleReview & {row: ScheduleSummary}) {
  const {definition, last} = row;
  const [showHistory, setShowHistory] = useState(false);
  const history = chats.filter(chat => !chat.parentId && chat.agent === row.agent &&
    chat.scheduleId === row.id && chat.id !== last?.chatId)
    .sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const command = definition?.command;
  const assignment = row.kind === 'command' ? command && JSON.stringify(command,null,2) : definition?.input;
  return <div className="schedule-detail">
    <h3>{pretty(row.id)}</h3>
    <p className="review-muted">{agentName(row.agent)} · {row.status}</p>
    <dl className="review-facts">
      <div><dt>Schedule ID</dt><dd>{row.id}</dd></div>
      <div><dt>Frequency</dt><dd>{cadence(row.cron)}</dd></div>
      <div><dt>Time zone</dt><dd>{row.timezone}</dd></div>
      <div><dt>Cron</dt><dd><code>{row.cron}</code></dd></div>
      <div><dt>Next · local</dt><dd>{localTime(row.nextAt,true) || 'No next run'}</dd></div>
      <div><dt>Last · local</dt><dd>{last ? localTime(last.at,true)+' · '+last.status : 'No recorded run'}</dd></div>
      {definition?.missed && <div><dt>Missed runs</dt><dd>{definition.missed}</dd></div>}
      {definition?.endAt && <div><dt>Ends</dt><dd>{definition.endAt}</dd></div>}
      {definition?.conversation && <div><dt>Conversation</dt><dd>{definition.conversation}</dd></div>}
    </dl>
    {last?.chatId && <button className="review-link" disabled={disabled} onClick={() => onChoose(last.chatId!)}>Open last run<ArrowRight/></button>}
    {history.length > 0 && <details onToggle={event => setShowHistory(event.currentTarget.open)}>
      <summary>{last?.chatId ? 'Other runs' : 'Run history'} ({history.length})</summary>
      <div className="schedule-history">
        {showHistory && history.map(chat => <button key={chat.id} className="review-link" disabled={disabled} onClick={() => onChoose(chat.id)}>
          {localTime(chat.createdAt,true) || chat.id}<ChevronRight/>
        </button>)}
      </div>
    </details>}
    <h3>{row.kind === 'command' ? 'Command and arguments' : 'Prompt'}</h3>
    {assignment ? <pre>{assignment}</pre> : <p className="review-muted">Full text isn’t shared by this host.</p>}
  </div>;
}

export function Schedules({initial,chats,onChoose,avatars,disabled}: ScheduleReview & {initial?: ScheduleKey; avatars:string[]}) {
  const [key,setKey] = useState(initial);
  const [retry,setRetry] = useState(0);
  const [rows,setRows] = useState<ScheduleSummary[]>();
  const [error,setError] = useState('');
  const path = '/api/schedules' + (key ? '?' + new URLSearchParams({agent:key.agent,id:key.id}) : '');
  useEffect(() => {
    let timer = 0;
    const controller = new AbortController();
    setRows(undefined);
    setError('');
    async function load() {
      try {
        const list = await api<ScheduleSummary[]>(path, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setRows(list.sort((a,b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity)));
        timer = window.setTimeout(load,30000);
      } catch(e) {
        if (controller.signal.aborted) return;
        setRows(undefined);
        setError(e instanceof ApiError && [401,403].includes(e.status) ? 'This account doesn’t have schedule access.' :
          'Schedules are unavailable. Check the connection or host configuration.');
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  },[path,retry]);
  return <div className="review-scroll">
    <div className="review-line">
      {key ? <button className="review-link" onClick={() => {setRows(undefined);setKey(undefined);}}><ArrowLeft/>All schedules</button> : <span>Upcoming · Local time</span>}
      <Button variant="ghost" size="sm" onClick={() => setRetry(n => n+1)}><RefreshCw/>Refresh</Button>
    </div>
    {error ? <p role="alert">{error}</p> : !rows ? <p role="status">Loading schedules…</p>
      : !rows.length ? <p>{key ? 'Schedule unavailable.' : 'No schedules shared with this account.'}</p>
      : key ? <ScheduleDetails row={rows[0]} chats={chats} onChoose={onChoose} disabled={disabled}/> :
      rows.map(row => <button key={JSON.stringify([row.agent,row.id])} className="review-row" onClick={() => {setRows(undefined);setKey({agent:row.agent,id:row.id});}}>
        <Avatar identity={row.agent} available={avatars}/>
        <span><strong>{pretty(row.id)}</strong><small>{agentName(row.agent)} · {row.kind} · {cadence(row.cron)}</small>
          <small>{row.last ? 'Last '+row.last.status+' · '+localTime(row.last.at) : 'No recorded run'}</small></span>
        <time>{row.nextAt ? localTime(row.nextAt) : row.status}</time><ChevronRight/>
      </button>)}
  </div>;
}
