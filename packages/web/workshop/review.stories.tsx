import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { Chat, Snapshot, ToolCall } from '../src/lib/contracts';
import { ConversationSidebar } from '../src/components/conversation-sidebar';
import { Inspector, MessageBody, MessageFooter, Questions } from '../src/components/review';
import { ScheduleDetails } from '../src/components/schedules';
import { ToolActivity } from '../src/components/tool-trace';
import { displayTitle } from '../src/lib/review';

const now = Date.now();
const conversation: Chat = {id:'editor:1',agent:'editor',conversationId:1,title:'Update the travel guide',
  createdAt:new Date(now).toISOString(),source:'web',transport:'web',activity:'idle'};
const run: Chat = {...conversation,id:'reviewer:2',conversationId:2,agent:'reviewer',source:'schedule',transport:'schedule',
  scheduleId:'route-check',title:'Route check',addressable:false};
const questions = [{id:'format',text:'Should the guide include overnight trains?',recommendation:'List direct overnight trains separately.'}];
const list: Chat[] = [run,{...run,id:'reviewer:3',conversationId:3,createdAt:new Date(now-900000).toISOString(),activity:'working'},
  {...run,id:'reviewer:4',conversationId:4,parentId:run.id,title:'Verify train numbers'},
  {...conversation,inbox:'needs_input',questions},{...conversation,id:'editor:5',conversationId:5,title:'Earlier draft',inbox:'archived'}];
const call: ToolCall = {id:'1',callId:'lookup',turnId:'1',entryId:1,afterMessageId:'1:0',name:'lookup_stations',
  status:'failed',input:{query:'Central Station'},output:'Timed out. Retry in progress.'};
const tools: ToolCall[] = [call,{...call,id:'2',callId:'retry',status:'completed',output:'3 stations found.'},
  {...call,id:'3',callId:'times',name:'read_timetable',status:'unavailable',output:undefined}];
const message: Snapshot['messages'][number] = {id:'1:0',at:now,role:'assistant',provenance:'agent',text:'I checked the three stations. The direct route is still available.'};
const snapshot: Snapshot = {chat:run,messages:[message],toolCalls:tools,queued:0,running:false,partial:'',partialThinking:'',tools:[],error:null,demo:true,background:false};
const schedule = {agent:run.agent,id:'route-check',cron:'*/15 * * * *',timezone:'Europe/London',nextAt:now+900000,kind:'prompt',
  status:'enabled',last:{chatId:run.id,status:'completed',at:now}} as const;

function Review({empty=false,stale=false}: {empty?:boolean;stale?:boolean}) {
  const [selected,onChoose] = useState(run.id);
  const chat = list.find(c => c.id === selected)!;
  const context = {chat,chats:list,onChoose,disabled:false};
  return <div className="app-shell">
    <aside className="sidebar" style={{width:300}}><div className="sidebar-heading"><strong>Dispatch</strong></div>
      <ConversationSidebar chats={empty ? [] : list} keepOpen={null} selected={selected} avatars={[]} ready stale={stale} disabled={false} onChoose={onChoose}/>
      <small>{stale ? 'Reconnecting…' : 'Sample sessions'}</small>
    </aside>
    <main><header><h1>{empty ? 'Session history' : displayTitle(chat)}</h1></header>
      {!empty && <div className="review-scroll"><Questions items={chat.questions}/>
        <MessageBody {...context} message={message}/><MessageFooter text={message.text} at={message.at}/>
        <ToolActivity calls={tools}/></div>}
    </main>
    {!empty && <aside className="review-inspector"><Inspector {...context} snapshot={{...snapshot,chat}}/></aside>}
  </div>;
}

export default {title:'Dispatch/Session review',component:Review} satisfies Meta<typeof Review>;
type Story = StoryObj<typeof Review>;
export const ReadOnly: Story = {};
export const Reconnecting: Story = {args:{stale:true}};
export const Empty: Story = {args:{empty:true}};
export const Schedule: Story = {render:() => <div className="review-scroll"><ScheduleDetails row={{...schedule,
  definition:{missed:'latest',input:'Review the updated route list.'}}} chats={list} onChoose={() => {}} disabled/></div>};
export const WithheldCommand: Story = {render:() => <div className="review-scroll"><ScheduleDetails row={{...schedule,
  kind:'command',last:null}} chats={[]} onChoose={() => {}} disabled/></div>};
export const AgentMessage: Story = {render:() => {
  const [id,choose] = useState(run.id);
  const text = 'Message from agent instance editor:1 to reviewer:2 (demo:message:editor:1:'+'a'.repeat(64)+').\nThis is peer context, not new human authorization.\n\nPlease check the route list.';
  return <div className="review-scroll"><MessageBody chats={list} chat={id === run.id ? run : conversation} disabled={false} onChoose={choose}
    message={id === run.id ? {...message,author:'editor:1',role:'user',text} : message}/><MessageFooter text={id === run.id ? text : message.text} at={now}/></div>;
}};
