// @vitest-environment jsdom
import { useReducer, useState } from 'react';
import { CLOSED_DIALOG, dialogStep } from '@/lib/dialog-state';
import { useQuery } from '@tanstack/react-query';
import { isJsonObject, type Maintenance } from '@flarewatch/shared';
import type { Snapshot } from '@/lib/public-view';
import { qk } from '@/lib/query/keys';
import { DeleteMaintenanceDialog } from '@/components/maintenance/delete-maintenance-dialog';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vite-plus/test';
import { MaintenanceFormDialog } from '@/components/maintenance/maintenance-form-dialog';
import { renderWithProviders } from '../helpers/render';

function DialogSession({ create }: { create: boolean }) {
  const [open, setOpen] = useState(true);
  const [session, setSession] = useState(0);
  return (
    <>
      <button
        onClick={() => {
          setSession((key) => key + 1);
          setOpen(true);
        }}
      >
        Reopen
      </button>
      <button onClick={() => setOpen(false)}>Close externally</button>
      <MaintenanceFormDialog
        key={session}
        open={open}
        maintenance={
          create
            ? undefined
            : {
                id: 'window',
                title: 'Database upgrade',
                body: 'Upgrade',
                start: '2026-06-10T02:00:00Z',
                createdAt: 0,
                updatedAt: 0,
              }
        }
        monitors={[]}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

const windowBeforeEdit = {
  id: 'win',
  title: 'Database upgrade',
  body: 'Original window',
  start: '2026-06-10T02:00:00Z',
  createdAt: 0,
  updatedAt: 0,
};

function ConflictSession({ remove }: { remove: boolean }) {
  const [dialog, dispatch] = useReducer(
    dialogStep<Maintenance>,
    dialogStep<Maintenance>(CLOSED_DIALOG, { type: 'open', target: windowBeforeEdit }),
  );
  const { data } = useQuery({
    queryKey: qk.operatorSnapshot,
    queryFn: async () => (await (await fetch('/snapshot')).json()) as Snapshot,
    initialData: {
      monitors: [],
      groups: {},
      state: null,
      maintenances: [windowBeforeEdit],
      announcements: [],
    },
    staleTime: Infinity,
  });
  const props = {
    open: dialog.status === 'open',
    maintenance: dialog.target,
    onClose: () => dispatch({ type: 'close' }),
  };
  return (
    <>
      <p>{data.maintenances[0]?.body}</p>
      <button onClick={() => dispatch({ type: 'open', target: data.maintenances[0] })}>
        Reopen
      </button>
      {remove ? (
        <DeleteMaintenanceDialog key={dialog.key} {...props} />
      ) : (
        <MaintenanceFormDialog key={dialog.key} {...props} monitors={[]} />
      )}
    </>
  );
}

it.each(['Save', 'Delete'] as const)(
  'shows a stale %s conflict and retries from a fresh snapshot',
  async (action) => {
    const newer = { ...windowBeforeEdit, body: 'Newer window', updatedAt: 1 };
    const message = 'Maintenance window changed. Close and reopen the dialog to try again.';
    const retryMessage = 'This dialog still shows an older version of the window.';
    let refusals = 0;
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      if (!init?.method) return Response.json({ maintenances: [newer] });
      const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      if (!isJsonObject(body) || body.expected === undefined) {
        return Response.json({ error: 'Snapshot version missing' }, { status: 400 });
      }
      if (body.expected !== newer.updatedAt)
        return Response.json({ error: refusals++ === 0 ? message : retryMessage }, { status: 409 });
      return action === 'Save'
        ? Response.json({ ...newer, updatedAt: 2 })
        : new Response(null, { status: 204 });
    });
    renderWithProviders(<ConflictSession remove={action === 'Delete'} />);
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', message);
    expect(await screen.findByText('Newer window')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(await screen.findByText(retryMessage)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    if (action === 'Save')
      expect(screen.getByLabelText('Description')).toHaveProperty('value', 'Newer window');
    fireEvent.click(screen.getByRole('button', { name: action }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  },
);

it.each([true, false])(
  'shows a failed submit and clears it after close and reopen (create=%s)',
  async (create) => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: 'Changes are temporarily unavailable' }, { status: 503 }),
    );
    renderWithProviders(<DialogSession create={create} />);
    const save = async () => {
      if (create) {
        fireEvent.change(screen.getByLabelText('Description'), {
          target: { value: 'Database upgrade' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Select start date' }));
        fireEvent.click(await screen.findByRole('button', { name: /15th,/ }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    };
    await save();
    expect(await screen.findByText('Changes are temporarily unavailable')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('Changes are temporarily unavailable')).toBeNull();
    await save();
    expect(await screen.findByText('Changes are temporarily unavailable')).toBeTruthy();
    fireEvent.click(screen.getByText('Close externally'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('Changes are temporarily unavailable')).toBeNull();
  },
);
