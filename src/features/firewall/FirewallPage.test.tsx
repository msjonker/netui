import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { resetRouter, router } from '../../../test/fakeRouter';
import { renderApp } from '../../../test/renderApp';
import { pick, type } from '../../../test/dom';
import { applyReviewed, review } from '../../../test/applyFlow';

vi.mock('../../api/ubus', async (orig) => (await import('../../../test/fakeRouter')).fakeUbusModule(await orig()));

const redirects = () => Object.values(router.configs.firewall!).filter((s) => s['.type'] === 'redirect');
const ofType = (t: string) => Object.values(router.configs.firewall!).filter((s) => s['.type'] === t);

async function openTab(name: string) {
  renderApp('#/settings/security');
  fireEvent.click(await screen.findByRole('tab', { name }));
}

beforeEach(() => {
  resetRouter();
});

describe('Firewall & Security', () => {
  it('lists the recorded port forward with the device behind it', async () => {
    await openTab('Port Forwarding');
    const row = (await screen.findByText('Web server')).closest('tr')!;
    expect(row.textContent).toContain('8080');
    expect(row.textContent).toContain('10.231.1.128:80');
    // The device's name comes with the client list, which may arrive after the forwards.
    await waitFor(() => expect(row.textContent).toContain('laptop'));
  });

  it('creates a port forward into the LAN zone', async () => {
    await openTab('Port Forwarding');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Port Forward' }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Port Forward' });
    type(drawer, 'Name', 'Game');
    pick(drawer, 'Protocol', 'udp');
    type(drawer, 'External port', '27015');
    type(drawer, 'Device IP', '10.231.1.192');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));

    await applyReviewed();
    // dest_port is left out when it matches: fw4 defaults it to src_dport.
    expect(redirects()).toContainEqual(
      expect.objectContaining({
        name: 'Game',
        proto: 'udp',
        src: 'wan',
        src_dport: '27015',
        dest: 'lan',
        dest_ip: '10.231.1.192',
        target: 'DNAT',
      }),
    );
  });

  it('keeps a device port that starts like the external one while it is typed', async () => {
    await openTab('Port Forwarding');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Port Forward' }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Port Forward' });
    type(drawer, 'Name', 'Web');
    type(drawer, 'External port', '80');
    type(drawer, 'Device IP', '10.231.1.192');
    const port = within(drawer).getByLabelText('Device port') as HTMLInputElement;
    for (const typed of ['8', '80', '808', '8080']) {
      fireEvent.input(port, { target: { value: typed } });
      await waitFor(() => expect(port.value).toBe(typed));
    }
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));
    await applyReviewed();
    expect(redirects()).toContainEqual(expect.objectContaining({ name: 'Web', src_dport: '80', dest_port: '8080' }));
  });

  it('shows a forward to the same port with the device port empty, and lets it follow', async () => {
    const web = redirects().find((r) => r.name === 'Web server')!;
    router.configs.firewall![web['.name']] = { ...web, src_dport: '443', dest_port: '443' };
    await openTab('Port Forwarding');
    fireEvent.click(await screen.findByText('Web server'));
    const drawer = await screen.findByRole('complementary', { name: 'Web server' });
    expect((within(drawer).getByLabelText('Device port') as HTMLInputElement).value).toBe('');
    type(drawer, 'External port', '8443');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Apply Changes' }));
    await applyReviewed();
    const after = redirects().find((r) => r.name === 'Web server')!;
    expect(after.src_dport).toBe('8443');
    expect(after.dest_port).toBeUndefined();
  });

  it('shows errors only after the first submit of a new rule', async () => {
    await openTab('Port Forwarding');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Port Forward' }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Port Forward' });
    expect(within(drawer).queryAllByRole('alert')).toHaveLength(0);

    type(drawer, 'Device IP', '10.231.1.2');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));

    expect(within(drawer).getAllByRole('alert').length).toBeGreaterThan(0);
    expect(router.writes()).toHaveLength(0);
  });

  it('removes a port forward after confirmation', async () => {
    await openTab('Port Forwarding');
    fireEvent.click(await screen.findByText('Web server'));
    const drawer = await screen.findByRole('complementary', { name: 'Web server' });
    fireEvent.click(within(drawer).getByRole('button', { name: /Remove/ }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: /Remove/ })).getByRole('button', { name: 'Remove' }));

    await applyReviewed();
    expect(redirects()).toHaveLength(0);
  });

  it('turns the DMZ on for a device, around the router\'s ports and the forwards, and off again', async () => {
    await openTab('Port Forwarding');
    const card = (await screen.findByRole('heading', { name: 'DMZ' })).closest('section')!;
    pick(card, 'Device', '10.231.1.128');
    fireEvent.click(within(card).getByRole('button', { name: 'Turn On' }));
    await applyReviewed();
    const dmz = () => redirects().filter((r) => r.name === 'netui: DMZ');
    expect(dmz().map((r) => [r.src_dport, r.dest_ip, r.dest])).toEqual([
      ['1-67', '10.231.1.128', 'lan'],
      ['69-8079', '10.231.1.128', 'lan'],
      ['8081-65535', '10.231.1.128', 'lan'],
    ]);
    // Still one port forward in the list: the DMZ is not one.
    expect(screen.getAllByRole('row')).toHaveLength(2);

    fireEvent.click(await within(card).findByRole('button', { name: 'Turn Off' }));
    await applyReviewed();
    expect(dmz()).toHaveLength(0);
  });

  it('blocks LAN from the internet from the zone matrix', async () => {
    renderApp('#/settings/security/policies');
    fireEvent.click(await screen.findByRole('button', { name: 'LAN to Internet: Allow' }));
    const dialog = await screen.findByRole('dialog', { name: 'LAN → Internet' });
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Block' }));
    expect(dialog.textContent).toContain('lose internet access');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Block' }));

    await applyReviewed();
    expect(ofType('forwarding')).toEqual([]);
    expect(await screen.findByRole('button', { name: 'LAN to Internet: Block' })).toBeTruthy();
  });

  it('keeps internet sources locked and asks before closing the router', async () => {
    renderApp('#/settings/security/policies');
    fireEvent.click(await screen.findByRole('button', { name: 'Internet to LAN: Custom' }));
    const locked = await screen.findByRole('dialog', { name: 'Internet → LAN' });
    expect(locked.textContent).toContain('Port Forwarding');
    expect(within(locked).queryByRole('tab', { name: 'Allow' })).toBeNull();
    fireEvent.click(within(locked).getByRole('button', { name: 'Done' }));

    fireEvent.click(await screen.findByRole('button', { name: 'LAN to Router: Allow' }));
    const dialog = await screen.findByRole('dialog', { name: 'LAN → Router' });
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Block' }));
    // jsdom's hostname is no router address: netui cannot tell where the browser is.
    const go = within(dialog).getByRole('button', { name: 'Block' });
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I understand/ }));
    fireEvent.click(go);

    await applyReviewed();
    const lan = ofType('zone').find((z) => z.name === 'lan')!;
    expect(lan.input).toBe('REJECT');
    expect(ofType('rule').map((r) => r.name)).toEqual(expect.arrayContaining(['Allow-lan-DHCP', 'Allow-lan-DNS']));
  });

  it('turns off ping from the internet', async () => {
    renderApp('#/settings/security/policies');
    fireEvent.click(await screen.findByRole('switch', { name: 'Respond to ping from the internet' }));
    await applyReviewed();
    expect(ofType('rule').find((r) => r.name === 'Allow-Ping')!.enabled).toBe('0');
  });

  it('creates a scheduled block rule for a client', async () => {
    await openTab('Traffic Rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Traffic Rule' }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Traffic Rule' });
    type(drawer, 'Name', 'Laptop bedtime');
    pick(drawer, 'Source', 'devices');
    fireEvent.click(within(drawer).getByRole('checkbox', { name: /laptop/ }));
    pick(drawer, 'Schedule', 'custom');
    for (const d of ['Mon', 'Tue', 'Wed']) fireEvent.click(within(drawer).getByRole('button', { name: d }));
    type(drawer, 'From', '21:00');
    type(drawer, 'Until', '07:00');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));

    await applyReviewed();
    expect(ofType('rule')).toContainEqual(
      expect.objectContaining({
        name: 'netui: rule Laptop bedtime',
        src: '*',
        src_mac: ['02:4E:55:00:01:10'],
        dest: 'wan',
        proto: 'all',
        target: 'REJECT',
        weekdays: 'Mon Tue Wed',
        start_time: '21:00',
        stop_time: '07:00',
      }),
    );
    const row = (await screen.findByText('Laptop bedtime')).closest('tr')!;
    expect(row.textContent).toContain('laptop');
    expect(row.textContent).toContain('Mon-Wed 21:00-07:00');
  });

  it('sends a rule to a device by its fixed address', async () => {
    await openTab('Traffic Rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Traffic Rule' }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Traffic Rule' });
    type(drawer, 'Name', 'No laptop');
    pick(drawer, 'Destination', 'devices');
    const laptop = within(drawer).getByRole('checkbox', { name: /laptop/ });
    expect(laptop.closest('label')!.textContent).toContain('10.231.1.50');
    fireEvent.click(laptop);
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));
    await applyReviewed();
    expect(ofType('rule')).toContainEqual(expect.objectContaining({ name: 'netui: rule No laptop', dest: '*', dest_ip: ['10.231.1.50'] }));
    const row = (await screen.findByText('No laptop')).closest('tr')!;
    expect(row.textContent).toContain('laptop');
    expect(row.hasAttribute('data-clickable')).toBe(true);
  });

  it('keeps a port forward’s device at its address with one click', async () => {
    router.configs.firewall!.pf_game = {
      '.name': 'pf_game', '.type': 'redirect', '.anonymous': true, '.index': 99,
      name: 'Game', src: 'wan', src_dport: '3074', dest: 'lan', dest_ip: '10.231.1.192', dest_port: '3074', proto: 'udp', target: 'DNAT',
    } as never;
    router.configs.firewall!.pf_gone = {
      '.name': 'pf_gone', '.type': 'redirect', '.anonymous': true, '.index': 100,
      name: 'Gone', src: 'wan', src_dport: '80', dest: 'lan', dest_ip: '10.231.1.77', dest_port: '80', proto: 'tcp', target: 'DNAT',
    } as never;
    await openTab('Port Forwarding');
    expect((await screen.findByText('Gone')).closest('tr')!.textContent).toContain('No device');
    const row = screen.getByText('Game').closest('tr')!;
    expect(row.textContent).toContain('Not fixed');
    fireEvent.click(await within(row).findByRole('button', { name: /^Keep for / }));
    expect((await review()).textContent).toMatch(/keeps 10\.231\.1\.192 from now on, so this port forward keeps reaching it/);
    await applyReviewed();
    const hosts = Object.values(router.configs.dhcp!).filter((x) => x['.type'] === 'host');
    expect(hosts).toContainEqual(expect.objectContaining({ mac: ['DA:A1:19:00:01:11'], ip: '10.231.1.192' }));
    await waitFor(() => expect(screen.getByText('Game').closest('tr')!.textContent).not.toContain('Not fixed'));
  });

  it('names the device behind an address, and a share by today’s names', async () => {
    const fw = router.configs.firewall!;
    fw.r_ip = { '.name': 'r_ip', '.type': 'rule', '.anonymous': true, '.index': 98, name: 'netui: rule To laptop', src: 'lan', dest: '*', dest_ip: ['10.231.1.192'], proto: 'all', target: 'REJECT' } as never;
    fw.netui_share_print_1 = {
      '.name': 'netui_share_print_1', '.type': 'rule', '.anonymous': false, '.index': 99,
      name: 'old-name can print and scan on LAN', src: 'lan', src_mac: ['02:4E:55:00:01:10'], dest: 'lan', proto: 'tcp', target: 'ACCEPT',
    } as never;
    await openTab('Traffic Rules');
    const row = (await screen.findByText('To laptop')).closest('tr')!;
    expect(row.textContent).toContain('10.231.1.192');
    expect(row.textContent).toContain('netui-client-phone');
    expect(await screen.findByText('laptop can print and scan on LAN')).toBeTruthy();
    expect(screen.queryByText('old-name can print and scan on LAN')).toBeNull();
  });

  it('edits a rule made in LuCI in place, under its own name', async () => {
    router.configs.firewall!.luci_kids = {
      '.name': 'luci_kids', '.type': 'rule', '.anonymous': true, '.index': 97,
      name: 'Kids-no-internet', src: 'lan', dest: 'wan', proto: 'all', target: 'DROP',
    } as never;
    await openTab('Traffic Rules');
    const row = (await screen.findByText('Kids-no-internet')).closest('tr')!;
    expect(row.hasAttribute('data-clickable')).toBe(true);
    fireEvent.click(row);
    const drawer = await screen.findByRole('complementary', { name: 'Kids-no-internet' });
    fireEvent.click(within(drawer).getByRole('switch', { name: 'Enabled' }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Apply Changes' }));
    await applyReviewed();
    expect(router.configs.firewall!.luci_kids).toMatchObject({ name: 'Kids-no-internet', target: 'DROP', enabled: '0' });
  });

  it('points a share to the Sharing tab', async () => {
    router.configs.firewall!.netui_share_print_1 = {
      '.name': 'netui_share_print_1', '.type': 'rule', '.anonymous': false, '.index': 99,
      name: 'IoT can print and scan on laptop', src: 'lan', dest: 'lan', dest_ip: ['10.231.1.50'], proto: 'tcp', target: 'ACCEPT',
    } as never;
    await openTab('Traffic Rules');
    // Said with today's names: the rule's source is the LAN zone.
    const row = (await screen.findByText('LAN can print and scan on laptop')).closest('tr')!;
    expect(row.hasAttribute('data-clickable')).toBe(false);
    expect(within(row).getByRole('link', { name: /Change in Sharing/ }).getAttribute('href')).toMatch(/sharing$/);
  });

  it('lists rules made elsewhere read-only', async () => {
    await openTab('Traffic Rules');
    const row = (await screen.findByText('Allow-ISAKMP')).closest('tr')!;
    expect(row.hasAttribute('data-clickable')).toBe(false);
    expect(within(row).getByRole('link', { name: /Edit in LuCI/ })).toBeTruthy();
  });

  it('enables family filtering on a network', async () => {
    await openTab('Ad Blocking & Filtering');
    pick(document.body, 'Content filter for LAN', 'family');

    await applyReviewed();
    expect(router.configs.dhcp!.lan!.dhcp_option).toEqual(['6,1.1.1.3,1.0.0.3']);
    expect(router.configs.dhcp!.lan!.dns).toEqual(['2606:4700:4700::1113', '2606:4700:4700::1003']);
    expect(ofType('rule')).toContainEqual(
      expect.objectContaining({ name: 'netui: filter lan', src: 'lan', dest: 'wan', dest_port: ['53', '853'], target: 'REJECT' }),
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Content filter for LAN' })).toHaveProperty('value', 'family'));
  });

  it('switches off the router-DNS redirect of a filtered network, and on again', async () => {
    router.configs.firewall!.netui_dns_lan = {
      '.name': 'netui_dns_lan',
      '.type': 'redirect',
      '.anonymous': false,
      '.index': 99,
      name: 'netui: router DNS (lan)',
      src: 'lan',
      src_dport: '53',
      dest_port: '53',
      proto: ['tcp', 'udp'],
      target: 'DNAT',
      family: 'any',
    };
    await openTab('Ad Blocking & Filtering');
    pick(document.body, 'Content filter for LAN', 'family');
    await applyReviewed();
    expect(router.configs.firewall!.netui_dns_lan).toMatchObject({ enabled: '0' });

    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Content filter for LAN' })).toHaveProperty('value', 'family'));
    pick(document.body, 'Content filter for LAN', 'none');
    await applyReviewed();
    expect(router.configs.firewall!.netui_dns_lan!.enabled).toBeUndefined();
  });

  it('goes back to the tab before, the first one included', async () => {
    renderApp('#/settings/security');
    const selected = () => within(screen.getByRole('tab', { name: 'Policies' }).closest('[role="tablist"]') as HTMLElement).getByRole('tab', { selected: true }).textContent;
    fireEvent.click(await screen.findByRole('tab', { name: 'Traffic Rules' }));
    await waitFor(() => expect(selected()).toBe('Traffic Rules'));
    fireEvent.click(screen.getByRole('tab', { name: 'Port Forwarding' }));
    await waitFor(() => expect(selected()).toBe('Port Forwarding'));
    history.back();
    await waitFor(() => expect(selected()).toBe('Traffic Rules'));
    history.back();
    await waitFor(() => expect(selected()).toBe('Policies'));
  });

  it('does not call a rule that only marks traffic a block', async () => {
    router.configs.firewall!.mark = { '.name': 'mark', '.type': 'rule', '.anonymous': true, '.index': 99, name: 'Marked', src: 'lan', dest: '*', proto: 'all', target: 'MARK', set_mark: '1' } as never;
    await openTab('Traffic Rules');
    const row = (await screen.findByText('Marked')).closest('tr')!;
    expect(row.textContent).toContain('Mark');
    expect(row.textContent).not.toContain('Block');
  });

  it('puts a new block ahead of the shares, and says what that means', async () => {
    router.configs.firewall!.netui_share_all_1 = { '.name': 'netui_share_all_1', '.type': 'rule', '.anonymous': false, '.index': 90, name: 'LAN can reach everything on LAN', src: 'lan', dest: 'lan', proto: 'all', target: 'ACCEPT' } as never;
    await openTab('Traffic Rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Add Traffic Rule' }));
    const drawer = await screen.findByRole('complementary', { name: 'Add Traffic Rule' });
    type(drawer, 'Name', 'No laptop');
    pick(drawer, 'Destination', 'devices');
    expect(drawer.textContent).toContain('Blocks IPv4 only');
    fireEvent.click(within(drawer).getByRole('checkbox', { name: /laptop/ }));
    fireEvent.click(within(drawer).getByRole('button', { name: 'Add' }));
    const text = (await review()).textContent!;
    expect(text).toContain('Blocks win over shares');
    expect(text).toContain('Share "LAN can reach everything on LAN" now comes after the block');
    await applyReviewed();
    const order = ofType('rule').sort((a, b) => a['.index'] - b['.index']).map((r) => r.name);
    expect(order.slice(-2)).toEqual(['netui: rule No laptop', 'LAN can reach everything on LAN']);
  });

  it('shows no address mark for the router itself, nor while devices are still being read', async () => {
    const fw = router.configs.firewall!;
    fw.pf_phone = { '.name': 'pf_phone', '.type': 'redirect', '.anonymous': true, '.index': 99, name: 'ToPhone', src: 'wan', src_dport: '3074', dest: 'lan', dest_ip: '10.231.1.192', dest_port: '3074', proto: 'udp', target: 'DNAT' } as never;
    renderApp('#/settings/security/forwards');
    const seen = new Set<string>();
    await waitFor(() => {
      const t = screen.queryByText('ToPhone')?.closest('tr')?.textContent;
      if (t) seen.add(t);
      expect(t).toContain('Not fixed');
    }, { interval: 1 });
    expect([...seen].some((t) => t.includes('No device'))).toBe(false);
  });

  it('covers the VPN service with one rule, and offers to where an older rule misses it', async () => {
    const add = (name: string, type: string, values: object) => {
      const pkg = type === 'interface' || type.startsWith('wireguard') ? 'network' : 'firewall';
      router.configs[pkg]![name] = { '.name': name, '.type': type, '.anonymous': false, '.index': 200 + Object.keys(router.configs[pkg]!).length, ...values } as never;
    };
    add('vpnclient', 'interface', { proto: 'wireguard', addresses: ['10.66.0.2/32'] });
    add('netui_vpnclient_peer', 'wireguard_vpnclient', { allowed_ips: ['0.0.0.0/0'] });
    add('netui_vpnclient_zone', 'zone', { name: 'vpnclient', network: ['vpnclient'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT', masq: '1' });
    add('old', 'rule', { name: 'netui: rule No internet', src: 'lan', dest: 'wan', proto: 'all', target: 'REJECT' });
    await openTab('Traffic Rules');
    const row = (await screen.findByText('No internet')).closest('tr')!;
    await waitFor(() => expect(row.textContent).toContain('WAN only'));
    fireEvent.click(screen.getByRole('button', { name: 'Cover Every Way Out' }));
    await applyReviewed();
    expect(ofType('rule').filter((r) => r.name === 'netui: rule No internet').map((r) => r.dest).sort()).toEqual(['vpnclient', 'wan']);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cover Every Way Out' })).toBeNull());
    // Still one rule to look at.
    const now = screen.getAllByText('No internet');
    expect(now).toHaveLength(1);
    expect(now[0]!.closest('tr')!.textContent).toContain('WAN, VPN Service');
  });
});
