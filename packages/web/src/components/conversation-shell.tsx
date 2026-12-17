import type { ReactNode } from 'react';
import { CalendarDays, ChevronRight, CircleHelp, Menu, PanelRight, PanelRightClose, X } from 'lucide-react';
import type { Chat, InboxQuestion } from '@/lib/contracts';
import { agentName } from '@/lib/names';
import { displayTitle, localTime } from '@/lib/review';
import { MessageResponse } from './ai-elements/message';
import { Button } from './ui/button';
import { ReviewDialog } from './review';
import mark from '@/dispatch.png';

export function Brand() {
  return (
    <>
      <img src={mark} alt="" />
      <strong>Dispatch</strong>
    </>
  );
}

export function Header({
  chat,
  title,
  agent,
  navigation,
  compact,
  showing,
  toggle,
  schedules,
  history,
}: {
  chat?: Chat;
  title?: string;
  agent?: string;
  navigation?: boolean;
  compact: boolean;
  showing: boolean;
  toggle?(): void;
  schedules(): void;
  history(): void;
}) {
  const state = chat?.questions?.length
    ? 'Needs input'
    : chat?.activity === 'working'
      ? 'Working'
      : chat?.activity === 'unanswered'
        ? 'Unanswered'
        : chat?.parentId
          ? 'Worker'
          : undefined;
  return (
    <header className="duo-heading">
      {compact && (
        <Button
          size="icon"
          variant="ghost"
          aria-label="Open conversations"
          aria-expanded={navigation}
          onClick={history}
        >
          <Menu />
        </Button>
      )}
      <div className="heading">
        <h1 title={title ?? (chat && displayTitle(chat))}>{title ?? (chat && displayTitle(chat))}</h1>
        <div className="duo-subtitle">
          {(agent || chat) && (
            <span className="duo-identity" title={agent || chat?.agent}>
              {agentName(agent || chat!.agent)}
            </span>
          )}
          {chat?.scheduleId && (
            <button onClick={schedules}>
              <CalendarDays size={13} />
              Schedule
              <ChevronRight size={12} />
            </button>
          )}
          {state && <span className={'duo-state ' + chat?.activity}>{state}</span>}
        </div>
      </div>
      {toggle && (
        <Button
          aria-label="Toggle inspector"
          aria-pressed={showing}
          title="Inspector"
          variant="ghost"
          size="icon"
          onClick={toggle}
        >
          {showing ? <PanelRightClose /> : <PanelRight />}
        </Button>
      )}
    </header>
  );
}

export function InspectPanel({ children, dock, close }: { children: ReactNode; dock: boolean; close(): void }) {
  if (!dock)
    return (
      <ReviewDialog title="Inspector" close={close}>
        {children}
      </ReviewDialog>
    );
  return (
    <aside className="duo-inspector" aria-label="Inspector">
      <div className="review-head">
        <PanelRight size={17} />
        <h2>Inspector</h2>
        <Button size="icon" variant="ghost" title="Close inspector" aria-label="Close inspector" onClick={close}>
          <X />
        </Button>
      </div>
      {children}
    </aside>
  );
}

export function Question({ prompt, use }: { prompt: InboxQuestion; use?(value: string): void }) {
  return (
    <section className="duo-question">
      <h3>
        <CircleHelp size={17} />
        Needs input
        {prompt.at != null && <time title={localTime(prompt.at, true)}>{localTime(prompt.at)}</time>}
      </h3>
      <MessageResponse className="duo-prompt">{prompt.text}</MessageResponse>
      {prompt.recommendation && (
        <>
          <MessageResponse className="duo-recommendation">{prompt.recommendation}</MessageResponse>
          {use && (
            <button onClick={() => use(prompt.recommendation!)}>
              Use recommendation
              <ChevronRight size={14} />
            </button>
          )}
        </>
      )}
    </section>
  );
}
