// Health check: a look over the router's settings for things that are
// risky or quietly not working, each with what to do about it. Everything
// here is read from config netui already loads; nothing is probed. A
// finding's fix is a list of UCI ops that goes through the usual review and
// apply/rollback flow.

import { upnpPermissions } from './upnpPerm';
import type { FirmwareView } from './firmware';
import type { InterfaceDump, UciConfig, UciSection } from '../api/types';
import { HIDDEN_VALUE, bool, diffSection, list, sectionsOfType, str, type UciOp } from '../api/uci';
import { inSubnet, ipv4Scope, isPrivateRange, networkAddress, parseCidr } from '../lib/ip';
import { attachedSubnets, localSubnets, networkLabel, wanNetworks } from './network';
import { copyOps } from './internetRules';
import { cellOps, policyMatrix, ROUTER, wanInputRules, zoneList } from './policy';
import { readOffload } from './offload';
import { hardwareBypasses } from './offloadBypasses';
import { apOnlyBand, securityOf } from './wifi';
import { DMZ_NAME, normalizeDmz } from './firewall';

export type Severity = 'risk' | 'warn' | 'info';

export interface Finding {
  /** Stable per finding, e.g. "wifi-open:Cafe". */
  id: string;
  severity: Severity;
  title: string;
  detail: string;
  fix?: { label: string; ops: UciOp[] };
  /** Where to change it by hand, when there is no one-click fix. */
  link?: { href: string; label: string };
}

export interface Check {
  id: string;
  /** What was checked, shown with a tick when it passed. */
  label: string;
  findings: Finding[];
}

export interface HealthInput {
  firewall: UciConfig;
  /** Tells a VPN server's zone from a way to the internet; without it the firewall config alone decides. */
  network?: UciConfig;
  /** Live interfaces: the router's addresses, and which network its internet comes through. */
  ifaces?: InterfaceDump;
  wireless?: UciConfig;
  system?: UciConfig;
  /** Optional packages: undefined when not installed. */
  upnpd?: UciConfig;
  sqm?: UciConfig;
  /** Whether root has a password; undefined when unknown (viewer login). */
  rootPassword?: boolean;
  /** location.protocol of the page. */
  protocol: string;
  /** Time services procd runs (sysntpd, chronyd, ...); undefined when unknown. */
  timeServices?: string[];
  /** The firmware check (netui.firmware status); undefined when unknown (no plugin, a viewer). */
  firmware?: FirmwareView;
  /** Now, Unix seconds (tests pass their own). */
  now?: number;
}

const SEVERITY_ORDER: Record<Severity, number> = { risk: 0, warn: 1, info: 2 };

// Services that should never answer from the internet: remote shells, the
// router's web pages, DNS (open resolvers get abused), file sharing.
const SENSITIVE_PORTS: Record<number, string> = {
  22: 'ssh',
  23: 'telnet',
  53: 'DNS',
  80: 'the web interface',
  443: 'the web interface',
  139: 'file sharing',
  445: 'file sharing',
  8080: 'a web page',
  8443: 'a web page',
};

/** Passphrases that are common enough to be tried first. */
const COMMON_KEYS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  '11111111',
  '00000000',
  'password',
  'password1',
  'qwertyui',
  'qwerty123',
  'iloveyou',
  'abcd1234',
  'abcdefgh',
  'internet',
  'welcome1',
  'letmein1',
  'changeme',
  'openwrt1',
]);

const MIN_KEY = 12;

function portsIn(spec: string): [number, number][] {
  return spec
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((p) => {
      const [a, b] = p.split(/[-:]/).map(Number);
      return [a!, b ?? a!] as [number, number];
    })
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
}


// ---------------------------------------------------------------------------
// Firewall

/**
 * Whether a policy name is Accept the way fw4 reads it: any prefix of the
 * name ("ACC"), a zone's own value else the firewall's default.
 */
function accepts(own: string | undefined, fallback: string | undefined): boolean {
  const p = (own ?? fallback ?? 'DROP').toUpperCase();
  return p !== '' && 'ACCEPT'.startsWith(p);
}

function internetOpen(fw: UciConfig, network?: UciConfig): Check {
  const findings: Finding[] = [];
  const defaults = sectionsOfType(fw, 'defaults')[0];
  const zones = zoneList(fw, network);
  const local = zones.filter((z) => !z.internet);
  const m = policyMatrix(fw, undefined, network);
  for (const z of zones.filter((z) => z.internet)) {
    const s = fw[z.section]!;
    if (accepts(str(s.input), str(defaults?.input))) {
      const own = str(s.input) !== undefined;
      findings.push({
        id: `wan-input:${z.name}`,
        severity: 'risk',
        title: 'The router accepts connections from the internet',
        detail: `${own ? `The ${z.name} zone's input policy is Accept` : `The ${z.name} zone has no input policy of its own and takes the firewall's default, Accept`}, so every service on the router (sign-in pages, ssh, DNS) answers anyone on the internet.`,
        fix: { label: 'Block', ops: diffSection('firewall', z.section, s, { input: 'REJECT' }) },
      });
    }
    // A zone's own forward policy covers traffic back out to the same zone only:
    // from the internet to a network, a forwarding decides, else the firewall's
    // default forward policy (fw4 jumps to <policy>_to_<zone>, which matches the
    // zone's own interfaces).
    const open = local.map((l) => ({ l, c: m.cell(z.name, l.name) })).filter((x) => x.c.verdict === 'allow');
    if (!open.length) continue;
    const names = open.map((x) => networkLabel(x.l.networks[0] ?? x.l.name)).join(', ');
    const byDefault = open.some((x) => x.c.via === 'default');
    findings.push({
      id: `wan-forward:${z.name}`,
      severity: 'risk',
      title: 'Traffic from the internet can reach your devices',
      detail: byDefault
        ? `The firewall's default forward policy is Accept, and the ${z.name} zone has no forwarding that says otherwise: connections from the internet are passed on to ${names} without a port forward. Set the firewall's default forward policy to Reject (in LuCI, under Firewall); networks then reach only where a forwarding allows.`
        : `A forwarding from the ${z.name} zone passes connections from the internet on to ${names} without a port forward.`,
      // The default covers every pair of networks: changing it is not a one-click fix.
      ...(byDefault
        ? { link: { href: '/settings/security', label: 'Policies' } }
        : {
            fix: {
              label: 'Block',
              // The matrix locks cells from the internet: the forwardings go here.
              ops: sectionsOfType(fw, 'forwarding')
                .filter((f) => str(f.src) === z.name && open.some((x) => x.l.name === str(f.dest)))
                .map((f): UciOp => ({ op: 'delete', config: 'firewall', section: f['.name'] })),
            },
          }),
    });
  }
  return { id: 'wan-zone', label: 'The firewall refuses what the internet starts, except ports you opened (see the Access Map)', findings };
}

/** The sensitive services a tcp/udp rule or forward for these ports reaches. */
function sensitive(protos: string[], ports: string | undefined): string[] {
  if (!protos.some((p) => p === 'tcp' || p === 'udp' || p === 'all')) return [];
  // No port on a tcp/udp rule means every port.
  const ranges = ports ? portsIn(ports) : [[1, 65535] as [number, number]];
  return [...new Set(Object.entries(SENSITIVE_PORTS).filter(([p]) => ranges.some(([a, b]) => a <= +p && +p <= b)).map(([, what]) => what))];
}

/** The router's own IPv4 addresses, from its settings and its live interfaces. */
function routerAddresses(network: UciConfig | undefined, ifaces: InterfaceDump | undefined): Set<string> {
  const out = new Set<string>();
  for (const i of network ? sectionsOfType(network, 'interface') : []) for (const a of list(i.ipaddr)) out.add(a.split('/')[0]!);
  for (const i of ifaces?.interface ?? []) for (const a of i['ipv4-address'] ?? []) out.add(a.address);
  return out;
}

function internetServices(fw: UciConfig, network?: UciConfig, ifaces?: InterfaceDump): Check {
  const findings: Finding[] = [];
  const isAccept = (s: UciSection) => bool(s.enabled, true) && (str(s.target) ?? '').toUpperCase() === 'ACCEPT';
  for (const r of wanInputRules(fw, network)) {
    const s = fw[r.section]!;
    if (!isAccept(s)) continue;
    const what = sensitive(r.proto.split(' '), r.ports);
    if (!what.length) continue;
    findings.push({
      id: `wan-rule:${r.section}`,
      severity: 'risk',
      title: `The internet can reach ${what.join(' and ')} on the router`,
      detail: `The rule "${r.name}" opens ${r.ports ? `port ${r.ports}` : 'every port'} to the internet. For remote access, a VPN is safer.`,
      fix: { label: 'Turn Rule Off', ops: [{ op: 'set', config: 'firewall', section: r.section, values: { enabled: '0' } }] },
    });
  }
  // A rule for any zone opens the router to the internet zones too. No one-click
  // fix: a network whose own policy refuses the router may depend on it.
  for (const s of sectionsOfType(fw, 'rule')) {
    if (str(s.src) !== '*' || s.dest || !isAccept(s)) continue;
    // Only from some devices: a MAC address never arrives from the internet;
    // private source addresses do not either; a set could hold anything.
    const from = list(s.src_ip);
    if (s.src_mac !== undefined || s.ipset !== undefined || (from.length && from.every((a) => !a.startsWith('!') && isPrivateRange(a)))) continue;
    const ports = list(s.dest_port).join(' ');
    const what = sensitive(list(s.proto).length ? list(s.proto).join(' ').split(' ') : ['tcp', 'udp'], ports);
    if (!what.length) continue;
    findings.push({
      id: `any-rule:${s['.name']}`,
      severity: 'risk',
      title: `The internet can reach ${what.join(' and ')} on the router`,
      detail: `The rule "${str(s.name) ?? s['.name']}" opens ${ports ? `port ${ports}` : 'every port'} on the router to every zone, the internet included. Give it the networks it is meant for as its source.`,
      link: { href: '/settings/security/rules', label: 'Traffic Rules' },
    });
  }
  // A port forward that ends on the router itself is an open port on the router.
  const inet = new Set(zoneList(fw, network).filter((z) => z.internet).map((z) => z.name));
  const own = routerAddresses(network, ifaces);
  for (const s of sectionsOfType(fw, 'redirect')) {
    if (!bool(s.enabled, true) || (str(s.target) ?? 'DNAT').toUpperCase() !== 'DNAT' || str(s.name) === DMZ_NAME) continue;
    const to = str(s.dest_ip);
    if (!inet.has(str(s.src) ?? '') || (to && !own.has(to))) continue;
    const outside = str(s.src_dport);
    const what = sensitive(list(s.proto).length ? list(s.proto).join(' ').split(' ') : ['tcp', 'udp'], str(s.dest_port) ?? outside);
    if (!what.length) continue;
    findings.push({
      id: `wan-redirect:${s['.name']}`,
      severity: 'risk',
      title: `The internet can reach ${what.join(' and ')} on the router`,
      detail: `The port forward "${str(s.name) ?? s['.name']}" sends ${outside ? `port ${outside}` : 'every port'} from the internet to the router itself. For remote access, a VPN is safer.`,
      fix: { label: 'Turn Forward Off', ops: [{ op: 'set', config: 'firewall', section: s['.name'], values: { enabled: '0' } }] },
    });
  }
  return { id: 'wan-services', label: 'No sign-in, ssh or DNS service is open to the internet', findings };
}

const looksGuest = (name: string, networks: string[]) => /guest/i.test(name) || networks.some((n) => /guest/i.test(n));

/**
 * A rule that refuses everything from one zone to the whole of the given
 * subnets (IPv4): how a guest network is kept off a LAN it goes out through.
 * Only rules with nothing that narrows them count (no negated addresses, no
 * options but these), and only when no rule letting that zone in comes first.
 * IPv6 is not looked at.
 */
const PLAIN = new Set(['name', 'src', 'dest', 'dest_ip', 'proto', 'target', 'enabled', 'family']);
function refusesSubnets(fw: UciConfig, src: string, dest: string, subnets: { address: string; prefix: number }[]): boolean {
  if (!subnets.length) return false;
  const rules = sectionsOfType(fw, 'rule').filter((r) => bool(r.enabled, true) && [src, '*'].includes(str(r.src) ?? '') && [dest, '*'].includes(str(r.dest) ?? ''));
  const ranges: { address: string; prefix: number }[] = [];
  for (const r of rules) {
    const target = (str(r.target) ?? '').toUpperCase();
    // A rule letting it in comes first: fw4 takes the first match.
    if (target === 'ACCEPT') break;
    if (target !== 'REJECT' && target !== 'DROP') continue;
    const proto = list(r.proto).join(' ').split(' ').sort().join(' ');
    const addrs = list(r.dest_ip);
    if (
      !['', 'all', 'tcp udp'].includes(proto) ||
      Object.keys(r).some((k) => !k.startsWith('.') && !PLAIN.has(k)) ||
      str(r.family) === 'ipv6' ||
      addrs.some((a) => a.startsWith('!'))
    )
      continue;
    for (const a of addrs) {
      const c = parseCidr(a.includes('/') ? a : `${a}/32`);
      if (c) ranges.push(c);
    }
  }
  return subnets.every((n) => ranges.some((c) => c.prefix <= n.prefix && inSubnet(n.address, c.address, c.prefix)));
}

function guestIsolation(fw: UciConfig, network?: UciConfig, ifaces?: InterfaceDump): Check {
  const findings: Finding[] = [];
  const zones = zoneList(fw, network);
  const guests = zones.filter((z) => !z.internet && looksGuest(z.name, z.networks));
  if (!guests.length) return { id: 'guest', label: 'Guest networks are kept apart', findings };
  const m = policyMatrix(fw, undefined, network);
  // Networks the router's own internet comes through (an access point's LAN, a
  // routed uplink): a guest zone forwarding there is going out, not visiting.
  const live = (ifaces?.interface ?? []).filter((i) => i.up);
  const wayOut = new Set(live.filter((i) => i.route?.some((r) => r.mask === 0)).map((i) => i.interface));
  for (const g of guests) {
    const label = networkLabel(g.networks[0] ?? g.name);
    for (const other of zones.filter((z) => !z.internet && z.name !== g.name)) {
      const c = m.cell(g.name, other.name);
      if (c.verdict !== 'allow') continue;
      const there = networkLabel(other.networks[0] ?? other.name);
      if (other.networks.some((n) => wayOut.has(n))) {
        const subnets = live
          .filter((i) => other.networks.includes(i.interface))
          .flatMap((i) => i['ipv4-address'] ?? [])
          .map((a) => ({ address: a.address, prefix: a.mask }));
        if (refusesSubnets(fw, g.name, other.name, subnets)) continue;
        findings.push({
          id: `guest-zone:${g.name}>${other.name}`,
          severity: 'warn',
          title: `${label} can reach ${there}`,
          detail: `${label} reaches the internet through ${there} on this router, so its devices can open connections to devices on ${there} too. A traffic rule that refuses ${there}'s own addresses keeps them apart; blocking the whole zone would cut ${label} off from the internet.`,
          link: { href: '/settings/security/rules', label: 'Traffic Rules' },
        });
        continue;
      }
      // Until the live interfaces are known, netui cannot tell whether the router
      // goes out through that network (an access point): no Block meanwhile.
      const ops = ifaces ? cellOps(c, 'block', fw) : [];
      findings.push({
        id: `guest-zone:${g.name}>${other.name}`,
        severity: 'warn',
        title: `${label} can reach ${there}`,
        detail: `Devices on ${label} can open connections to devices on ${there}.`,
        ...(ops.length
          ? { fix: { label: 'Block', ops } }
          : { link: { href: '/settings/security', label: 'Firewall' } }),
      });
    }
    const r = m.cell(g.name, ROUTER);
    if (r.verdict === 'allow' && !r.locked) {
      findings.push({
        id: `guest-router:${g.name}`,
        severity: 'warn',
        title: `${label} can reach the router's settings`,
        detail: `Devices on ${label} can open the router's sign-in pages and ssh. Blocking keeps DHCP and DNS working.`,
        fix: { label: 'Block', ops: cellOps(r, 'block', fw) },
      });
    }
  }
  return { id: 'guest', label: 'Guest networks are kept apart', findings };
}

/** Traffic rules to the internet that miss a way out: set up before the VPN service, by an older netui, or changed in LuCI since. */
function internetRules(fw: UciConfig, network?: UciConfig): Check {
  const ops = network ? copyOps(fw, network) : [];
  return {
    id: 'internet-rules',
    label: 'Traffic rules to the internet cover every way out',
    findings: ops.length
      ? [
          {
            id: 'internet-rules',
            severity: 'risk',
            title: 'A traffic rule does not cover the VPN service',
            detail: 'Rules to the internet apply to each way out by itself. What goes through the VPN passes a rule that names only the WAN, also where it should be blocked.',
            fix: { label: 'Cover Every Way Out', ops },
          },
        ]
      : [],
  };
}

function dmz(fw: UciConfig): Check {
  const findings: Finding[] = [];
  const d = normalizeDmz(fw);
  if (d) {
    findings.push({
      id: 'dmz',
      severity: 'info',
      title: `${d.destIp || 'One device'} is exposed to the internet (DMZ)`,
      detail: 'Every port the router does not use is forwarded to it. Keep that device up to date, or use port forwards instead.',
      link: { href: '/settings/security', label: 'Firewall' },
    });
  }
  return { id: 'dmz', label: 'No device has every port open to the internet (DMZ)', findings };
}

// ---------------------------------------------------------------------------
// WiFi

/** WEP, or WPA with TKIP. */
function weakCipher(enc: string): boolean {
  const [base, ...ciphers] = enc.split('+');
  return /^wep|^psk$|^psk-mixed$/.test(base!) || ciphers.includes('tkip');
}

function wifiSecurity(wireless: UciConfig): Check[] {
  const open: Finding[] = [];
  const weak: Finding[] = [];
  const keys: Finding[] = [];
  const wps: Finding[] = [];
  // One finding per SSID, however many bands carry it.
  const seen = new Set<string>();
  for (const s of sectionsOfType(wireless, 'wifi-iface')) {
    // wifi-iface and wifi-device use `disabled`, not `enabled`.
    const radio = wireless[str(s.device) ?? ''];
    // On air here, or on the access points (WiFi for access points only).
    const onAir = radio ? !bool(radio.disabled, false) : !!apOnlyBand(str(s.device));
    if ((str(s.mode) ?? 'ap') !== 'ap' || bool(s.disabled, false) || !onAir) continue;
    const ssid = str(s.ssid) ?? s['.name'];
    const enc = str(s.encryption) ?? 'none';
    const security = securityOf(enc);
    const base = enc.split('+')[0]!;
    const sameSsid = sectionsOfType(wireless, 'wifi-iface').filter((x) => str(x.ssid) === str(s.ssid) && (str(x.mode) ?? 'ap') === 'ap');
    const key = ssid;
    if (wps.every((f) => f.id !== `wps:${key}`) && bool(s.wps_pushbutton, false)) {
      wps.push({
        id: `wps:${key}`,
        severity: 'warn',
        title: `WPS is on for ${ssid}`,
        detail: 'Push-button setup lets a device join without the password while the button is active, and some devices implement it badly.',
        fix: {
          label: 'Turn Off',
          ops: sameSsid.filter((x) => bool(x.wps_pushbutton, false)).map((x) => ({ op: 'unset' as const, config: 'wireless' as const, section: x['.name'], options: ['wps_pushbutton'] })),
        },
      });
    }
    if (seen.has(key)) continue;
    seen.add(key);
    if (security === 'none') {
      open.push({
        id: `wifi-open:${key}`,
        severity: 'warn',
        title: `${ssid} has no password`,
        detail: 'Anyone nearby can join it and see unencrypted traffic. Enhanced Open encrypts without a password if every device supports it.',
        link: { href: '/settings/wifi', label: 'WiFi' },
      });
      continue;
    }
    if (weakCipher(enc)) {
      const wep = base.startsWith('wep');
      const psk2 = ['psk2', 'ccmp'].join('+');
      weak.push({
        id: `wifi-weak:${key}`,
        severity: wep ? 'risk' : 'warn',
        title: wep ? `${ssid} uses WEP` : `${ssid} still allows WPA (TKIP)`,
        detail: wep
          ? 'WEP can be broken in minutes. Use WPA2 or WPA3; devices too old for WPA2 should go on a network of their own.'
          : 'The original WPA and its TKIP cipher are broken and slow every device down to old speeds. WPA2 works with everything made in the last 15 years.',
        ...(wep
          ? { link: { href: '/settings/wifi', label: 'WiFi' } }
          : { fix: { label: 'Use WPA2', ops: sameSsid.filter((x) => weakCipher(str(x.encryption) ?? 'none')).map((x) => ({ op: 'set' as const, config: 'wireless' as const, section: x['.name'], values: { encryption: psk2 } })) } }),
      });
    }
    const k = str(s.key) ?? '';
    // A read-only login sees the password masked (netui.config): nothing to judge.
    if (security !== 'owe' && security !== 'other' && k && k !== HIDDEN_VALUE && (k.length < MIN_KEY || COMMON_KEYS.has(k.toLowerCase()))) {
      keys.push({
        id: `wifi-key:${key}`,
        severity: COMMON_KEYS.has(k.toLowerCase()) ? 'risk' : 'warn',
        title: COMMON_KEYS.has(k.toLowerCase()) ? `${ssid}'s password is a common one` : `${ssid}'s password is short`,
        detail: `Passwords are guessed offline from a captured join, at millions a second. Use ${MIN_KEY} or more characters, e.g. four random words.`,
        link: { href: '/settings/wifi', label: 'WiFi' },
      });
    }
  }
  return [
    { id: 'wifi-open', label: 'Every WiFi network has a password', findings: open },
    { id: 'wifi-weak', label: 'WiFi uses current encryption (WPA2 or WPA3)', findings: weak },
    { id: 'wifi-key', label: 'WiFi passwords are long and not common ones', findings: keys },
    { id: 'wps', label: 'WPS push-button setup is off', findings: wps },
  ];
}

// ---------------------------------------------------------------------------
// Services and system

function upnp(cfg: UciConfig | undefined): Check {
  const findings: Finding[] = [];
  const s = cfg && sectionsOfType(cfg, 'upnpd')[0];
  if (s && bool(s.enabled, false) && !bool(s.secure_mode, true)) {
    findings.push({
      id: 'upnp-secure',
      severity: 'warn',
      title: 'UPnP lets a device open ports for other devices',
      detail: 'With secure mode off, any device (or malware on it) can forward ports from the internet to any address on your network.',
      fix: { label: 'Turn On Secure Mode', ops: diffSection('upnpd', s['.name'], s, { secure_mode: '1' }) },
    });
  }
  // With it on for everyone, say so: the Access Map lists what devices opened, and this is where to limit who may.
  if (s && bool(s.enabled, false) && cfg && upnpPermissions(cfg).everyone) {
    findings.push({
      id: 'upnp-everyone',
      severity: 'info',
      title: 'Any device can ask the router to open ports for it (UPnP)',
      detail: 'Handy for game consoles, but a hacked gadget can use it too. You can limit it to the devices you choose.',
      link: { href: '/settings/internet', label: 'Choose Devices' },
    });
  }
  return { id: 'upnp', label: 'Automatic port forwarding (UPnP) is off, or limited to devices you chose', findings };
}

function offload(fw: UciConfig, sqm: UciConfig | undefined): Check {
  const findings: Finding[] = [];
  const d = sectionsOfType(fw, 'defaults')[0];
  if (d && readOffload(fw) === 'hardware') {
    const what = hardwareBypasses(fw, sqm);
    if (what.length) {
      findings.push({
        id: 'hw-offload',
        severity: 'warn',
        title: `Hardware offloading bypasses ${what.length > 1 ? `${what.slice(0, -1).join(', ')} and ${what.at(-1)}` : what[0]}`,
        detail: 'Connections the hardware takes over skip them, so they have little or no effect. Software offloading keeps most of the speed.',
        fix: { label: 'Use Software Offloading', ops: diffSection('firewall', d['.name'], d, { flow_offloading_hw: '0' }) },
      });
    }
  }
  return { id: 'offload', label: 'Smart Queues and speed limits are not bypassed by hardware offloading', findings };
}

/**
 * An internet connection that hands out the addresses a local network already
 * uses: two home routers in a row, or a repeater on a neighbor's WiFi, often
 * both on 192.168.1.0/24. The address only comes with the connection, so no
 * form can refuse it beforehand. Traffic to those addresses then goes to one
 * side only, and the router's own address hides the same one on the other.
 */
function subnetClash(fw: UciConfig, network: UciConfig, ifaces: InterfaceDump): Check {
  const findings: Finding[] = [];
  const up = new Set(ifaces.interface.filter((i) => i.up).map((i) => i.interface));
  const wan = wanNetworks(fw, network);
  const local = localSubnets(network, fw, ifaces);
  const taken = attachedSubnets(local, ifaces);
  // (The other private ranges are for a connection that covers all of 192.168.x.x.)
  const free = [...[50, 60, 70, 80, 90].map((n) => `192.168.${n}.1`), '10.20.30.1', '172.20.30.1'].find((a) => !taken.some((t) => inSubnet(a, t.address, Math.min(t.prefix, 24))));
  for (const i of ifaces.interface.filter((x) => x.up && wan.has(x.interface))) {
    // A single address (PPPoE, a VPN service) brings no route to a subnet.
    const a = i['ipv4-address']?.find((x) => x.mask < 31);
    if (!a) continue;
    for (const l of local) {
      if (wan.has(l.network) || !up.has(l.network) || !inSubnet(a.address, l.address, Math.min(a.mask, l.prefix))) continue;
      const [w, n] = [networkLabel(i.interface), networkLabel(l.network)];
      findings.push({
        id: `subnet-clash:${i.interface}>${l.network}`,
        severity: 'warn',
        title: `${w} and ${n} use the same addresses`,
        detail: `${w} got ${a.address} (${networkAddress(a.address, a.mask)}/${a.mask}), and ${n} is ${l.address}/${l.prefix}. Websites may not open: name lookups (DNS) through the router in front can fail, because this router looks for the addresses they share on one side only. Give ${n} other addresses${free ? `, for example ${free}` : ''}.`,
        link: { href: '/settings/networks', label: 'Change Addresses' },
      });
    }
  }
  return { id: 'subnet-clash', label: 'The internet connection and your networks use different addresses', findings: [...findings, ...wanClash(network, ifaces, wan)] };
}

/**
 * Two internet connections behind routers that use the same addresses. Each
 * has its own way out, but the router reaches what both sides share through
 * one of them (the lower metric): with both routers at 192.168.1.1, name
 * lookups keep going to the first one after its internet failed. Only private
 * addresses: two lines of one provider may share a public subnet, which harms
 * nothing and nobody here can change.
 */
function wanClash(network: UciConfig, ifaces: InterfaceDump, wan: Set<string>): Finding[] {
  const metric = (id: string) => Number(str(network[id]?.metric) ?? 0) || 0;
  const ups = ifaces.interface
    .flatMap((i) => {
      const a = i['ipv4-address']?.find((x) => x.mask < 31);
      const own = i.up && wan.has(i.interface) && str(network[i.interface]?.proto) !== 'wireguard';
      return own && a && ipv4Scope(a.address) === 'private' ? [{ id: i.interface, dev: i.l3_device, ...a }] : [];
    })
    .sort((a, b) => metric(a.id) - metric(b.id));
  return ups.flatMap((b, n) =>
    ups.slice(0, n).flatMap((a): Finding[] => {
      const mask = Math.min(a.mask, b.mask);
      // (Two interfaces on one device are one connection, e.g. a modem's own page.)
      if ((a.dev && a.dev === b.dev) || !inSubnet(a.address, b.address, mask)) return [];
      const [first, second] = [networkLabel(a.id), networkLabel(b.id)];
      return [
        {
          id: `subnet-clash:${a.id}>${b.id}`,
          severity: 'warn',
          title: `${first} and ${second} use the same addresses`,
          detail: `${first} got ${a.address} and ${second} got ${b.address}, both in ${networkAddress(a.address, mask)}/${mask}. ${second} may not take over when ${first} fails: name lookups (DNS) can still go to the router in front of ${first}, and websites then do not open. Give one of the two routers in front other addresses, in its own settings.`,
        },
      ];
    }),
  );
}

// Time services installed in place of the built-in client (procd names).
const OTHER_CLOCKS: Record<string, string> = { chronyd: 'chrony', ntpd: 'ntpd', openntpd: 'OpenNTPD' };

function time(system: UciConfig | undefined, services: string[] | undefined): Check {
  const findings: Finding[] = [];
  const other = services?.find((s) => s in OTHER_CLOCKS);
  // The system config only describes the built-in client; another service has its own.
  if (other) return { id: 'ntp', label: `The clock is kept right from time servers (${OTHER_CLOCKS[other]})`, findings };
  const ntp = system && sectionsOfType(system, 'timeserver')[0];
  if (system && (!ntp || !bool(ntp.enabled, true) || !list(ntp.server).length)) {
    findings.push({
      id: 'ntp',
      severity: 'warn',
      title: 'The router does not set its clock',
      detail: 'Without time servers the clock drifts and starts from the firmware date after a power cut: schedules, logs and certificate checks go wrong.',
      ...(ntp && list(ntp.server).length
        ? { fix: { label: 'Turn On', ops: [{ op: 'unset' as const, config: 'system' as const, section: ntp['.name'], options: ['enabled'] }] } }
        : { link: { href: '/settings/system', label: 'System' } }),
    });
  }
  return { id: 'ntp', label: 'The clock is kept right from time servers', findings };
}

function access(input: HealthInput): Check {
  const findings: Finding[] = [];
  if (input.rootPassword === false) {
    findings.push({
      id: 'root-password',
      severity: 'risk',
      title: 'The router has no root password',
      detail: 'Anyone on your network can sign in with ssh, or to the advanced web interface, and change anything.',
      link: { href: '/settings/system', label: 'Set a Password' },
    });
  }
  if (input.protocol === 'http:') {
    findings.push({
      id: 'http',
      severity: 'info',
      title: 'netui is open over plain HTTP',
      detail: 'Your sign-in travels unencrypted on the local network. Serving the router over HTTPS (uhttpd with a certificate) keeps it private.',
    });
  }
  return { id: 'access', label: 'Signing in to the router is protected', findings };
}

// ---------------------------------------------------------------------------
// Updates. OpenWrt fixes security problems in point releases (24.10.x) and
// package updates; owut (the Firmware Updates add-on) asks the build server
// what is newer. Only what that check found is said here: no dates are
// guessed for how long a release keeps getting fixes.

const STALE_DAYS = 30;

function updates(fw: FirmwareView | undefined, now: number): Check {
  const findings: Finding[] = [];
  const link = { href: '/settings/system', label: 'See Updates' };
  if (fw && !fw.available) {
    findings.push({
      id: 'updates-unchecked',
      severity: 'info',
      title: 'Updates are not checked',
      detail: 'OpenWrt fixes security problems in new builds. With the Firmware Updates add-on, netui checks for them and installs them keeping your settings.',
      link,
    });
  } else if (fw?.available) {
    const c = fw.check;
    const days = c ? Math.floor((now - c.at) / 86400) : undefined;
    if (!c || days === undefined || days > STALE_DAYS) {
      findings.push({
        id: 'updates-stale',
        severity: 'info',
        title: c ? `Not checked for updates in ${days} days` : 'Not checked for updates yet',
        detail: 'Check now: a newer build of your release, if there is one, carries the fixes made since yours.',
        link,
      });
    } else if (c.verdict === 'update' && c.to && c.to !== fw.installed) {
      findings.push({
        id: `updates-release:${c.to}`,
        severity: 'warn',
        title: `OpenWrt ${c.to} is ready to install`,
        detail: `You run ${fw.installed ?? 'an older build'}. The newer build of your release carries the fixes made since yours${c.outdated ? `, with ${c.outdated} updated packages` : ''}; your settings and add-ons stay.`,
        link,
      });
    } else if (c.verdict === 'update' && c.outdated > 0) {
      findings.push({
        id: `updates-packages:${c.outdated}`,
        severity: 'warn',
        title: `${c.outdated} updated packages are waiting`,
        detail: 'A new build of the release you run has newer packages, which may include security fixes; your settings and add-ons stay.',
        link,
      });
    }
    if (fw.newerRelease) {
      findings.push({
        id: `updates-branch:${fw.newerRelease}`,
        severity: 'info',
        title: `OpenWrt ${fw.newerRelease} is out`,
        detail: `Your release still gets fixes for a while, but older releases stop getting them some months after a new one. Plan the move to ${fw.newerRelease} when it suits you.`,
        link,
      });
    }
  }
  return { id: 'updates', label: 'The router is up to date', findings };
}

export function runChecks(input: HealthInput): Check[] {
  const { firewall: fw, network, ifaces } = input;
  const checks: Check[] = [
    access(input),
    internetOpen(fw, network),
    internetServices(fw, network, ifaces),
    ...(input.wireless ? wifiSecurity(input.wireless) : []),
    guestIsolation(fw, network, ifaces),
    upnp(input.upnpd),
    dmz(fw),
    internetRules(fw, network),
    offload(fw, input.sqm),
    ...(network && ifaces ? [subnetClash(fw, network, ifaces)] : []),
    time(input.system, input.timeServices),
    ...(input.firmware ? [updates(input.firmware, input.now ?? Math.floor(Date.now() / 1000))] : []),
  ];
  for (const c of checks) c.findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return checks;
}

export function allFindings(checks: Check[]): Finding[] {
  return checks.flatMap((c) => c.findings).sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

/** Counts of findings worth acting on (info is not counted). */
export function summary(checks: Check[]): { risk: number; warn: number; info: number; passed: number } {
  const f = checks.flatMap((c) => c.findings);
  return {
    risk: f.filter((x) => x.severity === 'risk').length,
    warn: f.filter((x) => x.severity === 'warn').length,
    info: f.filter((x) => x.severity === 'info').length,
    passed: checks.filter((c) => !c.findings.length).length,
  };
}
