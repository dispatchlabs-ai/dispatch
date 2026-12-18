import type { ReactNode } from 'react';
import { ChevronRight, FileText, Info } from 'lucide-react';
import './usage-work.css';

export type WorkItem = {
  id: string;
  title: string;
  recorded?: boolean;
  kind: string;
  description?: string;
  icon?: ReactNode;
  delivered: string;
  costs: { label: string; detail: string; cents: number; icon?: ReactNode }[];
  note?: string;
};

export type AgentUsage = {
  agent: string;
  requests: number;
  cents: number;
  work?: WorkItem[];
  canOpen?: boolean;
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
export const money = (cents: number) => usd.format(cents / 100);
const total = (item: WorkItem) => item.costs.reduce((n, cost) => n + cost.cents, 0);

function WorkLabel({ item }: { item: WorkItem }) {
  return (
    <span className="work-label">
      <span className="work-icon">{item.icon ?? <FileText />}</span>
      <span>
        <strong>{item.title}</strong>
        <small>
          {item.kind}
          {item.description && ' · ' + item.description}
        </small>
      </span>
    </span>
  );
}

export function AgentWork({
  usage,
  portrait,
  scope,
  period,
  open,
}: {
  usage: AgentUsage;
  portrait: ReactNode;
  scope: string;
  period: string;
  open(id: string): void;
}) {
  const { agent, cents, work = [] } = usage;
  const subtotal = work.reduce((n, item) => n + total(item), 0);
  const unit = work.length && work.every((item) => item.kind === work[0].kind) ? work[0].kind.toLowerCase() : 'item';
  return (
    <>
      <div className="usage-heading work-heading">
        {portrait}
        <div>
          <h1 tabIndex={-1}>{agent}</h1>
          <p>
            {scope} · {period}
          </p>
        </div>
      </div>
      <dl className="work-summary">
        <div>
          <dt>Estimated cost</dt>
          <dd>{money(cents)}</dd>
        </div>
        <div>
          <dt>Work items</dt>
          <dd>{work.length}</dd>
        </div>
        <div>
          <dt>Average per {unit}</dt>
          <dd>{work.length ? money(Math.round(subtotal / work.length)) : '—'}</dd>
        </div>
      </dl>
      <h2 className="usage-breakdown">{usage.canOpen ? 'Tracked work' : 'Delivered work'}</h2>
      {usage.canOpen && !work.length && <p>No individual work items were recorded this week.</p>}
      <div className="work-list">
        <div className="work-row work-columns" aria-hidden="true">
          <span>Work item</span>
          <span>{usage.canOpen ? 'Date' : 'Delivered'}</span>
          <span>Est. cost</span>
        </div>
        {work.map((item) => (
          <button type="button" className="work-row" key={item.id} data-entry={item.id} onClick={() => open(item.id)}>
            <WorkLabel item={item} />
            <span className="work-date">{item.delivered}</span>
            <strong>{money(total(item))}</strong>
            <ChevronRight aria-hidden="true" size={17} />
          </button>
        ))}
      </div>
      {subtotal < cents && (
        <p className="work-note">
          <Info />
          {money(cents - subtotal)} of usage is outside the listed work.
        </p>
      )}
    </>
  );
}

export function WorkCost({ item }: { item: WorkItem }) {
  return (
    <>
      <div className="usage-heading work-heading">
        <span className="work-icon">{item.icon ?? <FileText />}</span>
        <div>
          <h1 tabIndex={-1}>{item.title}</h1>
          <p>
            {item.kind}
            {item.description && ' · ' + item.description} · {item.recorded ? 'Recorded' : 'Delivered'} {item.delivered}
          </p>
        </div>
      </div>
      <section className="work-cost" aria-label="Cost breakdown">
        <div className="work-total">
          <span>Estimated cost</span>
          <strong>{money(total(item))}</strong>
        </div>
        <dl>
          {item.costs.map((cost) => (
            <div key={cost.label}>
              <dt>
                {cost.icon && <span className="work-icon">{cost.icon}</span>}
                <span>
                  {cost.label}
                  <small>{cost.detail}</small>
                </span>
              </dt>
              <dd>{money(cost.cents)}</dd>
            </div>
          ))}
        </dl>
      </section>
      {item.note && (
        <p className="work-note">
          <Info />
          {item.note}
        </p>
      )}
    </>
  );
}
