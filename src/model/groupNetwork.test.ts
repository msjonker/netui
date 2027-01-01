import { describe, expect, it } from 'vitest';
import { wrxFixtures } from '../../test/fixtures';
import { FakeRouter, stageOn } from '../../test/fakeRouter';
import type { UciConfig, UciSection, UciValue } from '../api/types';
import { isolationChecks, net, pathBetween, type AccessContext } from './access';
import type { Client } from './clients';
import { closeOps, groupCandidates, groupGaps, groupState, type GapKind } from './groupNetwork';
import { closedKinds, existingGroup, GROUPS, planHome, type GroupKey, type HomePlanInput } from './homePlan';
import { localSubnets } from './network';
import { normalizeSwitch } from './ports';
import { zoneList } from './policy';

// The "vlan" recording: an IoT network in a zone of its own, closed as netui makes them.
const v = wrxFixtures('vlan');
type Rows = [name: string, type: string, values: Record<string, UciValue>][];

function setup(edit: (fw: UciConfig) => void = () => {}, clients: Client[] = []): AccessContext {
  const network = v.uci.network();
  const fw = v.uci.firewall();
  edit(fw);
  return { fw, network, wireless: v.uci.wireless(), dhcp: v.uci.dhcp(), subnets: localSubnets(network, fw, v.ifaceDump()), clients };
}
const add = (fw: UciConfig, rows: Rows) => rows.forEach(([name, type, values], i) => (fw[name] = { '.name': name, '.type': type, '.anonymous': false, '.index': 200 + i, ...values } as UciSection));
const zone = (fw: UciConfig, name: string) => Object.values(fw).find((s) => s['.type'] === 'zone' && s.name === name)!;
/** IoT as people make it by hand in a hurry: in the LAN's zone. */
const intoLan = (fw: UciConfig) => {
  for (const s of Object.values(fw)) if ((s['.type'] === 'zone' && s.name === 'iot') || s.src === 'iot' || s.dest === 'iot') delete fw[s['.name']];
  zone(fw, 'lan').network = ['lan', 'iot'];
};

function plan(ctx: AccessContext, k: GroupKey = 'smart', over: Partial<HomePlanInput> = {}) {
  const p = planHome({
    create: [], existing: { [k]: 'iot' }, assign: {}, ssidBase: 'Home', keys: {}, approval: false, counting: false, relay: false, movePorts: true,
    sw: normalizeSwitch(ctx.network!, ctx.fw, v.deviceStatus(), v.board()),
    network: ctx.network!, firewall: ctx.fw, wireless: ctx.wireless, dhcp: ctx.dhcp, subnets: ctx.subnets, clients: ctx.clients, radios: ['radio0'], aps: [],
    access: ctx, uiNetwork: 'lan', ...over,
  });
  if (!p.ok) throw new Error(p.error);
  const r = new FakeRouter({ network: ctx.network!, firewall: ctx.fw, wireless: ctx.wireless!, dhcp: ctx.dhcp! });
  const c = stageOn(r, p.ops);
  return { p, after: { ...ctx, fw: c.firewall!, network: c.network! } as AccessContext, configs: c };
}
const level = (a: string, b: string, ctx: AccessContext) => pathBetween(net(a), net(b), ctx).level;
const warns = (k: GroupKey, ctx: AccessContext) => isolationChecks('iot', GROUPS[k].purpose, ctx, { purposes: { lan: 'trusted', iot: GROUPS[k].purpose } }).filter((c) => c.status === 'warn').map((c) => c.title);

describe('a network taken for a group', () => {
  it('finds nothing to close on one netui made itself', () => {
    const ctx = setup();
    expect(groupGaps('iot', GROUPS.smart, ctx, 'lan')).toEqual([]);
    expect(groupCandidates(ctx)).toEqual(['iot']);
    // The share it lacks, and what the two networks are for.
    expect(plan(ctx).p.ops.map((o) => (o.op === 'add' ? o.name : o.op))).toEqual(['netui_share_all_1', 'netui_purpose_lan', 'netui_purpose_iot']);
  });

  it('closes a forwarding to the main network', () => {
    const ctx = setup((fw) => add(fw, [['back', 'forwarding', { src: 'iot', dest: 'lan' }]]));
    expect(groupState('iot', ctx).reachesYou).toBe('all');
    expect(groupGaps('iot', GROUPS.smart, ctx, 'lan')).toEqual([{ kind: 'networks', networks: ['lan'] }]);
    const { p, after } = plan(ctx);
    expect(p.taken[0]!.state).toEqual({ internet: 'all', youReach: 'all', reachesYou: 'none' });
    expect(level('iot', 'lan', after)).toBe('none');
    expect(warns('smart', after)).toEqual([]);
    // Left open when its owner says so, and then it says so too.
    const kept = plan(ctx, 'smart', { close: { 'iot:networks': false } });
    expect(level('iot', 'lan', kept.after)).toBe('all');
    expect(kept.p.taken[0]).toMatchObject({ closes: [], state: { reachesYou: 'all' }, left: [{ title: 'IoT can start connections to LAN' }] });
  });

  it('gives one that shares the main network’s zone a zone of its own', () => {
    const tv = { mac: 'aa:00:00:00:00:01', name: 'tv', network: 'iot' } as Client;
    const ctx = setup((fw) => {
      intoLan(fw);
      add(fw, [
        ['pf', 'redirect', { name: 'Cam', src: 'wan', src_dport: '8443', dest: 'lan', dest_ip: '192.168.20.9', target: 'DNAT' }],
        ['pf_lan', 'redirect', { name: 'NAS', src: 'wan', src_dport: '9443', dest: 'lan', dest_ip: '192.168.1.9', target: 'DNAT' }],
        ['tv_out', 'rule', { name: 'No internet for the TV', src: 'lan', dest: 'wan', src_mac: [tv.mac.toUpperCase()], proto: 'all', target: 'REJECT' }],
        ['dot', 'rule', { name: 'netui: rule Block DoT', src: 'lan', dest: 'wan', proto: 'tcp', dest_port: '853', target: 'REJECT' }],
        // (Marks packets, blocks nothing: not something the network loses.)
        ['mark', 'rule', { name: 'netui: skip the VPN', src: 'lan', dest: '*', proto: 'all', target: 'MARK', set_mark: '0x1' }],
        ['wgz', 'zone', { name: 'wg', network: ['wg0'], input: 'ACCEPT', output: 'ACCEPT', forward: 'REJECT' }],
        ['wgf', 'forwarding', { src: 'wg', dest: 'lan' }],
      ]);
    }, [tv]);
    const sub = ctx.subnets.find((s) => s.network === 'iot')!;
    ctx.fw.pf!.dest_ip = sub.address.replace(/0$/, '9');
    ctx.network!.wg0 = { '.name': 'wg0', '.type': 'interface', '.anonymous': false, '.index': 99, proto: 'wireguard' } as UciSection;
    expect(groupGaps('iot', GROUPS.smart, ctx, 'lan').map((g) => [g.kind, !!g.needsNetworks])).toEqual([['networks', false], ['router', true]]);

    const { p, after } = plan(ctx);
    const z = zoneList(after.fw, after.network);
    expect(z.find((x) => x.name === 'lan')!.networks).toEqual(['lan']);
    expect(zone(after.fw, 'iot')).toMatchObject({ network: ['iot'], input: 'REJECT', forward: 'REJECT' });
    expect(level('iot', 'lan', after)).toBe('none');
    expect(level('lan', 'iot', after)).toBe('all');
    // (The port forward is its owner's: said, not taken away.)
    expect(warns('smart', after)).toEqual(['The internet can reach IoT']);
    expect(p.taken[0]!.left.map((l) => l.title)).toEqual(['The internet can reach IoT']);
    expect(groupState('iot', after).internet).not.toBe('none');
    // What names its own addresses and devices follows; the rest stays where it was.
    expect(after.fw.pf).toMatchObject({ dest: 'iot' });
    expect(after.fw.pf_lan).toMatchObject({ dest: 'lan' });
    expect(after.fw.tv_out).toMatchObject({ src: 'iot' });
    expect(after.fw.dot).toMatchObject({ src: 'lan' });
    expect(p.taken[0]!.lost).toEqual(['Block DoT']);
    // Someone signed in to the VPN reached it through the LAN's zone, and still does.
    expect(level('wg0', 'iot', after)).toBe('all');

    // Done once: nothing left to do.
    expect(plan(after).p.ops).toEqual([]);
  });

  it('sees a network as open when a rule closes only a port or two', () => {
    // Ad blocking on a real router: fw4 gets a rule for the LAN's zone that refuses DNS over TLS (port 853).
    const extras = { rules: [{ source: 'adblock-fast', name: 'ubus:adblock-fast[*] rule 1', src: 'lan', dest: '*', proto: 'tcp udp', dest_port: '853', target: 'REJECT' }], redirects: [], other: [], files: [], tables: [] };
    const ctx = { ...setup(intoLan), extras } as unknown as AccessContext;
    expect(pathBetween(net('iot'), net('lan'), ctx).level).toBe('some');
    expect(groupState('iot', ctx)).toMatchObject({ reachesYou: 'all', youReach: 'all' });
    expect(groupGaps('iot', GROUPS.smart, ctx, 'lan').map((g) => g.kind)).toEqual(['networks', 'router']);
    // The Access Map's checks say so too, instead of "can reach part of".
    expect(warns('smart', ctx)).toContain('IoT can start connections to LAN');
    const { after } = plan(ctx);
    expect(level('iot', 'lan', after)).toBe('none');

    // Every port closed is closed, whatever else a policy lets through.
    const shut = setup((fw) => {
      intoLan(fw);
      add(fw, [['all', 'rule', { name: 'all ports', src: 'lan', dest: 'lan', proto: ['tcp', 'udp'], target: 'REJECT' }]]);
    });
    expect(groupGaps('iot', GROUPS.smart, shut, 'lan').map((g) => g.kind)).toEqual(['router']);
  });

  it('never closes the router to the network this browser is on, or when it cannot tell', () => {
    const ctx = setup(intoLan);
    for (const [ui, locked] of [['iot', 'here'], [undefined, 'unknown']] as const) {
      expect(groupGaps('iot', GROUPS.smart, ctx, ui).find((g) => g.kind === 'router')).toMatchObject({ locked });
      const { p, after } = plan(ctx, 'smart', { uiNetwork: ui, close: { 'iot:router': true } });
      expect(zone(after.fw, 'iot').input).toBe('ACCEPT');
      expect(level('iot', 'lan', after)).toBe('none');
      expect(p.taken[0]!.left.map((l) => l.title)).toEqual(["IoT can open this router's settings page and SSH"]);
    }
  });

  it('leaves a shared zone as it is when the other networks stay open', () => {
    const ctx = setup(intoLan);
    const gaps = groupGaps('iot', GROUPS.smart, ctx, 'lan');
    expect([...closedKinds('iot', gaps, { 'iot:networks': false })]).toEqual([]);
    const { p, after } = plan(ctx, 'smart', { close: { 'iot:networks': false } });
    expect(zone(after.fw, 'lan').network).toEqual(['lan', 'iot']);
    // And says so: no "cannot reach you".
    expect(p.taken[0]!.state.reachesYou).toBe('all');
    expect(p.reached).toEqual([]);
  });

  it('takes the internet away from cameras only when asked', () => {
    const ctx = setup();
    expect(groupGaps('iot', GROUPS.cameras, ctx, 'lan').map((g) => g.kind)).toEqual(['internet']);
    expect(plan(ctx, 'cameras').p.taken[0]!.state.internet).toBe('all');
    expect(plan(ctx, 'cameras', { close: { 'iot:internet': true } }).p.taken[0]!.state.internet).toBe('none');
    // The same out of a shared zone: the new one comes without a way out.
    const shared = plan(setup(intoLan), 'cameras', { close: { 'iot:internet': true } });
    expect(shared.p.taken[0]!.state).toEqual({ internet: 'none', youReach: 'all', reachesYou: 'none' });
  });

  it('closes Work in both directions', () => {
    const ctx = setup((fw) => add(fw, [['in', 'forwarding', { src: 'lan', dest: 'iot' }], ['back', 'forwarding', { src: 'iot', dest: 'lan' }]]));
    expect(groupGaps('iot', GROUPS.work, ctx, 'lan').map((g) => g.kind)).toEqual(['networks', 'inbound']);
    const { p, after } = plan(ctx, 'work');
    expect([level('iot', 'lan', after), level('lan', 'iot', after)]).toEqual(['none', 'none']);
    expect(p.reached).toEqual([]);
  });

  it('offers no switch for what a rule allows, and names the rule instead', () => {
    const ctx = setup((fw) => add(fw, [['mine', 'rule', { name: 'IoT to LAN', src: 'iot', dest: 'lan', proto: 'all', target: 'ACCEPT' }]]));
    expect(groupGaps('iot', GROUPS.smart, ctx, 'lan')).toEqual([]);
    const { p } = plan(ctx);
    expect(p.taken[0]!.state.reachesYou).toBe('all');
    expect(p.taken[0]!.left[0]!.detail).toMatch(/IoT to LAN/);
  });

  it('puts a network without any zone behind the firewall', () => {
    const ctx = setup((fw) => {
      for (const s of Object.values(fw)) if ((s['.type'] === 'zone' && s.name === 'iot') || s.src === 'iot' || s.dest === 'iot') delete fw[s['.name']];
    });
    expect(groupGaps('iot', GROUPS.smart, ctx, 'lan').map((g) => g.kind)).toEqual(['zone']);
    const { p, after } = plan(ctx);
    expect(p.taken[0]!.state).toEqual({ internet: 'all', youReach: 'all', reachesYou: 'none' });
    expect(warns('smart', after)).toEqual([]);
  });

  it('splits two networks out of one zone, each into its own', () => {
    const ctx = setup((fw) => {
      intoLan(fw);
      zone(fw, 'lan').network = ['lan', 'iot', 'lab'];
    });
    const iot = ctx.network!.iot!;
    ctx.network!.lab = { ...iot, '.name': 'lab' };
    ctx.subnets.push({ network: 'lab', address: '192.168.77.0', prefix: 24, gateway: '192.168.77.1' });
    const { after } = plan(ctx, 'smart', { existing: { smart: 'iot', guests: 'lab' } });
    expect(zone(after.fw, 'lan').network).toEqual(['lan']);
    for (const [a, b] of [['iot', 'lan'], ['lab', 'lan'], ['iot', 'lab'], ['lab', 'iot']] as const) expect([a, b, level(a, b, after)]).toEqual([a, b, 'none']);
  });

  it('picks a free zone name', () => {
    const ctx = setup((fw) => {
      intoLan(fw);
      add(fw, [['other', 'zone', { name: 'iot', network: ['elsewhere'], input: 'REJECT', output: 'ACCEPT', forward: 'REJECT' }]]);
    });
    const { ops } = closeOps('iot', GROUPS.smart, new Set<GapKind>(['networks', 'router']), { fw: ctx.fw, access: ctx });
    expect(ops).toContainEqual(expect.objectContaining({ op: 'add', type: 'zone', values: expect.objectContaining({ name: 'iot2', network: ['iot'] }) }));
  });

  it('does not take a network marked for something else, or the main one, by its name', () => {
    const { network } = setup();
    expect(existingGroup('smart', network!, { iot: 'guests' })).toBeUndefined();
    expect(existingGroup('guests', network!, { iot: 'guests' })).toBe('iot');
    expect(existingGroup('smart', network!, { lan: 'smart' })).toBe('iot');
  });
});
