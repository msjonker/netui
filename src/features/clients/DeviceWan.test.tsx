import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, within } from '@testing-library/preact';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { applyReviewed } from '../../../test/applyFlow';
import type { UciConfig, UciGet } from '../../api/types';
import { REPEATER, REPEATER_WIFI, repeaterOverride, TABLET } from '../../../test/repeater';
import { wireless } from '../../../test/wireless';
import { v6RuleName } from '../../model/wanRules';
import mwan3Recorded from '../../../test/fixtures/ubus/bench-v2/gateway.uci.get.mwan3.json';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

const UNNAMED = 'DA:A1:19:00:01:11';

async function openSettings() {
  renderApp('#/clients');
  fireEvent.click(await screen.findByText(UNNAMED.toLowerCase()));
  const drawer = await screen.findByRole('complementary');
  fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
  return drawer;
}

/** The fake router with WAN2 set up (a DHCP WAN2 on a port, enabled in mwan3). */
function withWan2() {
  const mwan3 = structuredClone((mwan3Recorded as UciGet).values) as UciConfig;
  mwan3.wanb!.enabled = '1';
  router.configs.mwan3 = mwan3;
  router.configs.network!.wanb = { '.name': 'wanb', '.type': 'interface', '.anonymous': false, '.index': 99, proto: 'dhcp', device: 'lan4' } as never;
}

beforeEach(() => resetRouter());

describe('a device’s internet connection (multi-WAN)', () => {
  it('is not offered without WAN2', async () => {
    const drawer = await openSettings();
    await within(drawer).findByText('Speed Limit');
    expect(within(drawer).queryByText('Internet Connection')).toBeNull();
  });

  it('pins the device to WAN2 only, with a reservation, through the apply flow', async () => {
    withWan2();
    const drawer = await openSettings();
    const section = (await within(drawer).findByText('Internet Connection')).closest('section, div')!.parentElement! as HTMLElement;
    fireEvent.click(within(section).getByRole('radio', { name: /WAN2 only/ }));
    expect(within(section).getByText(/IPv6 to the internet is off for this device/)).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'Apply' }));
    await applyReviewed();
    const rule = router.configs.mwan3!.devdaa119000111;
    expect(rule).toMatchObject({ '.type': 'rule', src_ip: '10.231.1.192', use_policy: 'wanb_only' });
    const hosts = Object.values(router.configs.dhcp!).filter((s) => s['.type'] === 'host');
    expect(hosts).toContainEqual(expect.objectContaining({ mac: [UNNAMED], ip: '10.231.1.192' }));
    expect(router.configs.firewall!.netui_dev6_daa119000111).toMatchObject({ family: 'ipv6', src_mac: UNNAMED, target: 'REJECT' });
  });

  describe('with a repeater (issue #29)', () => {
    const settingsOf = async (mac: string, known: RegExp) => {
      resetRouter({ wireless: wireless() });
      router.overrides.push(repeaterOverride);
      withWan2();
      renderApp(`#/clients/${mac}`);
      const drawer = await screen.findByRole('complementary');
      await vi.waitFor(() => expect(drawer.textContent).toMatch(known));
      fireEvent.click(within(drawer).getByRole('tab', { name: 'Settings' }));
      fireEvent.click(await within(drawer).findByRole('radio', { name: /WAN2 only/i }));
      return drawer;
    };

    it('says that the IPv6 of a device behind one still uses WAN1', async () => {
      const drawer = await settingsOf(TABLET, /only through extender/);
      await vi.waitFor(() => expect(drawer.textContent).toMatch(/Only its IPv4 uses WAN2\. It is behind extender/));
    });

    it('keeps the repeater itself on WAN2 without asking to apply again', async () => {
      const drawer = await settingsOf(REPEATER, /under its WiFi address/);
      fireEvent.click(within(drawer).getByRole('button', { name: 'Apply' }));
      await applyReviewed();
      expect(router.configs.firewall![v6RuleName(REPEATER_WIFI)]).toBeDefined();
      // Opened again, nothing is left to apply.
      cleanup();
      renderApp(`#/clients/${REPEATER}`);
      const again = await screen.findByRole('complementary');
      await vi.waitFor(() => expect(again.textContent).toMatch(/under its WiFi address/));
      fireEvent.click(within(again).getByRole('tab', { name: 'Settings' }));
      await vi.waitFor(() => expect((within(again).getByRole('radio', { name: /WAN2 only/i }) as HTMLInputElement).checked).toBe(true));
      expect(again.textContent).not.toMatch(/Apply again/);
    });
  });
});
