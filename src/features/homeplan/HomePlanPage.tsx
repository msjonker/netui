import { useMemo, useState } from 'preact/hooks';
import { Link } from 'wouter-preact';
import { usePackages } from '../../api/packages';
import { useManagedDevices, useUci } from '../../api/queries';
import type { UciConfig } from '../../api/types';
import { getSession } from '../../api/ubus';
import { useApply } from '../../api/useApply';
import { displayName, type Client } from '../../model/clients';
import { useAccessContext } from '../../model/accessHooks';
import type { Level } from '../../model/access';
import { groupCandidates, groupGaps, groupState, networkNames, type Gap, type GroupState } from '../../model/groupNetwork';
import {
  closedKinds,
  existingGroup,
  gapKey,
  GROUP_ORDER,
  GROUPS,
  newPassword,
  planHome,
  defaultAssign,
  groupSsid,
  suggestGroup,
  type Assign,
  type GroupKey,
  type HomePlan,
} from '../../model/homePlan';
import { useClients, useNetworks, useSwitch } from '../../model/hooks';
import { attachedSubnets, networkLabel } from '../../model/network';
import { editView } from '../../model/ports';
import { zoneOfNetwork } from '../../model/policy';
import { allPurposes, forgetPurposes } from '../../model/purposes';
import { syncDiscoveryOps } from '../../model/sharing';
import { normalizeWifi, wifiQrPayload, type Security } from '../../model/wifi';
import { ClientIcon } from '../../components/ClientIcon';
import { IconCamera, IconCheckCircle, IconEthernet, IconLaptop, IconNetwork, IconPeople, IconQr, IconSystem, IconTv, IconWifi } from '../../components/icons';
import { Can, CanRow, More } from '../../components/Reach';
import { QrCode } from '../../components/QrCode';
import { AddonMissing } from '../../components/InstallAddon';
import { Banner, Button, Card, Field, Page, Pill, Spinner, Toggle, ToggleRow, cx } from '../../components/ui';

// "Split up my network": groups, devices, WiFi, review, then moving the
// devices (model/homePlan.ts).

const DONE_KEY = 'netui.homePlanDone';

/** How a device gets to its group: by joining its WiFi, with its port, by hand, or later. */
type How = 'wifi' | 'port' | 'manual' | 'away';

/** What the last plan asked of the devices, kept while the page reloads after the change. */
interface Done {
  /** The main network reaches a group now, and the discovery relay was not installed. */
  needsRelay?: boolean;
  networks: { label: string; network: string; ssid?: string; key?: string; security?: Security; hidden?: boolean }[];
  moves: { label: string; network: string; ssid?: string; items: { mac: string; name: string; how: How; port?: string }[] }[];
}

function loadDone(): Done | null {
  try {
    return JSON.parse(sessionStorage.getItem(DONE_KEY) ?? 'null') as Done | null;
  } catch {
    return null;
  }
}

type Step = 'groups' | 'devices' | 'wifi' | 'review';
const STEPS: { value: Step; label: string }[] = [
  { value: 'groups', label: 'Groups' },
  { value: 'devices', label: 'Devices' },
  { value: 'wifi', label: 'Options' },
  { value: 'review', label: 'Review' },
];

function Steps({ step }: { step: Step }) {
  const at = STEPS.findIndex((s) => s.value === step);
  return (
    <ol class="mb-4 flex flex-wrap gap-2 text-xs">
      {STEPS.map((s, i) => (
        <li
          key={s.value}
          class={cx('rounded-full px-3 py-1', i === at ? 'bg-accent text-white' : i < at ? 'bg-subtle text-fg' : 'bg-subtle text-muted')}
          aria-current={i === at ? 'step' : undefined}
        >
          {i + 1}. {s.label}
        </li>
      ))}
    </ol>
  );
}

const GROUP_ICON: Record<GroupKey | 'family', (p: { size?: number }) => preact.JSX.Element> = {
  family: IconLaptop,
  smart: IconTv,
  cameras: IconCamera,
  guests: IconPeople,
  work: IconSystem,
};

const mark = (l: Level): boolean | 'partly' => (l === 'all' ? true : l === 'none' ? false : 'partly');
const markTitle = (l: Level) => (l === 'unknown' ? 'Not checked: the firewall has rules netui does not read' : l === 'some' ? 'Only what a rule or share allows' : undefined);

/** What a group lets through, as marks: what netui makes of a new network, and for one already there what its firewall says. */
function GroupFacts({ k, state }: { k: GroupKey; state?: GroupState }) {
  const g = GROUPS[k];
  const s: GroupState = state ?? { internet: g.internet ? 'all' : 'none', youReach: g.familyReaches ? 'all' : 'none', reachesYou: 'none' };
  return (
    <CanRow>
      <Can ok={mark(s.internet)} unwanted={!g.internet && s.internet === 'all'} title={markTitle(s.internet)}>
        Internet
      </Can>
      <Can ok={mark(s.youReach)} unwanted={!!g.closedIn && s.youReach === 'all'} title={markTitle(s.youReach)}>
        You reach it
      </Can>
      <Can ok={mark(s.reachesYou)} unwanted={s.reachesYou === 'all'} title={markTitle(s.reachesYou)}>
        It reaches you
      </Can>
      {g.isolateClients && !state && <Can ok={false}>Guests see each other</Can>}
    </CanRow>
  );
}

/** What closing a gap is called, and what may stop working. */
function gapText(g: Gap, network: string, sharesWith: string[]): { label: string; hint: string } {
  const me = networkLabel(network);
  switch (g.kind) {
    case 'zone':
      return { label: `Put ${me} behind the firewall`, hint: 'It is in no firewall zone, so its devices get no address and no internet.' };
    case 'networks':
      return {
        label: `Stop ${me} from reaching ${networkNames(g.networks)}`,
        hint: `Something on ${me} that opens files on your computers by itself needs a share for that afterwards.${sharesWith.length ? ` ${me} gets a firewall zone of its own: it shares one with ${networkNames(sharesWith)} now.` : ''}`,
      };
    case 'inbound':
      return { label: `Stop ${networkNames(g.networks)} from reaching ${me}`, hint: 'A work computer is kept apart in both directions.' };
    case 'router':
      return { label: `Close the router’s settings to ${me}`, hint: 'Its devices still get addresses (DHCP) and names (DNS).' };
    case 'internet':
      return { label: `Take the internet away from ${me}`, hint: 'Cameras that work through a phone app stop working.' };
  }
}

/** One group after setup: its WiFi to scan, and its devices ticking off as they arrive. */
function GroupCard({ n, m, clients }: { n?: Done['networks'][number]; m?: Done['moves'][number]; clients: Client[] }) {
  const label = m?.label ?? n!.label;
  const network = m?.network ?? n!.network;
  const ssid = n?.ssid ?? m?.ssid;
  const items = m?.items ?? [];
  // Ticked by the router itself: a device counts once it shows up on its new network.
  const there = (mac: string) => clients.find((c) => c.mac === mac)?.network === network;
  const done = items.filter((i) => there(i.mac)).length;
  return (
    <Card
      title={items.length ? `Move to ${label}` : label}
      actions={
        items.length > 0 && (
          <span class="text-xs text-muted tabular-nums">
            {done} of {items.length} there
          </span>
        )
      }
      flush
    >
      <div class="flex flex-wrap items-stretch">
        {n?.ssid && n.key && (
          <div class="flex items-center gap-4 border-line px-5 py-4 md:border-r">
            <QrCode value={wifiQrPayload({ ssid: n.ssid, security: n.security ?? 'sae-mixed', key: n.key, hidden: !!n.hidden })} size={112} label={`Join ${n.ssid}`} />
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 font-medium break-all">
                <IconWifi size={14} class="shrink-0 text-muted" /> {n.ssid}
              </div>
              <div class="mt-1 font-mono text-xs break-all">{n.key}</div>
              <div class="mt-2 inline-flex items-center gap-1.5 text-xs text-muted">
                <IconQr size={13} /> Scan to join
              </div>
            </div>
          </div>
        )}
        <ul class="min-w-0 flex-1 divide-y divide-line">
          {items.length === 0 && <li class="px-5 py-4 text-xs text-muted">No devices to move.</li>}
          {items.map((i) => (
            <li key={i.mac} class="flex flex-wrap items-center gap-3 px-5 py-2.5">
              {there(i.mac) ? (
                <IconCheckCircle size={18} class="shrink-0 text-ok" aria-label="Moved" />
              ) : (
                <span class="size-[18px] shrink-0 rounded-full border-2 border-line" aria-label="Not moved yet" />
              )}
              <span class={cx('min-w-0 flex-1 truncate font-medium', there(i.mac) && 'text-muted')}>{i.name}</span>
              {!there(i.mac) && (
                <span class="inline-flex items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs">
                  {i.how === 'wifi' || (i.how === 'away' && ssid) ? <IconWifi size={13} /> : <IconEthernet size={13} />}
                  {i.how === 'wifi' ? (
                    ssid ? `Join “${ssid}”` : `Join a WiFi of ${label}`
                  ) : i.how === 'port' ? (
                    `Replug its cable (router port ${i.port})`
                  ) : i.how === 'away' ? (
                    ssid ? `Not here now · later join “${ssid}”` : 'Not here now'
                  ) : (
                    <>
                      Give it a router port of its own, set to {label} under{' '}
                      <Link href="/settings/ports" class="text-accent hover:underline">
                        Ports
                      </Link>
                    </>
                  )}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}

function DoneView({ done, relay, sync, onFinish }: { done: Done; relay: boolean; sync?: () => void; onFinish: () => void }) {
  const { clients } = useClients();
  const moving = done.moves.some((m) => m.items.length);
  return (
    <div class="space-y-4">
      <Banner tone="ok" role="status">
        {moving ? 'Your networks are ready. Now move each device: it stays where it was until it joins its new network.' : 'Your networks are ready.'}
      </Banner>
      {done.needsRelay && !relay && (
        <Card title="Casting and Finding Gadgets">
          <AddonMissing addon="discovery">Your phone will not find a TV in another group until the Discovery Relay is installed.</AddonMissing>
        </Card>
      )}
      {relay && sync && (
        <Card title="Casting and Finding Gadgets">
          <div class="flex flex-wrap items-center gap-4">
            <p class="min-w-0 flex-1 text-muted">The Discovery Relay is installed. One more change switches it on for your new groups.</p>
            <Button variant="primary" onClick={sync}>
              Let Apps Find Them
            </Button>
          </div>
        </Card>
      )}
      {/* Groups with devices to move first; then WiFi that is new but has nothing to move yet. */}
      {done.moves
        .filter((m) => m.items.length)
        .map((m) => (
          <GroupCard key={m.network} m={m} n={done.networks.find((n) => n.network === m.network)} clients={clients} />
        ))}
      <div class="grid gap-4 lg:grid-cols-2">
        {done.networks
          .filter((n) => n.ssid && n.key && !done.moves.some((m) => m.network === n.network && m.items.length))
          .map((n) => (
            <GroupCard key={n.network} n={n} clients={clients} />
          ))}
      </div>
      <More label="How to move a device">
        <p>
          On WiFi: open the device’s WiFi settings, choose the new WiFi and type its password (a phone can scan the code). If it
          keeps going back to the old WiFi, tell it to forget the old one.
        </p>
        <p>On a cable: once its port belongs to the group, pull the cable out and push it back in, so it asks for a new address.</p>
        <p>
          The names and passwords are also under WiFi. To go back to how it was, undo this change under Change History.
        </p>
      </More>
      <div class="flex flex-wrap justify-end gap-2">
        <Link href="/settings/history" class="inline-flex h-8 items-center rounded-md border border-line bg-surface px-3 font-medium hover:bg-hover">
          Change History
        </Link>
        <Link href="/settings/security/access" class="inline-flex h-8 items-center rounded-md border border-line bg-surface px-3 font-medium hover:bg-hover">
          See Who Can Reach What
        </Link>
        <Button variant="primary" onClick={onFinish}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** The same gap in the review's summary, once it is closed. */
function closedText(g: Gap, network: string): string {
  const me = networkLabel(network);
  switch (g.kind) {
    case 'zone':
      return `${me} gets a firewall zone, with addresses and names from the router`;
    case 'networks':
      return `${me} can no longer reach ${networkNames(g.networks)}`;
    case 'inbound':
      return `${networkNames(g.networks)} can no longer reach ${me}`;
    case 'router':
      return `${me} can no longer open the router’s settings`;
    case 'internet':
      return `${me} loses the internet`;
  }
}

/** Until the firewall is read. */
const NO_FIREWALL: UciConfig = {};

export function HomePlanPage() {
  const { subnets, network, dhcp, firewall, ifaces } = useNetworks();
  const { clients } = useClients();
  const { sw: shown } = useSwitch();
  const sw = shown && editView(shown);
  const wireless = useUci('wireless');
  const managed = useManagedDevices(false);
  const aps = managed.data ?? [];
  const packages = usePackages().data;
  const relay = !!packages?.addons.discovery?.installed;
  // hostapd's basic build starts no network that has BSS transition on: left
  // out unless the full one is known to be there (not asked yet, or no answer).
  const basicWifi = packages?.addons.mesh?.installed !== true;
  const apply = useApply();
  const readOnly = !!getSession()?.readOnly;

  const [step, setStep] = useState<Step>('groups');
  const [done, setDone] = useState<Done | null>(loadDone);
  const net = network.data;
  const fw = firewall.data;
  const purposes = useMemo(() => allPurposes(fw), [fw]);
  const uiNetwork = subnets.find((s) => s.gateway === location.hostname)?.network;
  const { ctx } = useAccessContext({ fw: fw ?? NO_FIREWALL, subnets, clients, uiZone: fw && uiNetwork ? zoneOfNetwork(fw, uiNetwork)?.name : undefined });
  const candidates = useMemo(() => groupCandidates(ctx), [ctx]);
  const detected = useMemo(() => {
    const out: Partial<Record<GroupKey, string>> = {};
    if (net) for (const k of GROUP_ORDER) {
      const e = existingGroup(k, net, purposes);
      if (e && candidates.includes(e)) out[k] = e;
    }
    return out;
  }, [net, purposes, candidates]);
  // (Cameras is never switched on for you: most cameras need the internet, which that group takes away.)
  const [chosen, setChosen] = useState<Set<GroupKey> | null>(null);
  const groups = chosen ?? new Set<GroupKey>(['smart', 'guests', ...(Object.keys(detected) as GroupKey[])]);
  // Which network each group uses: one already there, or '' for a new one; what netui found until chosen.
  const [use, setUse] = useState<Partial<Record<GroupKey, string>>>({});
  const networkOf = (k: GroupKey): string | undefined => {
    const pick = use[k] ?? detected[k];
    return pick && candidates.includes(pick) ? pick : undefined;
  };
  const existing: Partial<Record<GroupKey, string>> = Object.fromEntries(GROUP_ORDER.filter((k) => groups.has(k) && networkOf(k)).map((k) => [k, networkOf(k)]));
  const existingKey = JSON.stringify(existing);
  const [close, setClose] = useState<Record<string, boolean>>({});
  const gapsOf = useMemo(
    () => Object.fromEntries((Object.entries(existing) as [GroupKey, string][]).map(([k, n]) => [k, groupGaps(n, GROUPS[k], ctx, uiNetwork)])) as Partial<Record<GroupKey, Gap[]>>,
    // (existing is made anew on every render.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [existingKey, ctx, uiNetwork],
  );

  const devices = useMemo(
    () => clients.filter((c) => !c.block?.enabled && suggestGroup(c) !== undefined).sort((a, b) => displayName(a).localeCompare(displayName(b))),
    [clients],
  );
  const [assign, setAssign] = useState<Record<string, Assign>>({});
  const targets: Exclude<Assign, 'stay'>[] = ['family', ...GROUP_ORDER.filter((k) => groups.has(k))];
  const netOf = (t: Assign): string | undefined => (t === 'stay' ? undefined : t === 'family' ? 'lan' : (existing[t] ?? GROUPS[t].name));
  const assigned = (c: Client): Assign => {
    const a = assign[c.mac];
    if (a && (a === 'stay' || targets.includes(a))) return a;
    return defaultAssign(c, existing, targets)!;
  };

  // The board: one column per place a device can end up in.
  const columns: { key: Assign; label: string; devices: Client[] }[] = [
    ...targets.map((t) => ({ key: t as Assign, label: t === 'family' ? `Main (${networkLabel('lan')})` : GROUPS[t].label, devices: devices.filter((c) => assigned(c) === t) })),
    { key: 'stay' as Assign, label: 'Left Where They Are', devices: devices.filter((c) => assigned(c) === 'stay') },
  ].filter((c) => c.key !== 'stay' || c.devices.length);
  const wifi = useMemo(() => (wireless.data ? normalizeWifi(wireless.data) : undefined), [wireless.data]);
  const mainSsid = wifi?.wlans.find((w) => w.network.includes('lan'))?.ssid;
  const [ssidBase, setSsidBase] = useState<string | null>(null);
  const base = ssidBase ?? mainSsid ?? 'Home';
  const [keys, setKeys] = useState<Partial<Record<GroupKey, string>>>(() => Object.fromEntries(GROUP_ORDER.map((k) => [k, newPassword()])));
  const [approval, setApproval] = useState(false);
  const [counting, setCounting] = useState(true);
  const [movePorts, setMovePorts] = useState(true);

  const create = GROUP_ORDER.filter((k) => groups.has(k) && !existing[k]);
  // This router's radios the new WiFi goes on: the ones that are on (all of them
  // when every one is off, as on a fresh install), without 6 GHz (WPA3 only).
  const own = (wifi?.radios ?? []).filter((r) => !r.apsOnly && r.band !== '6g');
  const radios = (own.some((r) => r.enabled) ? own.filter((r) => r.enabled) : own).map((r) => r.section);
  const attached = useMemo(() => attachedSubnets(subnets, ifaces.data), [subnets, ifaces.data]);
  // Planned twice: as chosen, and with the wired devices' ports moved, to offer that at all.
  const [plan, withPorts] = useMemo<(HomePlan | undefined)[]>(() => {
    if (!sw || !net || !firewall.data) return [undefined, undefined];
    const input = {
      create,
      existing,
      assign: Object.fromEntries(devices.map((c) => [c.mac, assigned(c)])),
      ssidBase: base,
      keys,
      approval,
      counting,
      relay,
      sw,
      network: net,
      firewall: firewall.data,
      wireless: wireless.data as UciConfig | undefined,
      dhcp: dhcp.data,
      subnets,
      clients,
      radios,
      basicWifi,
      attached,
      ssids: wifi?.wlans.map((w) => w.ssid) ?? [],
      aps: aps.map((d) => d.mac),
      purposes,
      access: ctx,
      uiNetwork,
      close,
    };
    const on = planHome({ ...input, movePorts: true });
    return [movePorts ? on : planHome({ ...input, movePorts: false }), on];
    // (create, radios and the assignments follow from what is listed.)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chosen, existingKey, purposes, ctx, uiNetwork, close, assign, devices, base, keys, approval, counting, relay, movePorts, sw, net, firewall.data, wireless.data, dhcp.data, subnets, clients, basicWifi, attached, wifi, managed.data]);
  const portMoves = withPorts?.ok ? withPorts.moves.flatMap((m) => m.ports.map((x) => ({ ...x, to: m.key }))) : [];
  const groupLabel = (k: GroupKey | 'family') => (k === 'family' ? `your main network (${networkLabel('lan')})` : GROUPS[k].label);
  // A group the main network reaches (to control a TV, watch a camera): apps there need the relay to find things.
  const reaches = GROUP_ORDER.some((k) => GROUPS[k].familyReaches && groups.has(k));

  // The relay installed after the groups were made: its part of the change is still to do.
  const relaySync = useMemo(
    () => (relay && firewall.data ? syncDiscoveryOps({ fw: firewall.data, dhcp: dhcp.data, subnets, clients }) : []),
    [relay, firewall.data, dhcp.data, subnets, clients],
  );
  const finish = () => {
    sessionStorage.removeItem(DONE_KEY);
    setDone(null);
    setStep('groups');
  };

  const run = () => {
    if (!plan?.ok) return;
    const label = (n: string) => Object.values(GROUPS).find((g) => g.name === n || existing[g.key] === n)?.label ?? networkLabel(n);
    // A network that was already there: its WiFi as it is, for the code and the moves.
    const wlanOf = (n: string) => wifi?.wlans.find((w) => w.enabled && w.network.includes(n) && w.ssid);
    const networks = plan.networks.map((n) => {
      const w = n.created ? undefined : wlanOf(n.network);
      return { label: label(n.network), network: n.network, ssid: n.ssid ?? w?.ssid, key: n.key_ ?? (w?.key || undefined), ...(w ? { security: w.security, hidden: w.hidden } : {}) };
    });
    const result: Done = {
      needsRelay: reaches && !relay,
      networks: networks.filter((n) => plan.networks.find((p) => p.network === n.network)?.created || plan.moves.some((m) => m.network === n.network)),
      moves: plan.moves.map((m) => ({
        label: m.key === 'family' ? `Main (${networkLabel('lan')})` : label(m.network),
        network: m.network,
        ssid: networks.find((n) => n.network === m.network)?.ssid ?? (m.network === 'lan' ? wlanOf('lan')?.ssid : undefined),
        items: [
          ...m.wifi.map((c) => ({ mac: c.mac, name: displayName(c), how: 'wifi' as const })),
          ...m.ports.map((x) => ({ mac: x.client.mac, name: displayName(x.client), how: 'port' as const, port: x.port })),
          ...m.manual.map((c) => ({ mac: c.mac, name: displayName(c), how: 'manual' as const })),
          ...m.away.map((c) => ({ mac: c.mac, name: displayName(c), how: 'away' as const })),
        ],
      })),
    };
    if (!plan.ops.length) {
      // Nothing to change on the router: only devices to move.
      setDone(result);
      return;
    }
    const made = plan.networks.filter((n) => n.created);
    const reached = plan.reached.map((k) => GROUPS[k].label);
    const closedIn = plan.reached.every((k) => (plan.taken.find((t) => t.key === k)?.state.reachesYou ?? 'none') === 'none');
    const summary = [
      ...made.map((n) => `${GROUPS[n.key].label}: a new network${n.ssid ? `, with the WiFi “${n.ssid}”` : ''}, walled off from your other networks.`),
      // (Only what holds after this change: a network already there may keep a way in.)
      ...(reached.length ? [`Your main network can reach ${reached.join(' and ')}${closedIn ? `; ${reached.length === 1 ? 'it' : 'they'} cannot reach your main network` : ''}.`] : []),
      ...plan.taken.flatMap((t) => t.closes.map((g) => `${closedText(g, t.network)}.`)),
      ...plan.taken.flatMap((t) => (t.lost.length ? [`These rules stop covering ${networkLabel(t.network)}, because they are for the zone it leaves: ${t.lost.join(', ')}.`] : [])),
      ...plan.moves.flatMap((m) => m.ports.map((x) => `Router port ${x.port} (${displayName(x.client)}) goes to ${groupLabel(m.key)}.`)),
      ...plan.moves.flatMap((m) => m.breaks.map((x) => `${displayName(x.client)} gets a new address, so this stops working until you point it there: ${x.uses.join(', ')}.`)),
      ...(relay && reaches ? ['The Discovery Relay passes the names of TVs, speakers and printers between these networks.'] : []),
      ...(approval ? [`New devices on ${networkLabel('lan')} wait for your approval. Every device netui knows now is approved: the list of addresses below.`] : []),
      ...(counting ? ['The firewall counts the connections it refuses. netui’s firewall script does this (the same one that does speed limits).'] : []),
      ...(made.some((n) => n.ssid) ? ['WiFi restarts once: every device drops off for about half a minute.'] : []),
      'No device moves by itself.',
    ];
    void apply.start(plan.ops, {
      summary,
      disruptive: true,
      returnTo: '/settings/networks/plan',
      onConfirmed: () => {
        forgetPurposes(Object.keys(plan.purposes));
        try {
          sessionStorage.setItem(DONE_KEY, JSON.stringify(result));
        } catch {
          // The page shows it once.
        }
        setDone(result);
      },
    });
  };

  // No wireless config at all (a router without WiFi): no radios, not loading.
  const loading = !sw || !net || !firewall.data || wireless.isPending;
  return (
    <Page title="Split Up My Network" subtitle="Keep guests, gadgets and cameras apart from your own devices, in a few steps">
      {done ? (
        <DoneView
          done={done}
          relay={relay}
          sync={relaySync.length ? () => void apply.start(relaySync, { returnTo: '/settings/networks/plan', summary: ['The Discovery Relay starts passing the names of TVs, speakers and printers between the networks you share with.'] }) : undefined}
          onFinish={finish}
        />
      ) : loading ? (
        <div class="flex justify-center py-10">
          <Spinner />
        </div>
      ) : readOnly ? (
        <Banner role="status">Only an administrator can change the networks.</Banner>
      ) : sw.unsupported ? (
        <Banner tone="warn" role="status">
          This router’s ports are set up in a way netui cannot change, so netui cannot add networks here.
        </Banner>
      ) : (
        <>
          <Steps step={step} />
          {step === 'groups' && (
            <Card title="Which Groups Do You Want?">
              <p class="text-muted">
                Your own phones and computers stay on your main network ({networkLabel('lan')}). Each group gets a network and WiFi of
                its own.
              </p>
              <div class="mt-3 grid gap-3 md:grid-cols-2">
                {GROUP_ORDER.map((k) => {
                  const Icon = GROUP_ICON[k];
                  const on = groups.has(k);
                  const taken = existing[k];
                  const state = taken ? groupState(taken, ctx) : undefined;
                  // A network can be one group only; a new one needs its name free.
                  const mine = candidates.filter((n) => n === taken || !GROUP_ORDER.some((o) => o !== k && existing[o] === n));
                  const nameFree = !net?.[GROUPS[k].name];
                  return (
                    <div key={k} class={cx('rounded-lg border p-4', on ? 'border-accent/50 bg-subtle' : 'border-line')}>
                      <div class="flex items-center gap-3">
                        <span class="grid size-9 shrink-0 place-items-center rounded-md bg-surface text-muted ring-1 ring-line">
                          <Icon size={18} />
                        </span>
                        <span class="min-w-0 flex-1">
                          <span class="block font-semibold">{GROUPS[k].label}</span>
                          <span class="block truncate text-xs text-muted">{GROUPS[k].tagline}</span>
                        </span>
                        <Toggle
                          label={GROUPS[k].label}
                          checked={on}
                          onChange={(v) => {
                            const next = new Set(groups);
                            if (v) next.add(k);
                            else next.delete(k);
                            setChosen(next);
                          }}
                        />
                      </div>
                      {on && mine.length > 0 && (
                        <Field label="Network" stacked>
                          {(id) => (
                            <select id={id} class="input" aria-label={`Network for ${GROUPS[k].label}`} value={taken ?? ''} onChange={(e) => setUse({ ...use, [k]: e.currentTarget.value })}>
                              {(nameFree || !taken) && <option value="">A new network</option>}
                              {mine.map((n) => (
                                <option key={n} value={n}>
                                  {networkLabel(n)} (yours already)
                                </option>
                              ))}
                            </select>
                          )}
                        </Field>
                      )}
                      <div class="mt-3">
                        <GroupFacts k={k} state={state} />
                      </div>
                      {taken && (
                        <p class="mt-2 text-xs text-muted">
                          Its WiFi, devices and addresses stay as they are.
                          {!!gapsOf[k]?.length && ' You can close what is open in step 3.'}
                        </p>
                      )}
                      {GROUPS[k].warn && <p class="mt-2 text-xs text-warn">{GROUPS[k].warn}</p>}
                      <More class="mt-2">
                        <p>{GROUPS[k].description}</p>
                      </More>
                    </div>
                  );
                })}
              </div>
              <div class="mt-4 flex justify-end">
                <Button variant="primary" disabled={targets.length < 2} onClick={() => setStep('devices')}>
                  Next
                </Button>
              </div>
            </Card>
          )}

          {step === 'devices' && (
            <Card title="Where Does Each Device Go?">
              <p class="text-muted">A guess from each device’s name and maker. Change any that are wrong. Nothing moves yet.</p>
              <div class="mt-3 grid items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
                {columns.map((col) => {
                  const Icon = col.key === 'stay' ? IconNetwork : GROUP_ICON[col.key];
                  return (
                    <section key={col.key} class="rounded-lg border border-line" aria-label={col.label}>
                      <h3 class="flex items-center gap-2 border-b border-line px-3 py-2 text-sm font-semibold">
                        <span class="text-muted">
                          <Icon size={15} />
                        </span>
                        <span class="min-w-0 flex-1 truncate">{col.label}</span>
                        <span class="text-xs font-normal text-muted tabular-nums">{col.devices.length}</span>
                      </h3>
                      {col.key === 'cameras' && <p class="border-b border-line px-3 py-2 text-xs text-warn">No internet here: only for cameras watched at home.</p>}
                      {col.devices.length === 0 ? (
                        <p class="px-3 py-3 text-xs text-muted">Nothing yet</p>
                      ) : (
                        <ul class="divide-y divide-line">
                          {col.devices.map((c) => {
                            const to = assigned(c);
                            const moves = to !== 'stay' && !!c.network && netOf(to) !== c.network;
                            return (
                              <li key={c.mac} class="px-3 py-2">
                                <div class="flex items-center gap-2">
                                  <ClientIcon c={c} />
                                  <span class="min-w-0 flex-1 truncate" title={c.network ? `Now on ${networkLabel(c.network)}` : 'Away right now'}>
                                    {displayName(c)}
                                  </span>
                                  <span class="shrink-0 text-muted" title={c.wireless ? 'On WiFi' : c.wired ? `On a cable (port ${c.wired.port})` : 'Away right now'}>
                                    {c.wireless ? <IconWifi size={13} /> : c.wired ? <IconEthernet size={13} /> : <span class="text-[10px]">away</span>}
                                  </span>
                                  <select
                                    class="input h-7 w-32 shrink-0 py-0 text-xs"
                                    aria-label={`Group for ${displayName(c)}`}
                                    value={to}
                                    onChange={(e) => setAssign({ ...assign, [c.mac]: e.currentTarget.value as Assign })}
                                  >
                                    {c.network && c.network !== 'lan' && !targets.some((t) => t !== 'family' && existing[t] === c.network) && (
                                      <option value="stay">Leave on {networkLabel(c.network)}</option>
                                    )}
                                    {targets.map((t) => (
                                      <option key={t} value={t}>
                                        {t === 'family' ? `Main (${networkLabel('lan')})` : GROUPS[t].label}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                {moves && (
                                  <div class="mt-1 flex flex-wrap items-center gap-1.5 pl-6 text-[11px]">
                                    <Pill tone="accent">Moves from {networkLabel(c.network!)}</Pill>
                                    {c.via && <span class="text-muted">Behind {c.via.name}: moves with it</span>}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </section>
                  );
                })}
              </div>
              <div class="mt-4 flex justify-between">
                <Button onClick={() => setStep('groups')}>Back</Button>
                <Button variant="primary" onClick={() => setStep('wifi')}>
                  Next
                </Button>
              </div>
            </Card>
          )}

          {step === 'wifi' && (
            <div class="space-y-4">
              {(Object.entries(existing) as [GroupKey, string][])
                .filter(([k]) => gapsOf[k]?.length)
                .map(([k, n]) => {
                  const gaps = gapsOf[k]!;
                  const closing = closedKinds(n, gaps, close);
                  const sharesWith = (fw && zoneOfNetwork(fw, n)?.networks.filter((x) => x !== n && x !== `${n}6`)) || [];
                  return (
                    <Card key={n} title={`Close Off ${networkLabel(n)}`}>
                      <p class="text-muted">
                        {networkLabel(n)} lets through more than {GROUPS[k].label} should. Leave open what you need.
                      </p>
                      <div class="divide-y divide-line">
                        {gaps.map((g) => {
                          const { label, hint } = gapText(g, n, sharesWith);
                          const waits = g.needsNetworks && !closing.has('networks');
                          return (
                            <ToggleRow
                              key={g.kind}
                              label={label}
                              hint={
                                g.locked === 'here'
                                  ? `You opened netui through ${networkLabel(n)}. Open it from another network to close this.`
                                  : g.locked === 'unknown'
                                    ? `netui cannot tell which network you are on. Open it at the router’s address (http://${subnets.find((x) => x.network === 'lan')?.gateway ?? '192.168.1.1'}) to close this.`
                                    : waits
                                      ? `Only together with the other networks: ${networkLabel(n)} shares their firewall zone.`
                                      : hint
                              }
                              checked={closing.has(g.kind)}
                              disabled={!!g.locked || waits}
                              onChange={(v) => setClose({ ...close, [gapKey(n, g.kind)]: v })}
                            />
                          );
                        })}
                      </div>
                    </Card>
                  );
                })}
              {create.length > 0 && (
                <Card title="WiFi for the New Groups">
                  {radios.length > 0 ? (
                    <>
                      <Field label="WiFi names start with" stacked>
                        {(id) => <input id={id} class="input" value={base} onInput={(e) => setSsidBase(e.currentTarget.value)} />}
                      </Field>
                      <div class="mt-1 grid gap-3 md:grid-cols-2">
                        {create.map((k) => (
                          <div key={k} class="rounded-lg border border-line p-3">
                            <div class="flex items-center gap-2 font-medium">
                              <IconWifi size={15} class="text-muted" /> {groupSsid(base, GROUPS[k].label)}
                            </div>
                            <Field label={`${GROUPS[k].label} WiFi password`} stacked>
                              {(id) => (
                                <input id={id} class="input font-mono" value={keys[k] ?? ''} onInput={(e) => setKeys({ ...keys, [k]: e.currentTarget.value })} />
                              )}
                            </Field>
                          </div>
                        ))}
                      </div>
                      <p class="mt-2 text-xs text-muted">Passwords made up for you. You get them again at the end, with a code to scan.</p>
                    </>
                  ) : (
                    <p class="text-muted">This router has no WiFi: the new networks reach access points and the cable ports you give them.</p>
                  )}
                </Card>
              )}

              {reaches && packages && !relay && (
                <Card title="Casting and Finding Gadgets">
                  <AddonMissing addon="discovery">Keep casting from your phone working once the TV is in another group (0.4 MB).</AddonMissing>
                  <More class="mt-1">
                    <p>
                      Apps look for TVs, speakers and printers only on their own network. The Discovery Relay passes their names on.
                      It covers what most phones and computers use; a few TVs and streaming boxes are found another way and may
                      still need their address typed in.
                    </p>
                  </More>
                </Card>
              )}

              <Card title="Extras">
                <div class="divide-y divide-line">
                  {portMoves.length > 0 && (
                    <ToggleRow
                      label="Move wired devices with their cable port"
                      hint={portMoves.map((x) => `${displayName(x.client)}: port ${x.port} → ${x.to === 'family' ? networkLabel('lan') : GROUPS[x.to].label}`).join(' · ')}
                      checked={movePorts}
                      onChange={setMovePorts}
                    />
                  )}
                  <ToggleRow
                    label="New devices wait for approval"
                    hint={`On ${networkLabel('lan')}: no internet for a new device until you approve it.`}
                    checked={approval}
                    onChange={setApproval}
                  />
                  <ToggleRow label="Count blocked attempts" hint="See which device tried what it may not." checked={counting} onChange={setCounting} />
                </div>
                <div class="mt-3 flex justify-between">
                  <Button onClick={() => setStep('devices')}>Back</Button>
                  <Button variant="primary" onClick={() => setStep('review')}>
                    Next
                  </Button>
                </div>
              </Card>
            </div>
          )}

          {step === 'review' && plan && (
            <Card title="Review">
              {!plan.ok ? (
                <Banner tone="warn" role="alert">
                  {plan.error}
                </Banner>
              ) : (
                <>
                  <div class="grid items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {[{ key: 'family' as const, network: 'lan', created: false, ssid: undefined as string | undefined }, ...plan.networks.map((n) => ({ key: n.key, network: n.network, created: n.created, ssid: n.ssid }))].map((n) => {
                      const Icon = GROUP_ICON[n.key];
                      const move = plan.moves.find((m) => m.network === n.network);
                      const taken = plan.taken.find((t) => t.network === n.network);
                      const incoming = move ? [...move.wifi, ...move.ports.map((x) => x.client), ...move.manual, ...move.away] : [];
                      const staying = clients.filter((c) => c.network === n.network && !plan.moves.some((m) => m.network !== n.network && [...m.wifi, ...m.ports.map((x) => x.client), ...m.manual, ...m.away].includes(c))).length;
                      return (
                        <section key={n.network} class="rounded-lg border border-line" aria-label={n.key === 'family' ? 'Main' : GROUPS[n.key].label}>
                          <h3 class="flex items-center gap-2 border-b border-line px-3 py-2 text-sm font-semibold">
                            <span class="text-muted">
                              <Icon size={15} />
                            </span>
                            <span class="min-w-0 flex-1 truncate">{n.key === 'family' ? `Main (${networkLabel('lan')})` : GROUPS[n.key].label}</span>
                            {n.created ? <Pill tone="accent">New</Pill> : n.key !== 'family' ? <Pill>Yours already</Pill> : null}
                          </h3>
                          <div class="space-y-2 px-3 py-2.5">
                            {n.key !== 'family' && <GroupFacts k={n.key} state={taken?.state} />}
                            {taken?.left.map((x) => (
                              <More key={x.title} label={`Still open: ${x.title}`}>
                                <p>{x.detail}</p>
                              </More>
                            ))}
                            {!!taken?.lost.length && (
                              <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
                                No longer covered by{' '}
                                {taken.lost.map((x) => (
                                  <Pill key={x} tone="warn">
                                    {x}
                                  </Pill>
                                ))}
                              </div>
                            )}
                            {n.ssid && (
                              <div class="flex items-center gap-1.5 text-xs">
                                <IconWifi size={13} class="text-muted" /> {n.ssid}
                              </div>
                            )}
                            <div class="flex flex-wrap items-center gap-1.5">
                              {incoming.map((c) => (
                                <span key={c.mac} class="inline-flex items-center gap-1.5 rounded-full border border-accent/50 px-2 py-0.5 text-xs" title="You move this one afterwards">
                                  <ClientIcon c={c} size={13} /> {displayName(c)}
                                </span>
                              ))}
                              {staying > 0 && <span class="text-xs text-muted">{incoming.length ? '+ ' : ''}{staying} already here</span>}
                              {!incoming.length && !staying && <span class="text-xs text-muted">No devices yet</span>}
                            </div>
                          </div>
                        </section>
                      );
                    })}
                  </div>
                  <div class="mt-3">
                  <CanRow label="Also">
                    {plan.reached.map((k) => (
                      <Can key={k} ok>
                        Main reaches {GROUPS[k].label}
                      </Can>
                    ))}
                    {reaches && (
                      <Can ok={relay ? true : 'partly'} title={relay ? undefined : 'The Discovery Relay is not installed: install it on the previous step or under Sharing'}>
                        {relay ? 'Apps find gadgets' : 'Apps will not find gadgets yet'}
                      </Can>
                    )}
                    {approval && <Can ok>New devices wait</Can>}
                    {counting && <Can ok>Blocked attempts counted</Can>}
                    {aps.length > 0 && create.length > 0 && <Can ok>Access points follow</Can>}
                  </CanRow>
                  </div>
                  {plan.moves.some((m) => m.breaks.length) && (
                    <div class="mt-3">
                      <Banner tone="warn" role="status">
                        A device gets a new address on its new network. What names the old one stops working until you point it there:
                        <ul class="mt-1.5 space-y-1">
                          {plan.moves.flatMap((m) => m.breaks).map((x) => (
                            <li key={x.client.mac} class="flex flex-wrap items-center gap-1.5">
                              <span class="font-medium">{displayName(x.client)}</span>
                              {x.uses.map((u) => (
                                <Pill key={u} tone="warn">
                                  {u}
                                </Pill>
                              ))}
                            </li>
                          ))}
                        </ul>
                        <More class="mt-1.5" label="How to fix them">
                          <p>
                            Once the device is on its new network, open it under Client Devices, Settings, and change its fixed address to one
                            there: everything that names the old address moves along in the same change. Or leave the device where it is.
                          </p>
                        </More>
                      </Banner>
                    </div>
                  )}
                  {plan.moves.length > 0 && (
                    <p class="mt-3 text-xs text-muted">
                      <span class="rounded-full border border-accent/50 px-1.5 py-0.5">Outlined</span> devices are the ones you move afterwards;
                      until then they keep working where they are.
                    </p>
                  )}
                </>
              )}
              <p class="mt-3 text-xs text-muted">
                {create.length > 0 && radios.length > 0 && 'WiFi restarts once (about half a minute). '}You can undo it under Change History.
              </p>
              <div class="mt-3 flex justify-between">
                <Button onClick={() => setStep('wifi')}>Back</Button>
                <Button variant="primary" disabled={!plan.ok || apply.busy || (!plan.ops.length && !plan.moves.length)} onClick={run}>
                  Set It Up
                </Button>
              </div>
            </Card>
          )}
        </>
      )}
    </Page>
  );
}
