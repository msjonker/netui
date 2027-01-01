// "Split up my network": the groups most homes want (guests, smart home,
// cameras, work), which known device goes where, and one change that makes
// it so. Everything here is built from what the rest of netui already does:
// networks and VLANs (vlans.ts), WiFi (wifi.ts), shares and the discovery
// relay (sharing.ts), new devices waiting for approval (approval.ts) and
// blocked attempts (blocked.ts). Devices still have to move themselves: a
// WiFi device joins its group's WiFi (QR code), a wired one alone on a port
// gets that port moved and needs its cable plugged in again (a wired device
// never asks for a new address by itself).
//
// A group can also be a network that is there already: its WiFi, devices and
// addresses stay, and what it lets through that the group should not is
// closed where its owner agrees (groupNetwork.ts).

import { addressUsers, keepAddressOps } from './addressUse';
import type { UciConfig, UciValue } from '../api/types';
import type { UciOp } from '../api/uci';
import { isolationChecks, type AccessContext, type Purpose } from './access';
import { approvalNetworkOps } from './approval';
import { watchOps } from './blocked';
import type { Client } from './clients';
import { deviceList, isCamera, suggestGroup, type Assign, type GroupKey } from './deviceGroups';
import { inSubnet } from '../lib/ip';
import { closeOps, groupGaps, groupState, type Gap, type GapKind, type GroupState } from './groupNetwork';
import type { Subnet } from './network';
import { networkLabel } from './network';
import { policyMatrix, zoneOfNetwork } from './policy';
import { canAddVlan, takenVids, type Switch } from './ports';
import { purposeOps, type Purposes } from './purposes';
import { withOps } from './reconnect';
import { discoveryFor, discoveryOps, sharesOf, type Share } from './sharing';
import { createNetworksOps, validateNewNetwork, type NewNetworkDraft } from './vlans';
import { newWlanDraft, wifiKeyFits, wlanOps } from './wifi';

export { deviceList, isCamera, suggestGroup, type Assign, type GroupKey };

export interface GroupInfo {
  key: GroupKey;
  /** Network (and firewall zone) name. */
  name: string;
  label: string;
  /** What goes in it, in two or three words. */
  tagline: string;
  description: string;
  /** The one thing to know before choosing it, where there is one. */
  warn?: string;
  /** The Access Map's check for it. */
  purpose: Purpose;
  internet: boolean;
  /** The main network reaches everything on it (control the TV, watch the camera). */
  familyReaches: boolean;
  /** WiFi devices on it cannot reach each other. */
  isolateClients: boolean;
  /** Your other networks may not reach it either. */
  closedIn?: boolean;
}

export const GROUPS: Record<GroupKey, GroupInfo> = {
  guests: {
    key: 'guests',
    name: 'guests',
    tagline: 'Visitors',
    label: 'Guests',
    description: 'Visitors get the internet and nothing else: not your devices. Guests on the same WiFi band are kept from each other too.',
    purpose: 'guests',
    internet: true,
    familyReaches: false,
    isolateClients: true,
  },
  smart: {
    key: 'smart',
    name: 'smarthome',
    tagline: 'TVs, speakers, plugs',
    label: 'Smart Home',
    description:
      'TVs, speakers, plugs and other gadgets. They get the internet and your own devices can control them, but they cannot start anything with your devices. A gadget that has to reach one of your devices itself (a TV playing from a computer at home) needs a share for that afterwards.',
    purpose: 'smart',
    internet: true,
    familyReaches: true,
    isolateClients: false,
  },
  cameras: {
    key: 'cameras',
    name: 'cameras',
    tagline: 'Cameras you watch at home',
    warn: 'Not for cameras that work through a phone app: those need the internet.',
    label: 'Cameras',
    description:
      'For cameras you watch at home, or that a recorder at home fetches video from: you can reach them, they cannot reach the internet or your devices. A camera or doorbell that works through its maker’s phone app needs the internet and stops working here: put those in Smart Home.',
    purpose: 'local',
    internet: false,
    familyReaches: true,
    isolateClients: false,
  },
  work: {
    key: 'work',
    name: 'work',
    tagline: 'A work computer',
    label: 'Work',
    description: 'A work computer gets the internet, kept apart from everything at home in both directions.',
    purpose: 'work',
    internet: true,
    familyReaches: false,
    isolateClients: false,
    closedIn: true,
  },
};

export const GROUP_ORDER: GroupKey[] = ['smart', 'cameras', 'guests', 'work'];

/** Names people give these networks themselves. */
const ALIASES: Record<GroupKey, string[]> = {
  guests: ['guests', 'guest', 'visitors'],
  smart: ['smarthome', 'iot', 'smart', 'things'],
  cameras: ['cameras', 'camera', 'cctv', 'cams'],
  work: ['work', 'office'],
};

/**
 * The first choice for a device among the groups there are (`targets`): on
 * the main network, what its kind suggests; on a network of one of the
 * groups, that group; anywhere else (a network someone made for a reason),
 * where it is. A camera goes with the gadgets, also when there is a Cameras
 * group: most cameras need the internet for their maker's app, and only the
 * owner knows which do not (isCamera lets the page say so on its row).
 */
export function defaultAssign(c: Client, existing: Partial<Record<GroupKey, string>>, targets: Assign[] = ['family', ...GROUP_ORDER]): Assign | undefined {
  const kind = suggestGroup(c);
  if (kind === undefined) return undefined;
  const wish: Assign = kind === 'cameras' ? 'smart' : kind;
  const here = (Object.entries(existing) as [GroupKey, string][]).find(([, n]) => n === c.network)?.[0];
  if (!c.network || c.network === 'lan') return targets.includes(wish) ? wish : 'family';
  return here ?? 'stay';
}

/** A group's network that is already there: marked for that purpose, or by its name when it is not marked for another. */
export function existingGroup(key: GroupKey, network: UciConfig, purposes: Purposes): string | undefined {
  const g = GROUPS[key];
  const there = (n: string) => n !== 'lan' && network[n]?.['.type'] === 'interface';
  const marked = Object.entries(purposes).find(([n, p]) => p === g.purpose && there(n))?.[0];
  return marked ?? ALIASES[key].find((n) => there(n) && !Object.hasOwn(purposes, n));
}

/** Closed unless the owner says no; the internet only when asked for: a camera that works through an app would stop. */
export const closesByDefault = (kind: GapKind): boolean => kind !== 'internet';
export const gapKey = (network: string, kind: GapKind): string => `${network}:${kind}`;

/** Which gaps of a group's network the plan closes. */
export function closedKinds(network: string, gaps: Gap[], choice: Record<string, boolean>): Set<GapKind> {
  const on = (g: Gap) => !g.locked && (choice[gapKey(network, g.kind)] ?? closesByDefault(g.kind));
  const networks = gaps.some((g) => g.kind === 'networks' && on(g));
  return new Set(gaps.filter((g) => on(g) && (!g.needsNetworks || networks)).map((g) => g.kind));
}

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** A WiFi password that is easy to type: three groups of four. */
export function newPassword(rand: (n: number) => number = (n) => crypto.getRandomValues(new Uint32Array(1))[0]! % n): string {
  return Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ALPHABET[rand(ALPHABET.length)]).join('')).join('-');
}

export interface HomePlanInput {
  /** Groups to create (not those already there). */
  create: GroupKey[];
  /** Already there: group -> network. */
  existing: Partial<Record<GroupKey, string>>;
  /** Device MAC -> where it should be. Unlisted devices, and 'stay', stay. */
  assign: Record<string, Assign>;
  /** "Home": WiFi names become "Home Guests" and so on. */
  ssidBase: string;
  keys: Partial<Record<GroupKey, string>>;
  /** New devices on the main network wait for approval. */
  approval: boolean;
  /** Count what the firewall refuses. */
  counting: boolean;
  /** The discovery relay is installed. */
  relay: boolean;
  /** Move the ports of wired devices alone on one. */
  movePorts: boolean;
  sw: Switch;
  network: UciConfig;
  firewall: UciConfig;
  wireless?: UciConfig;
  dhcp?: UciConfig;
  subnets: Subnet[];
  clients: Client[];
  /** The gateway's radios the new WiFi goes on (wifi-device sections; no 6 GHz: it takes WPA3 only). */
  radios: string[];
  /** The basic WiFi package is installed: it starts no network that has BSS transition on. */
  basicWifi?: boolean;
  /** Every subnet the router is attached to, the internet side included: new networks keep clear of them. */
  attached?: Subnet[];
  /** WiFi names in use. */
  ssids?: string[];
  /** Adopted access points' MACs. */
  aps: string[];
  /** What each network is for, as far as anyone said. */
  purposes?: Purposes;
  /** What the Access Map knows besides the configs here (uplinks, services' own rules). */
  access?: AccessContext;
  /** The network this browser reaches the router through, when known. */
  uiNetwork?: string;
  /** Gaps on the networks already there to close or leave (gapKey); the rest as closesByDefault says. */
  close?: Record<string, boolean>;
}

/** A network that was there already, after the plan. */
export interface TakenNetwork {
  key: GroupKey;
  network: string;
  closes: Gap[];
  state: GroupState;
  /** What the Access Map's checks still find: left by choice, or allowed by a rule. */
  left: { title: string; detail: string }[];
  /** Blocks of the zone it leaves, which no longer cover it. */
  lost: string[];
}

export interface PlannedNetwork {
  key: GroupKey;
  network: string;
  vid?: number;
  address?: string;
  ssid?: string;
  key_?: string;
  created: boolean;
}

export interface Move {
  key: GroupKey | 'family';
  network: string;
  /** WiFi devices: join the group's WiFi. */
  wifi: Client[];
  /** Wired devices whose port moves (plug the cable in again). */
  ports: { client: Client; port: string }[];
  /** Wired devices that cannot be moved from here (behind another switch or an access point). */
  manual: Client[];
  /** Not connected right now: they join the group's WiFi (or get a port) when they are back. */
  away: Client[];
  /** What names a moving device by the address it loses: port forwards, shares, rules, DNS names. */
  breaks: { client: Client; uses: string[] }[];
}

export type HomePlan =
  | { ok: true; ops: UciOp[]; networks: PlannedNetwork[]; moves: Move[]; purposes: Record<string, Purpose>; /** Groups the main network is given a way to by this plan. */ reached: GroupKey[]; /** The networks that were there already. */ taken: TakenNetwork[] }
  | { ok: false; error: string };

/** Free VLAN IDs and subnets for new networks: 20, 30, ... and 192.168.<id>.0/24 where free. */
function addresses(sw: Switch, subnets: Subnet[], n: number): { vid: number; third: number }[] {
  const used = new Set(takenVids(sw));
  // (Any overlap: the internet side may be a /16, or sit inside the /24.)
  const taken = (third: number) => subnets.some((s) => inSubnet(s.address, `192.168.${third}.0`, Math.min(s.prefix, 24)) || inSubnet(`192.168.${third}.0`, s.address, Math.min(s.prefix, 24)));
  const out: { vid: number; third: number }[] = [];
  for (let vid = 20; out.length < n && vid < 4000; vid += 10) {
    if (used.has(vid)) continue;
    let third = vid < 255 ? vid : 200;
    for (let tries = 0; tries < 254 && (taken(third) || out.some((o) => o.third === third)); tries++) third = (third % 254) + 1;
    out.push({ vid, third });
  }
  return out;
}

const bytes = (t: string) => new TextEncoder().encode(t).length;

/** "<base> <label>" within WiFi's 32 bytes: the base gives way, whole characters only. */
export function groupSsid(base: string, label: string): string {
  let b = [...base.trim()];
  while (b.length && bytes(`${b.join('')} ${label}`) > 32) b = b.slice(0, -1);
  return `${b.join('').trim()} ${label}`.trim();
}

/** Ops naming the same section twice (an include added by several parts) keep the first. */
function dedupe(ops: UciOp[]): UciOp[] {
  const seen = new Set<string>();
  return ops.filter((o) => {
    if (o.op !== 'add' || !o.name) return true;
    const k = `${o.config}.${o.name}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function planHome(p: HomePlanInput): HomePlan {
  if (p.sw.unsupported) return { ok: false, error: 'This router’s ports are set up in a way netui cannot change, so it cannot add networks.' };
  if (p.create.length && !canAddVlan(p.sw)) return { ok: false, error: 'The switch has no room for more networks.' };
  if (p.create.length && !p.ssidBase.trim()) return { ok: false, error: 'Give the WiFi a name.' };
  const wifiNames = new Set(p.ssids ?? []);
  for (const k of p.create) {
    const key = p.keys[k] ?? '';
    if (p.radios.length && !wifiKeyFits(key)) return { ok: false, error: `The ${GROUPS[k].label} WiFi password needs 8 to 63 characters.` };
    if (p.network[GROUPS[k].name] || zoneOfNetwork(p.firewall, GROUPS[k].name)) return { ok: false, error: `A network called ${GROUPS[k].name} is already there.` };
    const ssid = groupSsid(p.ssidBase, GROUPS[k].label);
    if (p.radios.length && wifiNames.has(ssid)) return { ok: false, error: `A WiFi called "${ssid}" is already there. Change what the WiFi names start with.` };
    wifiNames.add(ssid);
  }
  const lanZone = zoneOfNetwork(p.firewall, 'lan');
  if (!lanZone) return { ok: false, error: 'The main network (LAN) has no firewall zone.' };

  const attached = p.attached ?? p.subnets;
  const slots = addresses(p.sw, attached, p.create.length);
  const drafts: (NewNetworkDraft & { internet?: boolean })[] = p.create.map((k, i) => {
    const { vid, third } = slots[i]!;
    return {
      name: GROUPS[k].name,
      vid: String(vid),
      address: `192.168.${third}.1`,
      prefix: 24,
      dhcpEnabled: true,
      rangeStart: `192.168.${third}.100`,
      rangeEnd: `192.168.${third}.249`,
      leasetime: '12h',
      isolation: 'isolated',
      allPorts: true,
      internet: GROUPS[k].internet,
    };
  });
  // The checks the Add Network form makes: names free everywhere (zones, DHCP,
  // devices), the VLAN ID free, the subnet clear of every other.
  for (const [i, d] of drafts.entries()) {
    const others = [...attached, ...drafts.slice(0, i).map((o) => ({ network: o.name, address: o.address.replace(/\.\d+$/, '.0'), prefix: o.prefix, gateway: o.address }))];
    const e = validateNewNetwork(d, { sw: p.sw, network: p.network, dhcp: p.dhcp ?? {}, firewall: p.firewall, others });
    const first = Object.values(e)[0];
    if (first) return { ok: false, error: `${GROUPS[p.create[i]!].label}: ${first}` };
  }
  const netOf = (k: Assign): string | undefined =>
    k === 'stay' ? undefined : k === 'family' ? 'lan' : (p.existing[k] ?? (p.create.includes(k) ? GROUPS[k].name : undefined));

  // Devices: WiFi ones join the WiFi; wired ones alone on a gateway port move with it.
  const moves = new Map<string, Move>();
  const natives: Record<string, number> = {};
  for (const c of p.clients) {
    const to = p.assign[c.mac];
    const network = to && netOf(to);
    // Where a device is not known (away), there is nothing to move: it joins the right WiFi when it comes back.
    if (!to || !network || !c.network || c.network === network) continue;
    const m = moves.get(network) ?? { key: to as Move['key'], network, wifi: [], ports: [], manual: [], away: [], breaks: [] };
    moves.set(network, m);
    const uses = addressUsers(c.reservation?.ip ?? c.ip ?? '', { firewall: p.firewall, network: p.network, dhcp: p.dhcp, clients: p.clients, subnets: p.subnets });
    if (uses.length) m.breaks.push({ client: c, uses: uses.map((u) => u.label) });
    if (c.wireless) m.wifi.push(c);
    else if (!c.wired) m.away.push(c);
    else if (p.movePorts && c.wired?.alone && !c.wired.ap && !c.wired.mesh && p.sw.ports.some((x) => x.name === c.wired!.port && x.role !== 'wan')) {
      // (A network that is not a VLAN of this switch, WiFi only say: by hand.)
      const vid = drafts.find((d) => d.name === network)?.vid ?? p.sw.vlans.find((v) => v.networks.includes(network))?.vid;
      const target = vid !== undefined ? Number(vid) : undefined;
      if (target !== undefined) {
        natives[c.wired.port] = target;
        m.ports.push({ client: c, port: c.wired.port });
      } else m.manual.push(c);
    } else m.manual.push(c);
  }

  // Networks that were there already: closed where the group should be, before
  // anything else looks at the firewall. (Always from the whole list of ops:
  // new sections have placeholder names until the router gives them theirs.)
  const access: AccessContext = { ...(p.access ?? { subnets: p.subnets, clients: p.clients }), network: p.network, wireless: p.wireless, dhcp: p.dhcp, fw: p.firewall };
  const ops: UciOp[] = [];
  const taken: Omit<TakenNetwork, 'state' | 'left'>[] = [];
  let firewall = p.firewall;
  for (const [k, network] of Object.entries(p.existing) as [GroupKey, string][]) {
    const gaps = groupGaps(network, GROUPS[k], access, p.uiNetwork);
    const kinds = closedKinds(network, gaps, p.close ?? {});
    const closed = closeOps(network, GROUPS[k], kinds, { fw: firewall, access });
    ops.push(...closed.ops);
    firewall = withOps(p.firewall, 'firewall', ops);
    taken.push({ key: k, network, closes: gaps.filter((g) => kinds.has(g.kind)), lost: closed.lost });
  }

  ops.push(...createNetworksOps(drafts, { sw: p.sw, network: p.network, firewall, wireless: p.wireless, natives }));
  if (drafts.length && !ops.some((o) => o.config === 'network')) return { ok: false, error: 'The switch has no room for more networks.' };

  // WiFi for each new group, on every radio of this router.
  const planned: PlannedNetwork[] = [];
  p.create.forEach((k, i) => {
    const g = GROUPS[k];
    const ssid = groupSsid(p.ssidBase, g.label);
    if (p.radios.length && p.wireless) {
      const d = { ...newWlanDraft(p.radios, g.name, !p.basicWifi), ssid, key: p.keys[k]!, isolate: g.isolateClients, guest: k === 'guests' };
      ops.push(...wlanOps(d, undefined, p.wireless));
    }
    planned.push({ key: k, network: g.name, vid: Number(drafts[i]!.vid), address: drafts[i]!.address, ssid: p.radios.length ? ssid : undefined, key_: p.keys[k], created: true });
  });
  for (const [k, n] of Object.entries(p.existing) as [GroupKey, string][]) planned.push({ key: k, network: n, created: false });

  // The main network reaches what it controls: one share each ("LAN can reach
  // everything on Smart Home"). Also for a network that was already there and
  // that the main network cannot reach yet (its own zone, no forwarding, no
  // such share): the group's description promises it.
  const shares: Share[] = [];
  const reached: GroupKey[] = [];
  let n = 1;
  const share = (k: GroupKey, network: string, zone: string, subnet?: string) => {
    while (firewall[`netui_share_all_${n}`]) n++;
    const section = `netui_share_all_${n++}`;
    const name = `${networkLabel('lan')} can reach everything on ${GROUPS[k].label}`;
    const values: Record<string, UciValue> = { name, src: lanZone.name, dest: zone, proto: 'all', target: 'ACCEPT', ...(subnet ? { dest_ip: [subnet] } : {}) };
    ops.push({ op: 'add', config: 'firewall', type: 'rule', name: section, values });
    shares.push({ section, name, verb: 'all', enabled: true, src: { kind: 'network', network: 'lan' }, dest: { kind: 'network', network }, srcZone: lanZone.name, destZone: zone });
    reached.push(k);
  };
  for (const k of p.create.filter((k) => GROUPS[k].familyReaches)) share(k, GROUPS[k].name, GROUPS[k].name);
  const matrix = policyMatrix(firewall, undefined, p.network);
  for (const [k, network] of Object.entries(p.existing) as [GroupKey, string][]) {
    if (!GROUPS[k].familyReaches) continue;
    const zone = zoneOfNetwork(firewall, network);
    // (The same zone as the main network: its forward policy is not this plan's to change.)
    if (!zone || zone.name === lanZone.name || zone.internet) continue;
    if (matrix.cell(lanZone.name, zone.name).verdict === 'allow') continue;
    const sn = p.subnets.find((x) => x.network === network);
    const has = sharesOf(firewall, p.subnets).some((x) => x.enabled && x.verb === 'all' && x.srcZone === lanZone.name && x.destZone === zone.name && x.src.kind === 'network' && x.src.network === 'lan' && x.dest.kind === 'network' && x.dest.network === network);
    if (has) continue;
    // A zone with more networks than this one: the rule names the subnet.
    share(k, network, zone.name, zone.networks.length > 1 && sn ? `${sn.address}/${sn.prefix}` : undefined);
  }
  if (p.relay && shares.length) {
    // The relay's rules need the new zones: as they will be once applied.
    const future: UciConfig = { ...firewall };
    for (const d of drafts) {
      future[`_new_${d.name}`] = { '.name': `_new_${d.name}`, '.type': 'zone', '.anonymous': true, '.index': 9999, name: d.name, network: [d.name], input: 'REJECT' } as never;
    }
    const ctx = { fw: future, subnets: p.subnets, clients: p.clients };
    ops.push(...discoveryOps(future, discoveryFor([...sharesOf(firewall, p.subnets), ...shares], ctx)));
  }
  if (p.approval) {
    // Also what this plan moves to the main network: it must not arrive there as "new".
    const known = p.clients.map((c) => (p.assign[c.mac] === 'family' ? { ...c, network: 'lan' } : c));
    ops.push(...approvalNetworkOps(p.firewall, 'lan', true, known, p.aps));
  }
  if (p.counting) ops.push(...watchOps(p.firewall, true));
  // A moving device that rules name by a leased address: reserve it, so its
  // settings still know which rules are its own after the move, and take them
  // along when it gets a fixed address on the new network.
  if (p.dhcp) for (const m of moves.values()) for (const x of m.breaks) if (!x.client.reservation?.ip) ops.push(...keepAddressOps(x.client, p.dhcp));

  // What each network is for, kept on the router. What someone chose for the main one stays.
  const purposes: Purposes = { lan: p.purposes?.lan ?? 'trusted' };
  for (const k of p.create) purposes[GROUPS[k].name] = GROUPS[k].purpose;
  for (const [k, network] of Object.entries(p.existing) as [GroupKey, string][]) purposes[network] = GROUPS[k].purpose;
  for (const [network, purpose] of Object.entries(purposes)) ops.push(...purposeOps(p.firewall, network, purpose));

  const all = dedupe(ops);
  const after: AccessContext = { ...access, fw: withOps(p.firewall, 'firewall', all), network: withOps(p.network, 'network', all) };
  return {
    ok: true,
    ops: all,
    networks: planned,
    moves: [...moves.values()],
    purposes,
    reached,
    taken: taken.map((t) => ({
      ...t,
      state: groupState(t.network, after),
      left: isolationChecks(t.network, GROUPS[t.key].purpose, after, { purposes: { ...p.purposes, ...purposes } })
        .filter((c) => c.status === 'warn')
        .map(({ title, detail }) => ({ title, detail })),
    })),
  };
}
