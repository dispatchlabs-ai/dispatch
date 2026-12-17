import type { ReactNode, Ref } from 'react';
import { ChevronRight, ChevronsUpDown, ShieldCheck } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from './ui/button';
import './profile-menu.css';

export type Profile = {
  name: string;
  email: string;
  avatar: ReactNode;
  connected: boolean;
};

type Access = { role: 'Member' } | { role: 'Manager' | 'Admin'; openAdmin(): void };

export function ProfileMenu({
  profile,
  access,
  ref,
}: {
  profile: Profile;
  access: Access;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button ref={ref} variant="ghost" className="profile-trigger" aria-label={'Profile for ' + profile.name}>
          {profile.avatar}
          <span className="duo-account">{profile.name}</span>
          <small role="status" data-stale={!profile.connected}>
            {profile.connected ? 'Connected' : 'Offline'}
          </small>
          <ChevronsUpDown />
        </Button>
      </Popover.Trigger>
      <Popover.Content side="top" align="start" sideOffset={6} className="profile-panel" aria-label="Profile">
        <div className="profile-identity">
          <strong>{profile.name}</strong>
          <span>{access.role}</span>
          <small>{profile.email}</small>
          <small>Signed in with Google</small>
        </div>
        {access.role !== 'Member' && (
          <Popover.Close asChild>
            <Button variant="ghost" onClick={access.openAdmin}>
              <ShieldCheck /> Admin <ChevronRight />
            </Button>
          </Popover.Close>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
