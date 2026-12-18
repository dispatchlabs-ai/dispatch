import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowRight, LogOut, CircleHelp } from 'lucide-react';
import { Brand } from './components/brand';
import { Avatar } from './components/avatar';
import { ProfileMenu } from './components/profile-menu';
import { Button } from './components/ui/button';
import { UsageScreen } from './components/usage';
import { BudgetScreen } from './components/budgets';
import { weeks, items, cents, amount, displayName, dateLabel, type Snapshot, type Activity } from './lib/usage-report';
import './styles.css';
import './duo.css';
import './admin.css';

type Session = {
  workspace: string;
  role: 'Admin' | 'Manager';
  scope: string;
  name: string;
  email: string;
  picture?: string;
  avatars: string[];
};
type SignIn = { workspace: string; client: string; nonce: string; domain: string };
type Google = {
  accounts: {
    id: {
      initialize(options: {
        client_id: string;
        nonce: string;
        hd: string;
        callback(response: { credential: string }): void;
      }): void;
      renderButton(element: HTMLElement, options: object): void;
    };
  };
};

async function request<T>(path: string, data?: object): Promise<T> {
  const response = await fetch(
    '/api/' + path,
    data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {},
  );
  if (response.status === 401) location.reload();
  if (!response.ok)
    throw new Error(
      response.status === 409
        ? 'Another admin saved changes. Reload before editing again.'
        : response.status === 403
          ? 'Use a Google account with access to this workspace.'
          : 'Couldn’t complete your request. Reload and try again.',
    );
  return response.json();
}
const explain = (e: unknown) => (e instanceof Error ? e.message : 'Please reload this page.');

declare global {
  interface Window {
    google: Google;
  }
}

function Login({ config }: { config: SignIn }) {
  const target = useRef<HTMLDivElement>(null);
  const [error, fail] = useState('');
  useEffect(() => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.onerror = () => fail('Couldn’t load Google sign-in. Reload to try again.');
    script.onload = () => {
      const { google } = window;
      google.accounts.id.initialize({
        client_id: config.client,
        nonce: config.nonce,
        hd: config.domain,
        callback: ({ credential }) => {
          request('login', { credential })
            .then(() => location.reload())
            .catch((e) => fail(explain(e)));
        },
      });
      google.accounts.id.renderButton(target.current!, { theme: 'outline', size: 'large', width: 260 });
    };
    document.head.append(script);
    return () => script.remove();
  }, [config]);
  return (
    <>
      <h1>Sign in to {config.workspace}</h1>
      <p>Use your {config.domain} Google account.</p>
      <div className="google-button" ref={target} />
      {error && <p role="alert">{error}</p>}
    </>
  );
}

function Workspace({ session }: { session: Session }) {
  const [data, setData] = useState<Snapshot>();
  const [updated, setUpdated] = useState(new Date());
  const [error, fail] = useState('');
  const [status, notify] = useState('');
  useEffect(() => {
    if (status !== 'Changes saved') return;
    const timer = window.setTimeout(() => notify(''), 3500);
    return () => window.clearTimeout(timer);
  }, [status]);
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<{ index: number; agent: string; rows: Activity[] }>();
  const [pictureFailed, setPictureFailed] = useState(false);
  const profile = {
    ...session,
    connected: true,
    avatar: (
      <span className="profile-avatar">
        {session.picture && !pictureFailed ? (
          <img referrerPolicy="no-referrer" onError={() => setPictureFailed(true)} src={session.picture} alt="" />
        ) : (
          session.name
            .split(' ')
            .map((part) => part[0])
            .join('')
        )}
      </span>
    ),
  };
  async function openAdmin() {
    setBusy(true);
    fail('');
    notify('');
    setActivity(undefined);
    try {
      setData(await request<Snapshot>('report'));
      setUpdated(new Date());
    } catch (e) {
      fail(explain(e));
    } finally {
      setBusy(false);
    }
  }
  if (!data)
    return (
      <>
        <h1>{session.workspace}</h1>
        <p>Welcome, {session.name.split(' ')[0]}.</p>
        <ProfileMenu profile={profile} access={{ role: session.role, openAdmin }} />
        <Button className="enter" disabled={busy} onClick={openAdmin}>
          {busy ? 'Loading…' : 'Open Admin'}
          <ArrowRight />
        </Button>
        <Button
          variant="ghost"
          onClick={() =>
            request<{ logoutUrl?: string }>('logout', {})
              .then(({ logoutUrl }) => {
                if (!logoutUrl) return location.reload();
                const target = new URL(logoutUrl, location.origin);
                if (target.protocol !== 'https:') throw new Error('Invalid sign-out address.');
                location.replace(target.href);
              })
              .catch((e) => fail(explain(e)))
          }
        >
          <LogOut />
          Sign out
        </Button>
        {error && <p role="alert">{error}</p>}
      </>
    );
  const periods = weeks(data);
  if (activity) {
    const row = periods[activity.index]?.agents.find((a) => a.agent === activity.agent);
    if (row) Object.assign(row, { work: items(activity.rows) });
  }
  const settings = data.settings;
  const month = data.today.slice(0, 7);
  const reset = new Date(data.today);
  reset.setUTCMonth(reset.getUTCMonth() + 1, 1);
  const portrait = (name: string) => (
    <span className="duo-portrait">
      {name === 'Unassigned' ? (
        <CircleHelp aria-hidden="true" />
      ) : (
        <Avatar identity={name.toLowerCase()} available={session.avatars.map((key) => 'agent:' + key)} />
      )}
    </span>
  );
  async function save(change: object) {
    if (!settings || busy) return;
    setBusy(true);
    fail('');
    notify('Saving…');
    try {
      await request('settings', { version: settings.version, ...change });
      notify('Changes saved. Reload to see the latest figures.');
      setData(await request<Snapshot>('report'));
      setUpdated(new Date());
      notify('Changes saved');
    } catch (e) {
      fail(explain(e));
    } finally {
      setBusy(false);
    }
  }
  const budgets = (
    <BudgetScreen
      month={dateLabel(data.today, { month: 'long', year: 'numeric' }) + ' · UTC'}
      reset={dateLabel(reset.toISOString())}
      agents={data.agents.map((key) => {
        const limit = settings?.limits[key] ?? data.managedLimit;
        return {
          agent: displayName(key),
          spent: amount(data.rows.filter((row) => row.agent === key && row.day.startsWith(month))),
          limit: limit ? { cents: cents(limit), pause: false } : undefined,
        };
      })}
      portrait={portrait}
      admin={
        settings && session.role === 'Admin'
          ? {
              emailOnly: true,
              companySpent: cents(settings.spent),
              limit: { cents: cents(settings.limits._company), pause: false },
              projected: settings.projected === null ? null : cents(settings.projected),
              channels: [],
              alerts: {
                email: settings.recipient,
                channel: '',
                rules: settings.thresholds.map((percent) => ({ percent, email: true, slack: false })),
              },
              saveCompany: (limit) => save({ scope: '_company', cents: limit.cents }),
              saveAgent: (name, limit) => save({ scope: name.toLowerCase(), cents: limit?.cents ?? null }),
              saveAlerts: (alerts) => save({ thresholds: alerts.rules.map((rule) => rule.percent) }),
            }
          : undefined
      }
    />
  );
  return (
    <div className="portal-report">
      <div className="portal-view" inert={busy}>
        <UsageScreen
          profile={profile}
          backLabel="Back to profile"
          close={() => {
            setData(undefined);
            fail('');
          }}
          report={{
            role: session.role,
            scope: session.scope,
            updated:
              updated.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }) + ' UTC',
            periods,
          }}
          budgets={budgets}
          portrait={portrait}
          loadWork={async (index, agent) => {
            const { rows } = await request<{ rows: Activity[] }>('work', {
              week: periods[index].week,
              agent: agent.toLowerCase(),
            });
            setActivity({ index, agent, rows });
          }}
        />
      </div>
      {(error || status) && (
        <button
          className="save-status"
          role={error ? 'alert' : 'status'}
          onClick={() => {
            fail('');
            notify('');
          }}
        >
          {error || status}
        </button>
      )}
    </div>
  );
}

function App() {
  const [session, setSession] = useState<Session | SignIn>();
  const [error, fail] = useState('');
  useEffect(() => {
    request<Session | SignIn>('session')
      .then(setSession)
      .catch((e) => fail(explain(e)));
  }, []);
  return (
    <div className="duo portal" data-appearance="Light">
      <section className="portal-card">
        <div className="portal-brand">
          <Brand />
        </div>
        {session ? (
          'client' in session ? (
            <Login config={session} />
          ) : (
            <Workspace session={session} />
          )
        ) : (
          <p role="status">{error || 'Connecting…'}</p>
        )}
      </section>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
