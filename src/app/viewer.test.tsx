import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/preact';
import { resetRouter, router } from '../../test/fakeRouter';
import { recorded, seedDevices } from '../../test/fakeReads/devices';
import { renderApp } from '../../test/renderApp';

vi.mock('../api/ubus', async (orig) => (await import('../../test/fakeRouter')).fakeUbusModule(await orig()));

beforeEach(() => resetRouter());

/** Actions that act at once, without the review of an apply: the router refuses them to a read-only login. */
const ACTIONS: [page: string, ready: string, button: string | RegExp][] = [
  ['#/settings/system', 'Maintenance', 'Restart'],
  ['#/devices', 'Ready to Adopt', 'Adopt'],
];

describe('a read-only login', () => {
  it.each(ACTIONS)('%s: is not offered what the router refuses it', async (page, ready, button) => {
    seedDevices(router, { managed: [recorded.device], pending: [recorded.pending] });
    const buttons = async () => {
      const card = (await screen.findByRole('heading', { name: ready })).closest('section')!;
      await waitFor(() => expect(card.textContent).not.toMatch(/Loading/));
      return within(card);
    };
    renderApp(page);
    await (await buttons()).findAllByRole('button', { name: button });
    cleanup();
    renderApp(page, undefined, { readOnly: true });
    const card = await buttons();
    await waitFor(() => expect(router.calls.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 100));
    expect(card.queryAllByRole('button', { name: button })).toHaveLength(0);
  });
});
