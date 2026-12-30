import { describe, expect, it } from 'vitest';
import { wrxFixtures } from '../../test/fixtures';
import { fakeKey } from '../../test/fakeReads/vpn';
import { FakeRouter, stageOn } from '../../test/fakeRouter';
import type { UciConfig } from '../api/types';
import { sectionsOfType, type UciOp } from '../api/uci';
import { INTERNET, net, pathBetween, type AccessContext } from './access';
import { allFindings, runChecks } from './health';
import { copyOps, coveredWays, isCopy } from './internetRules';
import { localSubnets } from './network';
import { newTrafficRule, normalizeTrafficRules, removeTrafficRuleOps, trafficRuleOps, type TrafficRuleDraft } from './trafficRules';
import { clientDraft, createClientOps, deleteClientOps, editClientOps, normalizeVpnClient, parseWgConf, type ClientDraft, type WgConf } from './vpnClient';

// With a VPN service the internet is two zones: found on the bench gateway,
// where a rule blocking LAN from the internet stopped nothing at all.
const CONF = parseWgConf(`[Interface]
PrivateKey = ${fakeKey('A')}
Address = 10.66.0.2/32
[Peer]
PublicKey = ${fakeKey('B')}
AllowedIPs = 0.0.0.0/0
Endpoint = vpn.example.net:51820
`) as WgConf;
const ALL: ClientDraft = { enabled: true, mode: 'all', devices: [], killSwitch: true, skip: ['203.0.113.0/24'], sites: [] };

const f = wrxFixtures('vlan');
const start = () => ({ network: f.uci.network(), firewall: f.uci.firewall(), dhcp: f.uci.dhcp() });
type Cfg = ReturnType<typeof start>;
const staged = (c: Cfg, ops: UciOp[]): Cfg => {
  const o = stageOn(new FakeRouter(c), ops);
  return { network: o.network!, firewall: o.firewall!, dhcp: o.dhcp! };
};
const ctx = (c: Cfg) => ({ fw: c.firewall, network: c.network, dhcp: c.dhcp, clients: [], subnets: localSubnets(c.network, c.firewall, f.ifaceDump()) });
const rule = (over: Partial<TrafficRuleDraft> = {}): TrafficRuleDraft => ({ ...newTrafficRule('lan'), name: 'No internet', ...over });
const add = (c: Cfg, d: TrafficRuleDraft) => staged(c, trafficRuleOps(d, undefined, ctx(c)));
const vpnOn = (c: Cfg) => staged(c, createClientOps(CONF, ALL, c));
const copies = (fw: UciConfig) => sectionsOfType(fw, 'rule').filter((s) => isCopy(s['.name'])).map((s) => [s.name, s.src, s.dest, s.target]);
const reach = (c: Cfg, from = 'lan') => pathBetween(net(from), INTERNET, ctx(c) as unknown as AccessContext).level;
const listed = (c: Cfg) => normalizeTrafficRules(ctx(c)).filter((r) => r.managed);

describe('traffic rules to the internet', () => {
  it('are one rule without a VPN service', () => {
    const c = add(start(), rule());
    expect(copies(c.firewall)).toEqual([]);
    expect(coveredWays(listed(c)[0]!.raw, c.firewall, c.network)).toBeUndefined();
    expect(reach(c)).toBe('none');
  });

  it('cover the VPN service too, and show as one', () => {
    const c = add(vpnOn(start()), rule());
    expect(copies(c.firewall)).toEqual([['netui: rule No internet', 'lan', 'vpnclient', 'REJECT']]);
    expect(reach(c)).toBe('none');
    expect(listed(c)).toHaveLength(1);
    expect(coveredWays(listed(c)[0]!.raw, c.firewall, c.network)).toMatchObject({ all: true, zones: [{ name: 'wan' }, { name: 'vpnclient' }] });
  });

  it('follow the VPN service as it comes and goes', () => {
    const before = add(start(), rule());
    const c = vpnOn(before);
    expect(copies(c.firewall)).toHaveLength(1);
    expect(reach(c)).toBe('none');
    const gone = staged(c, deleteClientOps(c));
    expect(gone.firewall).toEqual(before.firewall);
    expect(reach(gone)).toBe('none');
  });

  it('keep their copy the same through edits, and take it with them', () => {
    let c = add(vpnOn(start()), rule());
    const section = listed(c)[0]!.section;
    c = staged(c, trafficRuleOps(rule({ schedule: 'custom', start: '22:00', stop: '06:00' }), section, ctx(c)));
    expect(sectionsOfType(c.firewall, 'rule').find((s) => isCopy(s['.name']))).toMatchObject({ start_time: '22:00', stop_time: '06:00', dest: 'vpnclient' });
    c = staged(c, trafficRuleOps(rule({ enabled: false }), section, ctx(c)));
    expect(reach(c)).toBe('all');
    // To a local network instead: nothing to copy.
    c = staged(c, trafficRuleOps(rule({ dest: 'network', destNetwork: 'iot' }), section, ctx(c)));
    expect(copies(c.firewall)).toEqual([]);
    c = staged(c, trafficRuleOps(rule(), section, ctx(c)));
    expect(copies(c.firewall)).toHaveLength(1);
    c = staged(c, removeTrafficRuleOps(section, ctx(c)));
    expect(copies(c.firewall)).toEqual([]);
    expect(copyOps(c.firewall, c.network)).toEqual([]);
  });

  it('are copied in their own order: an exception stays ahead of the block', () => {
    let c = vpnOn(start());
    const v = normalizeVpnClient(c.network, c.firewall, undefined, undefined, 0, c.dhcp)!;
    c = staged(c, editClientOps(v, { ...clientDraft(v, () => undefined), killSwitch: false }, c));
    // (Named: a new fake router per step gives its anonymous sections the same names again.)
    const web = 'web';
    const op = trafficRuleOps(rule({ name: 'Web', action: 'allow', proto: 'tcp', port: '443' }), undefined, ctx(c));
    c = staged(c, op.map((o) => (o.op === 'add' && !o.name ? { ...o, name: web } : o)));
    c = add(c, rule());
    expect(copies(c.firewall).map((r) => r[3])).toEqual(['ACCEPT', 'REJECT']);
    // One changed in LuCI meanwhile: all are made again.
    c = staged(c, [{ op: 'set', config: 'firewall', section: web, values: { dest_port: '8443' } }]);
    expect(coveredWays(c.firewall[web]!, c.firewall, c.network)!.all).toBe(false);
    c = staged(c, copyOps(c.firewall, c.network));
    expect(copies(c.firewall).map((r) => r[3])).toEqual(['ACCEPT', 'REJECT']);
    expect(copyOps(c.firewall, c.network)).toEqual([]);
  });

  it('Health Check finds rules made before that miss it, and covers them', () => {
    // As netui up to 0.8.0 left it: the rule, then the VPN service, no copy.
    const made = vpnOn(add(start(), rule()));
    const c = staged(made, sectionsOfType(made.firewall, 'rule').filter((s) => isCopy(s['.name'])).map((s): UciOp => ({ op: 'delete', config: 'firewall', section: s['.name'] })));
    expect(reach(c)).toBe('all');
    const find = (x: Cfg) => allFindings(runChecks({ firewall: x.firewall, network: x.network, protocol: 'https:' })).find((y) => y.id === 'internet-rules');
    expect(find(c)).toMatchObject({ severity: 'risk' });
    const fixed = staged(c, find(c)!.fix!.ops);
    expect(find(fixed)).toBeUndefined();
    expect(reach(fixed)).toBe('none');
  });

  it('leaves rules made in LuCI to the zone they name', () => {
    const c = vpnOn(start());
    const l = staged(c, [{ op: 'add', config: 'firewall', type: 'rule', name: 'mail', values: { name: 'No mail', src: 'lan', dest: 'wan', proto: 'tcp', dest_port: '25', target: 'REJECT' } }]);
    expect(copyOps(l.firewall, l.network)).toEqual([]);
    expect(coveredWays(l.firewall.mail!, l.firewall, l.network)).toMatchObject({ all: false, zones: [{ name: 'wan' }] });
  });
});
