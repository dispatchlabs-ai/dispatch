import { useState, type ReactNode } from 'react';
import { ArrowLeft, CalendarDays, ChevronDown, Users } from 'lucide-react';
import { Brand } from './conversation-shell';
import type { Profile } from './profile-menu';
import { Button } from './ui/button';
import './usage.css';

type AgentUsage = {
  agent: string;
  requests: number;
  cents: number;
};

// The host supplies only the viewer's scope. This component never filters a company report for a manager.
export type UsagePeriod = {
  label: string;
  services: { name: string; dailyCents: number[] }[];
  agents: AgentUsage[];
};

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (cents: number) => usd.format(cents / 100);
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
        <strong>{money(sum(agents.map((agent) => agent.cents)))}</strong>
        <p>{sum(agents.map((agent) => agent.requests)).toLocaleString('en-US')} requests</p>
        <dl>
          {services.map(({ name, dailyCents }) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{money(sum(dailyCents))}</dd>
            </div>
          ))}
        </dl>
      </div>
      <ServiceChart services={services} />
    </section>
  );
}

type Portrait = (agent: string) => ReactNode;

export function UsageBreakdown({ agents, portrait }: { agents: AgentUsage[]; portrait: Portrait }) {
  const total = sum(agents.map((agent) => agent.cents));
  return (
    <section aria-label="Usage by agent">
      <h2 className="usage-breakdown">By agent</h2>
      <table className="usage-table" aria-label="Usage by agent">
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
            .map(({ agent, requests, cents }) => {
              const percent = total ? Math.round((cents / total) * 100) : 0;
              return (
                <tr key={agent}>
                  <th scope="row">
                    <div>
                      {portrait(agent)}
                      <span>{agent}</span>
                    </div>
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
  close,
}: {
  profile: Profile;
  report: UsageReport;
  portrait: Portrait;
  close(): void;
}) {
  const [index, select] = useState(0);
  const period = report.periods[index];
  return (
    <main className="usage">
      <header>
        <Button variant="ghost" aria-label="Back to conversations" onClick={close}>
          <ArrowLeft />
          <Brand />
        </Button>
        <span>Admin</span>
        <div>
          {profile.avatar}
          <span>
            {profile.name}
            <small>{report.role}</small>
          </span>
        </div>
      </header>
      <div className="usage-scroll">
        <div className="usage-content">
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
                <select aria-label="Reporting week" value={index} onChange={(e) => select(Number(e.target.value))}>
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
              <UsageBreakdown agents={period.agents} portrait={portrait} />
            </>
          ) : (
            <p role="status">{period ? 'No usage this week.' : 'Usage is unavailable.'}</p>
          )}
        </div>
      </div>
    </main>
  );
}
