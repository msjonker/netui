// A network that was there before Split Up My Network, taken for one of its
// groups: what it lets through now, and the changes that make it what the
// group promises. A network someone made by hand is often open to the main
// one (a forwarding, or the same firewall zone), and nothing may say "it
// cannot reach you" without looking.
//
// Each thing that is open is a gap the owner can close or leave, because
// something may depend on it (a TV playing from a computer). What only a rule
// allows stays: someone made that rule on purpose, and the wizard names it.
//
// A network in a zone with others cannot be closed without closing them too:
// it gets a zone of its own. The rules that name only its own addresses or
// devices go with it; the blocks of the old zone no longer cover it, and are
// named (`lost`).

import type { UciConfig, UciSection, UciValue } from '../api/types';
import { bool, diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { inSubnet, parseCidr } from '../lib/ip';
import { INTERNET, isTunnel, localNetworks, net, pathBetween, THE_ROUTER, wideOpen, type AccessContext, type Level, type Place } from './access';
import { networkLabel } from './network';
import { essentialInputOps, internetZone, policyMatrix, ROUTER, zoneList, type Zone } from './policy';
import { withOps } from './reconnect';

/** What a group promises (the part of homePlan's GroupInfo this needs). */
export interface GroupRules {
  internet: boolean;
  /** The main network reaches everything on it. */
  familyReaches: boolean;
  /** Nothing at home may reach it (Work). */
  closedIn?: boolean;
}

export type GapKind =
  /** It is in no firewall zone: no address, no internet. */
  | 'zone'
  /** It reaches other networks. */
  | 'networks'
  /** Other networks reach it, and should not. */
  | 'inbound'
  /** It reaches the router's settings. */
  | 'router'
  /** It reaches the internet, and should not. */
  | 'internet';

export interface Gap {
  kind: GapKind;
  /** The networks it is about ('networks', 'inbound'). */
  networks: string[];
  /** Cannot be closed from here: this browser comes in through that network, or netui cannot tell. */
  locked?: 'here' | 'unknown';
  /** Can only be closed together with 'networks': the zone is shared. */
  needsNetworks?: boolean;
}

/** What is open now, for the marks on a group. */
export interface GroupState {
  internet: Level;
  youReach: Level;
  reachesYou: Level;
}

export interface CloseContext {
  /** The firewall as the plan leaves it so far; `access` holds everything else. */
  fw: UciConfig;
  access: AccessContext;
}

const at = (c: CloseContext): AccessContext => (c.access.fw === c.fw ? c.access : { ...c.access, fw: c.fw });
const isOn = (s: UciSection) => bool(s.enabled, true);
const main = net('lan');

export function groupState(network: string, ctx: AccessContext): GroupState {
  // ("All" also where a rule closes a port or two: the marks say yes or no, and "partly" is for a share.)
  const level = (from: Place, to: Place): Level => {
    const p = pathBetween(from, to, ctx);
    return wideOpen(p) ? 'all' : p.level;
  };
  return { internet: level(net(network), INTERNET), youReach: level(main, net(network)), reachesYou: level(net(network), main) };
}

/** Networks that can be taken for a group: local, not the main one, not a tunnel. */
export function groupCandidates(ctx: AccessContext): string[] {
  return localNetworks(ctx).filter((n) => n !== 'lan' && !isTunnel(n, ctx) && ctx.subnets.some((s) => s.network === n));
}

/** A network and the IPv6 half some setups give it ("iot6") belong together. */
const isPart = (n: string, network: string) => n === network || n === `${network}6`;
const zonesOf = (fw: UciConfig, network: string, cfg?: UciConfig): Zone[] => zoneList(fw, cfg).filter((z) => z.networks.includes(network));
const ownsZone = (zs: Zone[], network: string) => zs.length === 1 && zs[0]!.networks.every((n) => isPart(n, network));

/** Everything about `network` that is open against the group's promise, closable or not. */
function openings(network: string, g: GroupRules, ctx: AccessContext): Partial<Record<GapKind, string[]>> {
  const me = net(network);
  const others = localNetworks(ctx).filter((n) => n !== network);
  const out: Partial<Record<GapKind, string[]>> = {};
  if (!zonesOf(ctx.fw, network).length) out.zone = [];
  const reach = others.filter((n) => wideOpen(pathBetween(me, net(n), ctx)));
  if (reach.length) out.networks = reach;
  if (g.closedIn) {
    const from = others.filter((n) => wideOpen(pathBetween(net(n), me, ctx)));
    if (from.length) out.inbound = from;
  }
  if (wideOpen(pathBetween(me, THE_ROUTER, ctx))) out.router = [];
  if (!g.internet && ['all', 'some'].includes(pathBetween(me, INTERNET, ctx).level)) out.internet = [];
  return out;
}

const ORDER: GapKind[] = ['zone', 'networks', 'inbound', 'router', 'internet'];

/**
 * What can be closed on a network taken for a group. `uiNetwork` is the one
 * this browser reaches the router through, when known: the router stays open
 * to it, and netui does not guess (a page opened by name).
 */
export function groupGaps(network: string, g: GroupRules, ctx: AccessContext, uiNetwork: string | undefined): Gap[] {
  const before = openings(network, g, ctx);
  const shared = !ownsZone(zonesOf(ctx.fw, network), network);
  // Only what closing it changes: a rule that allows something stays as it is.
  const all = new Set(ORDER);
  const fw = withOps(ctx.fw, 'firewall', closeOps(network, g, all, { fw: ctx.fw, access: ctx }).ops);
  const after = openings(network, g, { ...ctx, fw });
  return ORDER.flatMap((kind): Gap[] => {
    const was = before[kind];
    if (!was) return [];
    const networks = was.filter((n) => !after[kind]?.includes(n));
    if (after[kind] && !networks.length) return [];
    const locked = kind !== 'router' ? undefined : uiNetwork === undefined ? 'unknown' : uiNetwork === network ? 'here' : undefined;
    return [{ kind, networks, ...(locked ? { locked } : {}), ...(shared && kind !== 'networks' && kind !== 'zone' && before.networks ? { needsNetworks: true } : {}) }];
  });
}

/** A free zone name (fw4 takes 11 characters): the network's own when it can be. */
function zoneNameFor(network: string, fw: UciConfig): string {
  const used = new Set(zoneList(fw).map((z) => z.name));
  const base = network.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 11);
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base.slice(0, 11 - String(i).length)}${i}`;
    if (!used.has(name)) return name;
  }
}

/** Ops closing `kinds` on the network, and the blocks that stop covering it when it changes zone. */
export function closeOps(network: string, g: GroupRules, kinds: Set<GapKind>, c: CloseContext): { ops: UciOp[]; lost: string[] } {
  const { fw } = c;
  const ctx = at(c);
  const open = openings(network, g, ctx);
  const want = (k: GapKind) => kinds.has(k) && open[k] !== undefined;
  const zs = zonesOf(fw, network, ctx.network);
  if (!ORDER.some(want)) return { ops: [], lost: [] };
  if (!zs.length) return want('zone') ? ownZone(network, g, kinds, [], c) : { ops: [], lost: [] };
  if (!ownsZone(zs, network)) {
    // Leaving the zone is what closes the networks: without that there is nothing to do here.
    return open.networks && !want('networks') ? { ops: [], lost: [] } : ownZone(network, g, kinds, zs, c);
  }
  const z = zs[0]!;
  const zones = zoneList(fw, ctx.network);
  const internet = new Set(zones.filter((x) => x.internet).map((x) => x.name));
  const forwardings = sectionsOfType(fw, 'forwarding').filter(isOn);
  const drop = (hit: (src: string, dest: string) => boolean) =>
    forwardings.filter((f) => hit(str(f.src) ?? '', str(f.dest) ?? '')).map((f): UciOp => ({ op: 'delete', config: 'firewall', section: f['.name'] }));
  return {
    ops: [
      ...(want('networks') ? drop((s, d) => s === z.name && !internet.has(d)) : []),
      ...(want('inbound') ? drop((s, d) => d === z.name && !internet.has(s)) : []),
      ...(want('internet') ? drop((s, d) => s === z.name && internet.has(d)) : []),
      ...(want('router') ? [...diffSection('firewall', z.section, fw[z.section], { input: 'REJECT' }), ...essentialInputOps(fw, z.name)] : []),
    ],
    lost: [],
  };
}

/** A zone of its own for a network that shares one (or has none). */
function ownZone(network: string, g: GroupRules, kinds: Set<GapKind>, zs: Zone[], c: CloseContext): { ops: UciOp[]; lost: string[] } {
  const { fw } = c;
  const ctx = at(c);
  const name = zoneNameFor(network, fw);
  const old = new Set(zs.map((z) => z.name));
  const zones = zoneList(fw, ctx.network);
  const internet = new Set(zones.filter((z) => z.internet).map((z) => z.name));
  const m = policyMatrix(fw, undefined, ctx.network);
  const add = (type: string, values: Record<string, UciValue>): UciOp => ({ op: 'add', config: 'firewall', type, values });

  const ops: UciOp[] = zs.flatMap((z) => diffSection('firewall', z.section, fw[z.section], { network: z.networks.filter((n) => !isPart(n, network)) }));
  const mine = [...new Set([network, ...zs.flatMap((z) => z.networks.filter((n) => isPart(n, network)))])];
  // The router stays as open as it was unless that is closed too (a browser on this network must not be cut off).
  const open = zs.some((z) => m.cell(z.name, ROUTER).verdict === 'allow') && !kinds.has('router');
  ops.push(add('zone', { name, network: mine, input: open ? 'ACCEPT' : 'REJECT', output: 'ACCEPT', forward: 'REJECT' }));
  if (!open) ops.push(...essentialInputOps(fw, name));

  // The same ways to the internet it had; a network without a zone gets the group's.
  const forwardings = sectionsOfType(fw, 'forwarding').filter(isOn);
  if (g.internet || !kinds.has('internet')) {
    const ways = zs.length ? forwardings.filter((f) => old.has(str(f.src) ?? '') && internet.has(str(f.dest) ?? '')).map((f) => str(f.dest)!) : g.internet ? [internetZone(fw, ctx.network)] : [];
    for (const dest of new Set(ways)) ops.push(add('forwarding', { src: name, dest }));
  }
  // Someone signed in to the VPN who reached it through the old zone still does.
  if (g.familyReaches) {
    const tunnels = zones.filter((z) => !z.internet && !old.has(z.name) && z.networks.length && z.networks.every((n) => isTunnel(n, ctx)));
    for (const t of tunnels) if (forwardings.some((f) => str(f.src) === t.name && old.has(str(f.dest) ?? ''))) ops.push(add('forwarding', { src: t.name, dest: name }));
  }

  const sub = ctx.subnets.find((s) => s.network === network);
  const inNet = (v: string) => {
    const a = parseCidr(v.includes('/') ? v : `${v}/32`);
    return !!sub && !!a && a.prefix >= sub.prefix && inSubnet(a.address, sub.address, sub.prefix);
  };
  const lost: string[] = [];
  for (const s of [...sectionsOfType(fw, 'rule'), ...sectionsOfType(fw, 'redirect')]) {
    const src = list(s.src_ip);
    const macs = list(s.src_mac);
    const own = {
      src: src.length ? src.every(inNet) : macs.length > 0 && macs.every((x) => ctx.clients.some((d) => d.mac.toLowerCase() === x.toLowerCase() && d.network === network)),
      dest: list(s.dest_ip).length > 0 && list(s.dest_ip).every(inNet),
    };
    const values: Record<string, UciValue> = {};
    for (const side of ['src', 'dest'] as const) if (old.has(str(s[side]) ?? '') && own[side]) values[side] = name;
    if (Object.keys(values).length) ops.push({ op: 'set', config: 'firewall', section: s['.name'], values });
    // What the old zone refused its networks, or sent elsewhere (forced DNS), no longer holds for this one.
    const blocks = s['.type'] === 'redirect' || ['REJECT', 'DROP'].includes((str(s.target) ?? 'DROP').toUpperCase());
    const elsewhere = src.length > 0 && !src.some(inNet) && src.every((v) => !v.startsWith('!'));
    if (isOn(s) && blocks && old.has(str(s.src) ?? '') && !own.src && !elsewhere && !macs.length) lost.push((str(s.name) ?? s['.name']).replace(/^netui: (rule )?/, ''));
  }
  return { ops, lost: [...new Set(lost)] };
}

/** "LAN and Guests" */
export const networkNames = (ns: string[]): string => {
  const l = ns.map(networkLabel);
  return l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l.at(-1)}` : (l[0] ?? '');
};
