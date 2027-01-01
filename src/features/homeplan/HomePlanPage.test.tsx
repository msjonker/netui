import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import type { DhcpLeases } from '../../api/types';
import { fixtures } from '../../../test/fixtures';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { applyReviewed, review as openReview } from '../../../test/applyFlow';
import { pick } from '../../../test/dom';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

// The VM's VLAN recording (lan 10.232.1.0/24, iot 10.232.20.0/24) plus a TV and a camera on the LAN.
beforeEach(() => {
  resetRouter({}, 'vlan');
  sessionStorage.clear();
  localStorage.removeItem('netui.networkPurposes');
  router.overrides.push((c) => {
    if (c.object !== 'luci-rpc' || c.method !== 'getDHCPLeases') return undefined;
    const l: DhcpLeases = fixtures.leases();
    l.dhcp_leases.push({ hostname: 'living-room-tv', ipaddr: '10.232.1.80', macaddr: 'AA:00:00:00:00:80', expires: 4000 } as never);
    l.dhcp_leases.push({ hostname: 'doorbell-camera', ipaddr: '10.232.1.81', macaddr: 'AA:00:00:00:00:81', expires: 4000 } as never);
    return l;
  });
});

describe('Split up my network', () => {
  it('walks from groups to a review and sets it up', async () => {
    renderApp('#/settings/networks/plan');
    const groups = (await screen.findByRole('heading', { name: 'Which Groups Do You Want?' })).closest('section')!;
    // Cameras is never switched on for you (it takes the internet away); the recording's IoT network counts as Smart Home.
    await waitFor(() => expect(within(groups).getByRole('switch', { name: 'Smart Home' })).toHaveProperty('checked', true));
    expect(within(groups).getByRole('switch', { name: 'Cameras' })).toHaveProperty('checked', false);
    expect((within(groups).getByRole('combobox', { name: 'Network for Smart Home' }) as HTMLSelectElement).value).toBe('iot');
    // The recording's IoT network sits in the LAN's firewall zone: the marks say what is, not what a group promises.
    expect(groups.textContent).toMatch(/Yes: It reaches you/);
    // What each group lets through is drawn as marks; the one thing to know about Cameras stays in words.
    expect(groups.textContent).toMatch(/CamerasCameras you watch at homeNo: InternetYes: You reach itNo: It reaches you/);
    expect(groups.textContent).toMatch(/Not for cameras that work through a phone app/);
    fireEvent.click(within(groups).getByRole('switch', { name: 'Cameras' }));
    fireEvent.click(within(groups).getByRole('switch', { name: 'Guests' }));
    fireEvent.click(within(groups).getByRole('button', { name: 'Next' }));

    const devices = (await screen.findByRole('heading', { name: 'Where Does Each Device Go?' })).closest('section')!;
    expect((within(devices).getByRole('combobox', { name: 'Group for living-room-tv' }) as HTMLSelectElement).value).toBe('smart');
    // A camera stays with the gadgets until its owner says it needs no internet; its row says so.
    const camera = within(devices).getByRole('combobox', { name: 'Group for doorbell-camera' }) as HTMLSelectElement;
    expect(camera.value).toBe('smart');
    // The one thing to know about Cameras is said once, on its column.
    expect(within(devices).getByRole('region', { name: 'Cameras' }).textContent).toMatch(/No internet here: only for cameras watched at home/);
    // The board has a column per group; the TV sits under Smart Home, marked as moving from the LAN.
    const smart = within(devices).getByRole('region', { name: 'Smart Home' });
    expect(smart.textContent).toMatch(/living-room-tv/);
    expect(smart.textContent).toMatch(/Moves from LAN/);
    pick(devices, 'Group for doorbell-camera', 'cameras');
    expect(within(devices).getByRole('region', { name: 'Cameras' }).textContent).toMatch(/doorbell-camera/);
    fireEvent.click(within(devices).getByRole('button', { name: 'Next' }));

    const extras = (await screen.findByRole('heading', { name: 'Extras' })).closest('section')!;
    // The casting helper is offered as an install, not as small print.
    expect(within((await screen.findByRole('heading', { name: 'Casting and Finding Gadgets' })).closest('section')!).getByRole('button', { name: 'Install' })).toBeTruthy();
    // What is open on the network that was there is offered to be closed, on unless turned off.
    const off = screen.getByRole('heading', { name: 'Close Off IoT' }).closest('section')!;
    expect(within(off).getByRole('switch', { name: 'Stop IoT from reaching LAN' })).toHaveProperty('checked', true);
    expect(off.textContent).toMatch(/gets a firewall zone of its own: it shares one with LAN now/);
    // (jsdom's address is no router address: which network this browser is on is not known, so the router stays open to it.)
    const settings = within(off).getByRole('switch', { name: 'Close the router’s settings to IoT' });
    expect(settings).toHaveProperty('disabled', true);
    expect(settings).toHaveProperty('checked', false);
    expect(off.textContent).toMatch(/cannot tell which network you are on/);
    // No wired device moves here: the switch for that is not shown.
    expect(within(extras).queryByRole('switch', { name: 'Move wired devices with their cable port' })).toBeNull();
    fireEvent.click(within(extras).getByRole('button', { name: 'Next' }));

    const review = (await screen.findByRole('heading', { name: 'Review' })).closest('section')!;
    // The recording's IoT network is the smart home already: the TV moves there.
    // The review is a picture of the result: a card per network, with what moves in.
    expect(within(review).getByRole('region', { name: 'Cameras' }).textContent).toMatch(/New/);
    expect(within(review).getByRole('region', { name: 'Cameras' }).textContent).toMatch(/doorbell-camera/);
    const home = within(review).getByRole('region', { name: 'Smart Home' });
    expect(home.textContent).toMatch(/Yours already/);
    expect(home.textContent).toMatch(/living-room-tv/);
    expect(within(review).queryByRole('region', { name: 'Guests' })).toBeNull();
    // Devices someone put on IoT stay there unless moved by hand: nothing moves into Main.
    expect(within(review).getByRole('region', { name: 'Main' }).textContent).not.toMatch(/netui-client-phone/);
    expect(review.textContent).toMatch(/Partly: Apps will not find gadgets yet/);
    // Out of the LAN's zone, IoT needs a way in from there, like the new Cameras network.
    expect(review.textContent).toMatch(/Yes: Main reaches Smart Home/);
    expect(review.textContent).toMatch(/Yes: Main reaches Cameras/);
    expect(home.textContent).toMatch(/Yes: You reach itNo: It reaches you/);
    expect(home.textContent).toMatch(/Still open: IoT can open this router's settings page and SSH/);
    fireEvent.click(within(review).getByRole('button', { name: 'Set It Up' }));
    const dialog = await openReview();
    expect(dialog.textContent).toMatch(/IoT can no longer reach LAN\./);
    expect(dialog.textContent).toMatch(/Your main network can reach Cameras and Smart Home; they cannot reach your main network\./);
    await applyReviewed();

    const zones = Object.values(router.configs.firewall!).filter((x) => x['.type'] === 'zone');
    expect(zones.find((z) => z.name === 'lan')!.network).toEqual(['lan']);
    expect(zones.find((z) => z.name === 'iot')).toMatchObject({ network: ['iot'], forward: 'REJECT' });

    expect(router.configs.network!.smarthome).toBeUndefined();
    expect(router.configs.network!.cameras).toMatchObject({ '.type': 'interface' });
    expect(router.configs.network!.guest).toBeUndefined();
    expect(router.configs.firewall!.netui_watch).toBeDefined();
    // Then: how to move the devices, and the Access Map knows what each network is for.
    expect(await screen.findByText(/Now move each device/)).toBeTruthy();
    // A checklist per group: nothing has moved yet.
    const list = (await screen.findByRole('heading', { name: 'Move to Smart Home' })).closest('section')!;
    expect(list.textContent).toMatch(/0 of 1 there/);
    expect(within(list).getByLabelText('Not moved yet')).toBeTruthy();
    // Casting was left without its helper: the page says so, with the install.
    expect(screen.getByRole('heading', { name: 'Casting and Finding Gadgets' })).toBeTruthy();
    // (On the router, so every browser knows.)
    const marks = Object.values(router.configs.firewall!).filter((x) => x['.type'] === 'netui_purpose');
    expect(Object.fromEntries(marks.map((m) => [m.network, m.purpose]))).toEqual({ lan: 'trusted', cameras: 'local', iot: 'smart' });
  }, 20_000);

  it('takes a network of any name for a group, and changes nothing but what it lets through', async () => {
    // "things20": a name netui cannot guess anything from.
    const { iot, ...rest } = router.configs.network!;
    router.configs.network = { ...rest, things20: { ...iot!, '.name': 'things20' } };
    for (const z of Object.values(router.configs.firewall!)) if (z['.type'] === 'zone' && z.name === 'lan') z.network = ['lan', 'things20'];
    const before = structuredClone({ network: router.configs.network, wireless: router.configs.wireless, dhcp: router.configs.dhcp });
    router.overrides.push((c) => {
      if (c.object !== 'network.interface' || c.method !== 'dump') return undefined;
      const d = fixtures.ifaceDump();
      return { interface: d.interface.map((i) => (i.interface === 'iot' ? { ...i, interface: 'things20' } : i)) };
    });
    renderApp('#/settings/networks/plan');
    const groups = (await screen.findByRole('heading', { name: 'Which Groups Do You Want?' })).closest('section')!;
    const which = (await within(groups).findByRole('combobox', { name: 'Network for Smart Home' })) as HTMLSelectElement;
    expect(which.value).toBe('');
    // Nobody is offered the main network, or the same network for two groups.
    expect([...which.options].map((o) => o.value)).toEqual(['', 'things20']);
    pick(groups, 'Network for Smart Home', 'things20');
    expect([...(within(groups).queryByRole('combobox', { name: 'Network for Guests' }) as HTMLSelectElement | null)?.options ?? []].map((o) => o.value)).not.toContain('things20');
    fireEvent.click(within(groups).getByRole('switch', { name: 'Guests' }));
    fireEvent.click(within(groups).getByRole('button', { name: 'Next' }));
    const devices = (await screen.findByRole('heading', { name: 'Where Does Each Device Go?' })).closest('section')!;
    // Nothing has to move: both gadgets may stay on the LAN.
    pick(devices, 'Group for living-room-tv', 'family');
    pick(devices, 'Group for doorbell-camera', 'family');
    fireEvent.click(within(devices).getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Close Off things20' });
    fireEvent.click(within((await screen.findByRole('heading', { name: 'Extras' })).closest('section')!).getByRole('button', { name: 'Next' }));
    const review = (await screen.findByRole('heading', { name: 'Review' })).closest('section')!;
    expect(review.textContent).not.toMatch(/WiFi restarts/);
    fireEvent.click(within(review).getByRole('button', { name: 'Set It Up' }));
    await applyReviewed();
    expect({ network: router.configs.network, wireless: router.configs.wireless, dhcp: router.configs.dhcp }).toEqual(before);
    expect(router.configs.firewall!.netui_purpose_things20).toMatchObject({ network: 'things20', purpose: 'smart' });
    expect(router.configs.firewall!.netui_share_all_1).toMatchObject({ src: 'lan', dest: 'things20', target: 'ACCEPT' });
  }, 20_000);

  it('leaves a network alone when its group is switched off', async () => {
    renderApp('#/settings/networks/plan');
    const groups = (await screen.findByRole('heading', { name: 'Which Groups Do You Want?' })).closest('section')!;
    await within(groups).findByRole('combobox', { name: 'Network for Smart Home' });
    fireEvent.click(within(groups).getByRole('switch', { name: 'Smart Home' }));
    fireEvent.click(within(groups).getByRole('button', { name: 'Next' }));
    fireEvent.click(within((await screen.findByRole('heading', { name: 'Where Does Each Device Go?' })).closest('section')!).getByRole('button', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Extras' });
    expect(screen.queryByRole('heading', { name: 'Close Off IoT' })).toBeNull();
  }, 20_000);
});
