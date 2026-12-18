import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, CalendarDays, ChartColumn, ChevronDown, ChevronRight, Users, Wallet } from 'lucide-react';
import { Brand } from './brand';
import type { Profile } from './profile-menu';
import { Button } from './ui/button';
import { AgentWork, WorkCost, money, type AgentUsage } from './usage-work';
import './usage.css';

// The host supplies only the viewer's scope. This component never filters a company report for a manager.
export type UsagePeriod = {
  label: string;
  notice?: string;
  totalCents?: number;
  services: { name: string; dailyCents: number[]; totalCents?: number }[];
  agents: AgentUsage[];
};

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function ServiceChart({ services }: Pick<UsagePeriod, 'services'>) {
  const days = weekdays.map((day, index) => {
    const costs = services.map((service) => service.dailyCents[index]);
    return { day, costs, total: sum(costs) };
  });
  const peak = Math.max(1, ...days.map((day) => day.total));
  return (
    <ul className="usage-chart" aria-label="Daily estimated cost">
      {days.map(({ day, costs, total }) => (
        <li key={day}>
          <div className="usage-track">
            <div className="usage-column" style={{ height: (total / peak) * 100 + '%' }}>
              <strong>{money(total)}</strong>
              {services.map((service, i) => (
                <span key={service.name} style={{ flexGrow: costs[i] }}>
                  <span className="sr-only">
                    {service.name} {money(costs[i])}
                  </span>
                </span>
              ))}
            </div>
          </div>
          <span>{day}</span>
        </li>
      ))}
    </ul>
  );
}

export function UsageSummary({ period }: { period: UsagePeriod }) {
  const { services, agents } = period;
  return (
    <section className="usage-summary" aria-label="Estimated cost by service">
      <div>
        <h2>Estimated cost</h2>
        <strong>{money(period.totalCents ?? sum(agents.map((agent) => agent.cents)))}</strong>
        <p>{sum(agents.map((agent) => agent.requests)).toLocaleString('en-US')} requests</p>
        <dl>
          {services.map(({ name, dailyCents, totalCents }) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{money(totalCents ?? sum(dailyCents))}</dd>
            </div>
          ))}
        </dl>
      </div>
      <ServiceChart services={services} />
    </section>
  );
}

type Portrait = (agent: string) => ReactNode;

export function UsageBreakdown({
  agents,
  portrait,
  open,
}: {
  agents: AgentUsage[];
  portrait: Portrait;
  open?(agent: string): void;
}) {
  const total = sum(agents.map((agent) => agent.cents));
  return (
    <section aria-label="Usage by agent">
      <h2 className="usage-breakdown">By agent</h2>
      <table className="usage-table usage-agents" aria-label="Usage by agent">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Requests</th>
            <th>Share of cost</th>
            <th>Est. cost</th>
          </tr>
        </thead>
        <tbody>
          {agents
            .toSorted((a, b) => b.cents - a.cents)
            .map(({ agent, requests, cents, work, canOpen }) => {
              const percent = total ? Math.round((cents / total) * 100) : 0;
              return (
                <tr key={agent}>
                  <th scope="row">
                    {open && (canOpen || work?.length) ? (
                      <button className="agent-link" data-entry={agent} onClick={() => open(agent)}>
                        {portrait(agent)}
                        <span>{agent}</span>
                        <ChevronRight size={15} aria-hidden="true" />
                      </button>
                    ) : (
                      <div>
                        {portrait(agent)}
                        <span>{agent}</span>
                      </div>
                    )}
                  </th>
                  <td>{requests.toLocaleString('en-US')}</td>
                  <td>
                    <div className="usage-share">
                      <span>
                        <span style={{ width: percent + '%' }} />
                      </span>
                      {percent}%
                    </div>
                  </td>
                  <td>{money(cents)}</td>
                </tr>
              );
            })}
        </tbody>
      </table>
    </section>
  );
}

export type UsageReport = {
  role: 'Manager' | 'Admin';
  scope: string;
  updated: string;
  periods: UsagePeriod[];
};

export function UsageScreen({
  profile,
  report,
  portrait,
  budgets,
  startOnBudgets,
  loadWork,
  backLabel,
  close,
}: {
  profile: Profile;
  report: UsageReport;
  portrait: Portrait;
  budgets?: ReactNode;
  startOnBudgets?: boolean;
  loadWork?(index: number, agent: string): Promise<void>;
  backLabel?: string;
  close(): void;
}) {
  const [showBudgets, setShowBudgets] = useState(startOnBudgets && !!budgets);
  const [loading, setLoading] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [index, select] = useState(0);
  const period = report.periods[index];
  const [path, navigate] = useState<{ agent: string; item?: string }>();
  const selected = period?.agents.find((row) => row.agent === path?.agent);
  const item = selected?.work?.find((row) => row.id === path?.item);
  async function openAgent(agent: string) {
    if (loading) return;
    setFailed(false);
    if (loadWork) {
      setLoading(agent);
      try {
        await loadWork(index, agent);
      } catch {
        setFailed(true);
        return;
      } finally {
        setLoading(undefined);
      }
    }
    navigate({ agent });
  }
  const content = useRef<HTMLDivElement>(null);
  const previous = useRef(path);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = path;
    if (from === path) return;
    const backTo = path ? from?.item : from?.agent;
    if (backTo) content.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(backTo)}"]`)?.focus();
    else content.current?.querySelector('h1')?.focus({ preventScroll: true });
  }, [path]);
  return (
    <main className="usage">
      <header>
        <Button variant="ghost" aria-label={backLabel ?? 'Back to conversations'} onClick={close}>
          <ArrowLeft />
          <Brand />
        </Button>
        <span>Admin</span>
        {budgets && (
          <nav aria-label="Admin sections">
            <button
              aria-current={!showBudgets ? 'page' : undefined}
              onClick={() => {
                setShowBudgets(false);
                navigate(undefined);
              }}
            >
              <ChartColumn /> Usage &amp; costs
            </button>
            <button aria-current={showBudgets ? 'page' : undefined} onClick={() => setShowBudgets(true)}>
              <Wallet /> Budgets &amp; alerts
            </button>
          </nav>
        )}
        <div>
          {profile.avatar}
          <span>
            {profile.name}
            <small>{report.role}</small>
          </span>
        </div>
      </header>
      <div className="usage-scroll" key={showBudgets ? 'budgets' : item ? 'item' : selected ? 'agent' : 'overview'}>
        <div className="usage-content" ref={content}>
          {showBudgets ? (
            budgets
          ) : selected ? (
            <>
              <nav className="work-path" aria-label="Usage navigation">
                <button onClick={() => navigate(undefined)}>Usage &amp; costs</button>
                <ChevronRight />
                {item ? (
                  <>
                    <button onClick={() => navigate({ agent: selected.agent })}>{selected.agent}</button>
                    <ChevronRight />
                    <span>Cost breakdown</span>
                  </>
                ) : (
                  <span>{selected.agent}</span>
                )}
              </nav>
              {item ? (
                <WorkCost item={item} />
              ) : (
                <AgentWork
                  usage={selected}
                  portrait={portrait(selected.agent)}
                  scope={report.scope}
                  period={period.label}
                  open={(id) => navigate({ agent: selected.agent, item: id })}
                />
              )}
            </>
          ) : (
            <>
              <div className="usage-heading">
                <div>
                  <h1>Usage &amp; costs</h1>
                  <p>
                    <Users size={15} />
                    {report.scope}
                    <span>·</span>Updated {report.updated}
                  </p>
                </div>
                {period && (
                  <label>
                    <CalendarDays size={16} />
                    {period.label}
                    <ChevronDown size={16} />
                    <select
                      disabled={!!loading}
                      aria-label="Reporting week"
                      value={index}
                      onChange={(e) => select(Number(e.target.value))}
                    >
                      {report.periods.map(({ label }, i) => (
                        <option key={label} value={i}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              {period?.agents.length ? (
                <>
                  <UsageSummary period={period} />
                  {period.notice && <p className="work-note">{period.notice}</p>}
                  {loading && <p role="status">Loading work for {loading}…</p>}
                  {failed && <p role="alert">Couldn’t load work. Select the agent to retry.</p>}
                  <UsageBreakdown agents={period.agents} portrait={portrait} open={openAgent} />
                </>
              ) : (
                <p role="status">{period ? 'No usage this week.' : 'Usage is unavailable.'}</p>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
