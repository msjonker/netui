import { useMemo, useState } from 'preact/hooks';
import { Link } from 'wouter-preact';
import type { UciConfig, UciSection } from '../../api/types';
import { list, str } from '../../api/uci';
import { useApply } from '../../api/useApply';
import { displayName, frameMac, type Client } from '../../model/clients';
import { networkLabel, type Subnet } from '../../model/network';
import { copyOps, coveredWays } from '../../model/internetRules';
import { zoneList } from '../../model/policy';
import {
  DAYS,
  newTrafficRule,
  normalizeTrafficRules,
  scheduleLabel,
  removeTrafficRuleOps,
  trafficRuleOps,
  validateTrafficRule,
  type TrafficRule,
  type TrafficRuleDraft as D,
} from '../../model/trafficRules';
import { useDraft } from '../../lib/useDraft';
import { Drawer, Modal } from '../../components/overlay';
import { IconChevronRight, IconExternal, IconLock, IconPlus, IconShield, IconTrash } from '../../components/icons';
import { Can } from '../../components/Reach';
import { AddressHoldMark } from './AddressHold';
import { movesShares } from '../../model/shareOrder';
import { shareSentenceOf } from '../../model/sharing';
import { AdminButton } from '../../components/AdminButton';
import { Banner, Button, Card, Dot, Empty, Field, FormSection, Pill, Segmented, ToggleRow, cx } from '../../components/ui';
import { zoneLabel } from './PolicyTab';
import { LUCI_RULES, PLAN, protoLabel } from './shared';

interface Ctx {
  fw: UciConfig;
  subnets: Subnet[];
  clients: Client[];
  network?: UciConfig;
  dhcp?: UciConfig;
}

type Opts = [string, string][];

/** A labelled select over [value, label] pairs. */
function Choice({ label, value, options, onChange, error }: { label: string; value: string; options: Opts; onChange: (v: string) => void; error?: string }) {
  return (
    <Field label={label} stacked error={error}>
      {(id) => (
        <select id={id} class="input" value={value} onChange={(e) => onChange(e.currentTarget.value)}>
          {options.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

function Text({ label, value, onInput, error, hint }: { label: string; value: string; onInput: (v: string) => void; error?: string; hint?: string }) {
  return (
    <Field label={label} stacked error={error} hint={hint}>
      {(id) => <input id={id} class="input font-mono" value={value} onInput={(e) => onInput(e.currentTarget.value)} />}
    </Field>
  );
}

const PROTOS: Opts = [
  ['all', 'Any'],
  ['tcp udp', 'TCP and UDP'],
  ['tcp', 'TCP'],
  ['udp', 'UDP'],
  ['icmp', 'ICMP (ping)'],
];

function sourceLabel(d: D, clients: Client[]): string {
  if (d.source === 'network') return networkLabel(d.srcNetwork);
  if (d.source === 'ip') return d.srcIp;
  return d.macs
    .map((m) => {
      const c = clients.find((x) => frameMac(x) === m);
      return c ? displayName(c) : m;
    })
    .join(', ');
}

function destLabel(d: D, clients: Client[]): string {
  const where =
    d.dest === 'internet'
      ? 'Internet'
      : d.dest === 'network'
        ? networkLabel(d.destNetwork)
        : d.dest === 'devices'
          ? d.destMacs.map((m) => clients.find((c) => c.mac === m)).map((c, i) => (c ? displayName(c) : d.destMacs[i])).join(', ')
          : d.destIp;
  return d.proto === 'all' ? where : `${where} · ${protoLabel(d.proto)} ${d.port}`.trim();
}

/** Plain description of a rule netui cannot edit. */
function rawLabels(s: UciSection, fw: UciConfig) {
  const zones = zoneList(fw);
  const side = (z: unknown, ...extra: unknown[]) =>
    [str(z) === '*' ? 'Any' : zoneLabel(str(z), zones), ...extra.flatMap(list)].join(' · ');
  const days = [...list(s.weekdays), [str(s.start_time), str(s.stop_time)].filter(Boolean).join('-')].join(' ').trim();
  return {
    src: side(s.src, s.src_ip, s.src_mac),
    dest: `${side(s.dest, s.dest_ip)} · ${protoLabel(list(s.proto).join(' ') || 'tcp udp')} ${list(s.dest_port).join(' ')}`.trim(),
    schedule: days || 'Always',
  };
}

/** Checkboxes over the devices; `macOf` says which MAC a rule names for each. */
function DevicePicker({
  legend,
  clients,
  chosen,
  macOf,
  note,
  onChange,
}: {
  legend: string;
  clients: (Client | { mac: string; randomMac: boolean })[];
  chosen: string[];
  macOf: (c: Client | { mac: string }) => string;
  note?: (c: Client | { mac: string }) => string | undefined;
  onChange: (macs: string[]) => void;
}) {
  return (
    <fieldset class="py-2.5">
      <legend class="pb-1.5 text-muted">{legend}</legend>
      <div class="max-h-52 divide-y divide-line overflow-y-auto rounded-md border border-line">
        {clients.map((c) => {
          const mac = macOf(c);
          const n = note?.(c);
          return (
            <label key={c.mac} class="flex h-9 cursor-pointer items-center gap-2 px-3 hover:bg-hover">
              <input
                type="checkbox"
                checked={chosen.includes(mac)}
                onChange={(e) => onChange(e.currentTarget.checked ? [...chosen, mac] : chosen.filter((m) => m !== mac))}
              />
              <span class="min-w-0 flex-1 truncate">{displayName(c as Client)}</span>
              <span class="font-mono text-[11px] text-muted">{n ?? mac}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

function TrafficRuleForm({ rule, ctx, onClose }: { rule?: TrafficRule; ctx: Ctx; onClose: () => void }) {
  const apply = useApply();
  const source = useMemo(() => rule?.draft ?? newTrafficRule(ctx.subnets[0]?.network), [rule]);
  const { draft: d, dirty, stale, reset, update } = useDraft(source);
  const [touched, setTouched] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  if (!d) return null;

  const errors = validateTrafficRule(d, ctx, rule?.draft);
  const valid = Object.keys(errors).length === 0;
  const show = (k: keyof D) => (touched || rule ? errors[k] : undefined);
  const nets: Opts = ctx.subnets.map((s) => [s.network, networkLabel(s.network)]);
  const pickable = [
    ...ctx.clients,
    ...d.macs.filter((m) => !ctx.clients.some((c) => frameMac(c) === m)).map((mac) => ({ mac, randomMac: false })),
  ];
  const submit = () => {
    setTouched(true);
    if (!valid) return;
    // Closing on confirm (not before): a new rule's form would add a duplicate if left open.
    const ops = trafficRuleOps(d, rule?.section, ctx);
    void apply.start(ops, {
      ...PLAN,
      onConfirmed: onClose,
      ...(movesShares(ops) ? { summary: ['Blocks win over shares: a share this rule covers stops working while the rule is on.'] } : {}),
    });
  };
  const err = (k: keyof D) =>
    show(k) && (
      <p class="pt-1 text-xs text-bad" role="alert">
        {show(k)}
      </p>
    );

  return (
    <Drawer
      title={rule ? rule.name : 'Add Traffic Rule'}
      icon={<IconShield size={20} />}
      onClose={onClose}
      footer={
        <>
          {rule && (
            <Button variant="danger" class="mr-auto" onClick={() => setConfirmDelete(true)} disabled={apply.busy}>
              <IconTrash size={14} /> Remove
            </Button>
          )}
          <Button onClick={dirty ? reset : onClose} disabled={apply.busy}>
            {dirty ? 'Reset' : 'Cancel'}
          </Button>
          <Button variant="primary" onClick={submit} disabled={apply.busy || (!!rule && (!dirty || !valid))}>
            {rule ? 'Apply Changes' : 'Add'}
          </Button>
        </>
      }
    >
      <div class="px-5">
        {stale && (
          <div class="mt-4">
            <Banner tone="warn" role="status" actions={<Button onClick={reset}>Load Latest</Button>}>
              This rule was changed on the router while you were editing.
            </Banner>
          </div>
        )}
        <FormSection title="Rule">
          <Field label="Name" stacked error={show('name')}>
            {(id) => <input id={id} class="input" value={d.name} onInput={(e) => update({ name: e.currentTarget.value })} />}
          </Field>
          <ToggleRow label="Enabled" checked={d.enabled} onChange={(enabled) => update({ enabled })} />
          <div class="py-2.5">
            <Segmented
              label="Action"
              value={d.action}
              onChange={(action) => update({ action })}
              options={[
                { value: 'block', label: 'Block' },
                { value: 'allow', label: 'Allow' },
              ]}
            />
          </div>
        </FormSection>
        <FormSection title="Source">
          <Choice
            label="Source"
            value={d.source}
            onChange={(v) => update({ source: v as D['source'] })}
            options={[
              ['network', 'A network'],
              ['devices', 'Client devices'],
              ['ip', 'IP addresses'],
            ]}
          />
          {d.source === 'network' && (
            <Choice label="Source network" value={d.srcNetwork} options={nets} onChange={(srcNetwork) => update({ srcNetwork })} error={show('srcNetwork')} />
          )}
          {d.source === 'devices' && (
            <>
              {/* The MAC the router hears (a repeater's WiFi address). */}
              <DevicePicker
                legend="Devices (matched by MAC address)"
                clients={pickable}
                chosen={d.macs}
                macOf={(c) => frameMac(c as Client)}
                onChange={(macs) => update({ macs })}
              />
              {err('macs')}
            </>
          )}
          {d.source === 'ip' && (
            <Text label="Source addresses" value={d.srcIp} onInput={(srcIp) => update({ srcIp })} error={show('srcIp')} hint="Separate several with spaces." />
          )}
        </FormSection>
        <FormSection title="Destination">
          <Choice
            label="Destination"
            value={d.dest}
            onChange={(v) => update({ dest: v as D['dest'] })}
            options={[
              ['internet', 'Internet'],
              ['network', 'A local network'],
              ['devices', 'Client devices'],
              ['ip', 'IP addresses'],
            ]}
          />
          {d.dest === 'devices' && (
            <>
              <DevicePicker
                legend="Devices (by their address)"
                clients={ctx.clients.filter((c) => c.reservation?.ip || c.ip || d.destMacs.includes(c.mac))}
                chosen={d.destMacs}
                macOf={(c) => c.mac}
                note={(c) => {
                  const x = c as Client;
                  return x.reservation?.ip ?? (x.ip ? `${x.ip} · becomes fixed` : undefined);
                }}
                onChange={(destMacs) => update({ destMacs })}
              />
              {err('destMacs')}
              {d.action === 'block' && (
                <p class="pb-2">
                  <Can ok="partly" title="A rule can name a device only by its IPv4 address. To block IPv6 too, choose its network as the destination.">
                    Blocks IPv4 only
                  </Can>
                </p>
              )}
            </>
          )}
          {d.dest === 'network' && (
            <Choice
              label="Destination network"
              value={d.destNetwork}
              options={[['', 'Choose…'], ...nets]}
              onChange={(destNetwork) => update({ destNetwork })}
              error={show('destNetwork')}
            />
          )}
          {d.dest === 'ip' && (
            <Text label="Destination addresses" value={d.destIp} onInput={(destIp) => update({ destIp })} error={show('destIp')} hint="Separate several with spaces." />
          )}
          <Choice label="Protocol" value={d.proto} options={PROTOS} onChange={(v) => update({ proto: v as D['proto'] })} />
          {d.proto.startsWith('tcp') || d.proto === 'udp' ? (
            <Text label="Ports" value={d.port} onInput={(port) => update({ port })} error={show('port')} hint="Optional, e.g. 443 or 8000-8100." />
          ) : null}
        </FormSection>
        <FormSection title="Schedule">
          <Choice
            label="Schedule"
            value={d.schedule}
            onChange={(v) => update({ schedule: v as D['schedule'] })}
            options={[
              ['always', 'Always'],
              ['custom', 'Custom'],
            ]}
          />
          {d.schedule === 'custom' && (
            <>
              <div role="group" aria-label="Days" class="flex flex-wrap gap-1 py-2.5">
                {DAYS.map((x) => (
                  <button
                    key={x}
                    type="button"
                    aria-pressed={d.days.includes(x)}
                    onClick={() => update({ days: DAYS.filter((y) => (y === x) !== d.days.includes(y)) })}
                    class={cx('h-7 w-11 rounded-md border text-xs', d.days.includes(x) ? 'border-accent bg-accent-soft text-accent' : 'border-line text-muted')}
                  >
                    {x}
                  </button>
                ))}
              </div>
              {err('days')}
              <div class="grid grid-cols-2 gap-3">
                <Field label="From" stacked error={show('start')}>
                  {(id) => <input id={id} type="time" class="input" value={d.start} onInput={(e) => update({ start: e.currentTarget.value })} />}
                </Field>
                <Field label="Until" stacked error={show('stop')}>
                  {(id) => <input id={id} type="time" class="input" value={d.stop} onInput={(e) => update({ stop: e.currentTarget.value })} />}
                </Field>
              </div>
              <p class="pb-2 text-xs text-muted">
                {scheduleLabel(d)}, router time. No days means every day. 22:00 until 06:00 runs past midnight. Connections
                open when a block starts may last until they close.
              </p>
            </>
          )}
        </FormSection>
      </div>
      {confirmDelete && rule && (
        <Modal
          title={`Remove "${rule.name}"?`}
          onClose={() => setConfirmDelete(false)}
          footer={
            <>
              <Button onClick={() => setConfirmDelete(false)}>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setConfirmDelete(false);
                  void apply.start(removeTrafficRuleOps(rule.section, ctx), PLAN);
                }}
              >
                Remove
              </Button>
            </>
          }
        >
          <p class="text-muted">Matching traffic falls back to the zone policy.</p>
        </Modal>
      )}
    </Drawer>
  );
}

/** What refuses traffic; anything else (MARK, NOTRACK) only tags it for another part of the router. */
const BLOCKS = new Set(['REJECT', 'DROP']);

/** The devices behind single addresses or MACs in a rule, for a muted line under it: "tv, printer". */
function holders(values: unknown, clients: Client[]): string {
  return list(values as never)
    .map((v) => v.replace(/\/32$/, '').toLowerCase())
    .map((v) => clients.find((c) => c.reservation?.ip === v || frameMac(c) === v || c.mac === v) ?? clients.find((c) => c.ip === v))
    .filter((c): c is Client => !!c)
    .map(displayName)
    .join(', ');
}

/** The ways out a rule to the internet covers, where there are several: "WAN, VPN Service". */
function Ways({ s, fw, network }: { s: UciSection; fw: UciConfig; network?: UciConfig }) {
  const w = coveredWays(s, fw, network);
  if (!w) return null;
  const names = w.zones.map((z) => networkLabel(z.networks[0] ?? z.name)).join(', ');
  return <span class={cx('block truncate text-xs', w.all ? 'text-muted' : 'text-warn')}>{w.all ? names : `${names} only`}</span>;
}

export function TrafficRulesTab(ctx: Ctx) {
  const { fw, subnets, clients, network, dhcp } = ctx;
  const apply = useApply();
  const uncovered = useMemo(() => (network ? copyOps(fw, network) : []), [fw, network]);
  const rules = useMemo(() => normalizeTrafficRules({ fw, subnets, network, clients, dhcp }), [fw, subnets, network, clients, dhcp]);
  // A share is described with today's names; its stored name is from when it was made.
  const share = useMemo(() => ({ fw, dhcp, subnets, clients }), [fw, dhcp, subnets, clients]);
  const [sel, setSel] = useState<string | null>(null);
  const current = rules.find((r) => r.section === sel && r.draft);

  return (
    <>
      {/* The tab names the list; its add button sits above it. */}
      <div class="mb-3 flex justify-end">
        <Button variant="primary" onClick={() => setSel('new')}>
          <IconPlus size={14} /> Add Traffic Rule
        </Button>
      </div>
      {uncovered.length > 0 && (
        <div class="mb-3">
          <Banner
            tone="warn"
            role="status"
            actions={
              <AdminButton disabled={apply.busy} onClick={() => void apply.start(uncovered, PLAN)}>
                Cover Every Way Out
              </AdminButton>
            }
          >
            Traffic through the VPN service can get past your rules to the internet.
          </Banner>
        </div>
      )}
      <Card flush>
        {rules.length === 0 ? (
          <Empty>No traffic rules. Zone policies decide what is allowed.</Empty>
        ) : (
          <div class="overflow-x-auto">
            <table class="table">
              <thead>
                <tr>
                  {['Name', 'Action', 'Source', 'Destination', 'Schedule', 'Status'].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                  <th>
                    <span class="sr-only">Where it is changed</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r) => {
                  const l = r.draft
                    ? { src: sourceLabel(r.draft, clients), dest: destLabel(r.draft, clients), schedule: scheduleLabel(r.draft) }
                    : rawLabels(r.raw, fw);
                  const allow = r.target === 'ACCEPT';
                  return (
                    <tr
                      key={r.section}
                      data-clickable={r.draft ? '' : undefined}
                      aria-selected={sel === r.section}
                      onClick={r.draft ? () => setSel(r.section) : undefined}
                    >
                      <td class="font-medium">{shareSentenceOf(r.section, share) ?? r.name}</td>
                      <td>
                        <Pill tone={allow ? 'ok' : BLOCKS.has(r.target) ? 'bad' : 'neutral'}>{allow ? 'Allow' : BLOCKS.has(r.target) ? 'Block' : 'Mark'}</Pill>
                      </td>
                      <td class="max-w-56">
                        <span class="block truncate">{l.src}</span>
                        {!r.draft && holders([...list(r.raw.src_ip), ...list(r.raw.src_mac)], clients) && (
                          <span class="block truncate text-xs text-muted">{holders([...list(r.raw.src_ip), ...list(r.raw.src_mac)], clients)}</span>
                        )}
                        {r.draft?.source === 'ip' && holders(r.raw.src_ip, clients) && (
                          <span class="block truncate text-xs text-muted">{holders(r.raw.src_ip, clients)}</span>
                        )}
                      </td>
                      <td class="max-w-64">
                        <span class="block truncate">{l.dest}</span>
                        {r.draft?.dest === 'internet' && <Ways s={r.raw} fw={fw} network={network} />}
                        {(r.draft?.dest === 'ip' || !r.draft) && holders(r.raw.dest_ip, clients) && (
                          <span class="block truncate text-xs text-muted">{holders(r.raw.dest_ip, clients)}</span>
                        )}
                        {/* An address DHCP could hand to another device. */}
                        {(r.draft?.dest === 'ip' || !r.draft) &&
                          list(r.raw.dest_ip).slice(0, 1).map((ip) => (
                            <AddressHoldMark key={ip} ip={ip} what="this rule" clients={clients} dhcp={dhcp} subnets={subnets} />
                          ))}
                      </td>
                      <td>{l.schedule}</td>
                      <td>
                        <Dot tone={r.enabled ? 'ok' : 'neutral'} /> {r.enabled ? 'Active' : 'Disabled'}
                      </td>
                      <td class="text-right whitespace-nowrap">
                        {r.draft ? (
                          <IconChevronRight size={14} class="inline text-muted" aria-label="Edit" />
                        ) : r.owner ? (
                          <Link class="inline-flex items-center gap-0.5 text-xs text-accent" href={r.owner.href} onClick={(e: Event) => e.stopPropagation()}>
                            Change in {r.owner.label}
                            <IconChevronRight size={12} />
                          </Link>
                        ) : (
                          <a class="inline-flex items-center gap-1 text-xs text-muted hover:text-accent" href={LUCI_RULES} target="_blank" rel="noreferrer" title="netui cannot say all of this rule: change it in LuCI">
                            <IconLock size={12} /> Edit in LuCI <IconExternal size={11} />
                          </a>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {sel === 'new' && <TrafficRuleForm ctx={ctx} onClose={() => setSel(null)} />}
      {current && <TrafficRuleForm key={current.section} rule={current} ctx={ctx} onClose={() => setSel(null)} />}
    </>
  );
}
