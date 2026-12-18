import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Bell, CalendarDays, CirclePause, Hash, Mail, Pencil, TrendingUp, X } from 'lucide-react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { money } from './usage-work';
import './budgets.css';

export type Limit = { cents: number; pause: boolean };
export type AgentBudget = { agent: string; spent: number; limit?: Limit };
export type Alerts = {
  email: string;
  channel: string;
  rules: { percent: number; email: boolean; slack: boolean }[];
};
type AdminSettings = {
  limit: Limit;
  projected: number | null;
  emailOnly?: boolean;
  companySpent?: number;
  alerts: Alerts;
  channels: string[];
  saveCompany(limit: Limit): void;
  saveAgent(agent: string, limit?: Limit): void;
  saveAlerts(alerts: Alerts): void;
};
export type BudgetEditor = { kind: 'company' } | { kind: 'agent'; agent: string } | { kind: 'alerts' };

function BudgetMeter({ spent, limit }: { spent: number; limit: Limit }) {
  const percent = Math.floor((spent / limit.cents) * 100);
  return (
    <div className="budget-meter" data-full={spent >= limit.cents}>
      <span>
        <span style={{ width: Math.min(percent, 100) + '%' }} />
      </span>
      {percent}%
    </div>
  );
}

function balance(spent: number, limit: Limit) {
  return spent > limit.cents ? money(spent - limit.cents) + ' over' : money(limit.cents - spent);
}

function limitStatus(spent: number, limit: Limit) {
  if (!limit.pause) return 'Alerts only';
  return spent >= limit.cents ? 'Paid work paused' : 'Pause at limit';
}

function CompanyBudget({
  spent,
  admin,
  edit,
}: {
  spent: number;
  admin: AdminSettings;
  edit(editor: BudgetEditor): void;
}) {
  const { limit, projected, alerts } = admin;
  return (
    <div className="budget-overview">
      <section aria-label="Company budget">
        <div className="budget-title">
          <h2>Company budget</h2>
          <Button variant="outline" size="sm" onClick={() => edit({ kind: 'company' })}>
            <Pencil />
            Edit budget
          </Button>
        </div>
        <p className="budget-amount">
          <strong>{money(spent)}</strong> of {money(limit.cents)}
        </p>
        <BudgetMeter spent={spent} limit={limit} />
        <div className="budget-balance">
          <span>
            {balance(spent, limit)}
            {spent <= limit.cents && ' remaining'}
          </span>
          <span>
            {limit.pause ? <CirclePause /> : <Bell />}
            {limitStatus(spent, limit)}
          </span>
        </div>
        {projected !== null && (
          <p className="budget-forecast" data-over={projected > limit.cents}>
            <TrendingUp />
            Month-end at current pace <strong>{money(projected)}</strong>
          </p>
        )}
      </section>
      <section aria-label="Budget alerts">
        <div className="budget-title">
          <h2>Budget alerts</h2>
          <Button variant="outline" size="sm" onClick={() => edit({ kind: 'alerts' })}>
            <Bell />
            Edit alerts
          </Button>
        </div>
        <p>Company and agent budgets</p>
        {(['email', 'slack'] as const)
          .filter((method) => !admin.emailOnly || method === 'email')
          .map((method) => {
            const active = alerts.rules.filter((rule) => rule[method]);
            const email = method === 'email';
            const destination = email ? alerts.email.split(',').join(', ') : alerts.channel;
            const disabled = email ? 'Email off' : 'Slack off';
            return (
              <div key={method}>
                <p className="budget-contact">
                  {email ? <Mail /> : <Hash />}
                  {active.length ? destination : disabled}
                </p>
                {active.length > 0 && (
                  <div className="budget-thresholds">
                    {active.map(({ percent }) => (
                      <span key={percent}>{percent}%</span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
      </section>
    </div>
  );
}

export function AgentBudgets({
  agents,
  portrait,
  edit,
}: {
  agents: AgentBudget[];
  portrait(name: string): ReactNode;
  edit?(editor: BudgetEditor): void;
}) {
  return (
    <section>
      <h2 className="usage-breakdown">Agent budgets</h2>
      <p className="budget-caption">All agents share the company budget. Individual limits apply within it.</p>
      <table className="usage-table budget-table" aria-label="Agent budgets">
        <thead>
          <tr>
            <th>Agent</th>
            <th>Spent</th>
            <th>Monthly budget</th>
            <th>Used</th>
            <th>Remaining</th>
            {edit && (
              <th>
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {agents.map(({ agent, spent, limit }) => (
            <tr key={agent}>
              <th scope="row">
                <div>
                  {portrait(agent)}
                  <span>
                    {agent}
                    <small>{limit ? limitStatus(spent, limit) : 'Company only'}</small>
                  </span>
                </div>
              </th>
              <td>{money(spent)}</td>
              <td>{limit ? money(limit.cents) : '—'}</td>
              <td>{limit ? <BudgetMeter spent={spent} limit={limit} /> : '—'}</td>
              <td>{limit ? balance(spent, limit) : '—'}</td>
              {edit && (
                <td>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={'Edit budget for ' + agent}
                    onClick={() => edit({ kind: 'agent', agent })}
                  >
                    <Pencil />
                  </Button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function BudgetScreen({
  month,
  reset,
  agents,
  portrait,
  admin,
  initialEditor,
}: {
  month: string;
  reset: string;
  agents: AgentBudget[];
  portrait(name: string): ReactNode;
  admin?: AdminSettings;
  initialEditor?: BudgetEditor;
}) {
  const [editor, edit] = useState(initialEditor);
  const close = () => edit(undefined);
  const agent = editor?.kind === 'agent' ? agents.find((item) => item.agent === editor.agent) : undefined;
  const spent = admin?.companySpent ?? agents.reduce((total, item) => total + item.spent, 0);
  return (
    <>
      <div className="usage-heading">
        <div>
          <h1>Budgets &amp; alerts</h1>
          <p>
            <CalendarDays size={15} />
            {month}
            <span>·</span>Resets {reset}
          </p>
        </div>
      </div>
      {admin && <CompanyBudget spent={spent} admin={admin} edit={edit} />}
      <AgentBudgets agents={agents} portrait={portrait} edit={admin ? edit : undefined} />
      {admin && editor?.kind === 'alerts' && <AlertEditor admin={admin} close={close} />}
      {admin && (editor?.kind === 'company' || agent) && (
        <LimitEditor admin={admin} agent={agent} spent={agent?.spent ?? spent} close={close} />
      )}
    </>
  );
}

function EditorDialog({
  title,
  children,
  close,
  save,
}: {
  title: string;
  children: ReactNode;
  close(): void;
  save(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  function dismiss() {
    dialog.current?.close();
    close();
  }
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      className="review-dialog budget-dialog"
      ref={dialog}
      aria-label={title}
      onKeyDown={(event) => {
        // A story can open both dialogs at once. Escape should dismiss only the editor.
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          dismiss();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        dismiss();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
          dismiss();
        }}
      >
        <div className="budget-title">
          <h2>{title}</h2>
          <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={dismiss}>
            <X />
          </Button>
        </div>
        {children}
        <div className="budget-actions">
          <Button type="button" variant="outline" onClick={dismiss}>
            Cancel
          </Button>
          <Button type="submit">Save changes</Button>
        </div>
      </form>
    </dialog>
  );
}

export function LimitEditor({
  admin,
  agent,
  spent,
  close,
}: {
  admin: AdminSettings;
  agent?: AgentBudget;
  spent: number;
  close(): void;
}) {
  const limit = agent ? agent.limit : admin.limit;
  const [enabled, enable] = useState(!!limit);
  const [amount, setAmount] = useState(limit ? (limit.cents / 100).toFixed(2) : '');
  const [pause, setPause] = useState(limit?.pause ?? false);
  const cents = Math.round(Number(amount) * 100);
  function save() {
    const next = { cents, pause };
    if (agent) admin.saveAgent(agent.agent, enabled ? next : undefined);
    else admin.saveCompany(next);
  }
  return (
    <EditorDialog title={agent ? agent.agent + '’s budget' : 'Company budget'} close={close} save={save}>
      <p>
        {money(spent)} spent this month. {agent ? 'The company limit still applies.' : 'Includes all agents.'}
      </p>
      {agent && (
        <label className="budget-toggle">
          <input type="checkbox" checked={enabled} onChange={(event) => enable(event.target.checked)} />
          Set an individual budget
        </label>
      )}
      <fieldset disabled={!enabled}>
        <label className="budget-field">
          Monthly budget (USD)
          <Input
            type="number"
            inputMode="decimal"
            value={amount}
            step="0.01"
            min="0.01"
            max="100000000"
            required
            onChange={(event) => setAmount(event.target.value)}
          />
        </label>
        <fieldset className="budget-modes">
          <legend>When the budget is reached</legend>
          <label>
            <input type="radio" name="mode" checked={!pause} onChange={() => setPause(false)} />
            <span>
              Alerts only<small>Send configured alerts and let paid work continue.</small>
            </span>
          </label>
          {!admin.emailOnly && (
            <label>
              <input type="radio" name="mode" checked={pause} onChange={() => setPause(true)} />
              <span>
                Pause paid work
                <small>
                  Block new paid requests until the budget resets or increases. Work in progress may still incur
                  charges.
                </small>
              </span>
            </label>
          )}
        </fieldset>
        {enabled && pause && amount && cents <= spent && (
          <p className="budget-warning" role="status">
            This limit would pause new paid requests immediately.
          </p>
        )}
      </fieldset>
    </EditorDialog>
  );
}

export function AlertEditor({ admin, close }: { admin: AdminSettings; close(): void }) {
  const [rules, setRules] = useState(admin.alerts.rules);
  const [email, setEmail] = useState(admin.alerts.email);
  const [channel, setChannel] = useState(admin.alerts.channel);
  function save() {
    admin.saveAlerts({ email, channel, rules });
  }
  return (
    <EditorDialog title="Budget alerts" close={close} save={save}>
      <p>Send one alert per threshold each month for the company and each agent with a budget.</p>
      <table aria-label="Alert thresholds">
        <thead>
          <tr>
            <th>Budget used</th>
            <th>Email</th>
            {!admin.emailOnly && <th>Slack</th>}
          </tr>
        </thead>
        <tbody>
          {rules.map((rule, i) => (
            <tr key={i}>
              <th scope="row">
                {i === rules.length - 1 ? (
                  '100%'
                ) : (
                  <label>
                    <Input
                      type="number"
                      aria-label={'Threshold ' + (i + 1)}
                      inputMode="numeric"
                      required
                      defaultValue={rule.percent}
                      min={i ? rules[i - 1].percent + 1 : 1}
                      max={rules[i + 1].percent - 1}
                      onChange={(event) => setRules(rules.with(i, { ...rule, percent: Number(event.target.value) }))}
                    />
                    %
                  </label>
                )}
              </th>
              {(['email', 'slack'] as const)
                .filter((method) => !admin.emailOnly || method === 'email')
                .map((method) => (
                  <td key={method}>
                    <input
                      type="checkbox"
                      aria-label={(method === 'email' ? 'Email' : 'Slack') + ' at ' + rule.percent + '%'}
                      disabled={admin.emailOnly}
                      checked={rule[method]}
                      onChange={(event) => setRules(rules.with(i, { ...rule, [method]: event.target.checked }))}
                    />
                  </td>
                ))}
            </tr>
          ))}
        </tbody>
      </table>
      <label className="budget-field">
        Email recipients
        <Input
          type="email"
          readOnly={admin.emailOnly}
          multiple
          placeholder="Separate addresses with commas"
          required={rules.some((rule) => rule.email)}
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
      </label>
      {!admin.emailOnly && (
        <label className="budget-field">
          Slack channel
          <select value={channel} onChange={(event) => setChannel(event.target.value)}>
            {admin.channels.map((name) => (
              <option key={name} value={name}>
                # {name}
              </option>
            ))}
          </select>
        </label>
      )}
    </EditorDialog>
  );
}
