// A firewall rule names one destination zone, but the internet can be several:
// the WAN, and a VPN service's tunnel. A traffic rule to "Internet" is
// therefore one rule per way out: the one people see and edit (to the WAN) and
// a copy for each other way (sections netui_also_<n>), or a block would let
// everything through that goes into the tunnel. The copies are made again as a
// set, in the rules' own order, whenever one of the rules or the ways out
// changes; edits made outside netui leave them out of step until then
// (Traffic Rules and Health Check say so).
//
// Only netui's own rules: one made in LuCI means the zone it names.

import type { UciConfig, UciSection, UciValue } from '../api/types';
import { sectionsOfType, str, type UciOp } from '../api/uci';
import { internetZone, zoneList, type Zone } from './policy';
import { withOps } from './reconnect';

export const RULE_PREFIX = 'netui: rule ';
const COPY = /^netui_also_\d+$/;

/** A copy of a traffic rule for another way out: not a rule of its own. */
export const isCopy = (section: string) => COPY.test(section);

const valuesOf = (s: UciSection, dest?: string): Record<string, UciValue> => ({
  ...(Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('.'))) as Record<string, UciValue>),
  ...(dest ? { dest } : {}),
});
/** For comparing: options in any order. */
const key = (v: Record<string, UciValue>) => JSON.stringify(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)));

const copies = (fw: UciConfig) => sectionsOfType(fw, 'rule').filter((s) => isCopy(s['.name']));

/** The zones that lead to the internet, the one rules name first. */
function waysOut(fw: UciConfig, network: UciConfig): Zone[] {
  const main = internetZone(fw, network);
  const ways = zoneList(fw, network).filter((z) => z.internet);
  return [...ways.filter((z) => z.name === main), ...ways.filter((z) => z.name !== main)];
}

/** Ops that bring the copies in step with the rules and the ways out; none when they are. */
export function copyOps(fw: UciConfig, network: UciConfig): UciOp[] {
  const [main, ...others] = waysOut(fw, network);
  const rules = sectionsOfType(fw, 'rule').filter(
    (s) => !isCopy(s['.name']) && (str(s.name) ?? '').startsWith(RULE_PREFIX) && !!main && str(s.dest) === main.name,
  );
  const want = others.flatMap((z) => rules.map((s) => valuesOf(s, z.name)));
  const have = copies(fw);
  if (want.length === have.length && want.every((v, i) => key(v) === key(valuesOf(have[i]!)))) return [];
  return [
    ...have.map((s): UciOp => ({ op: 'delete', config: 'firewall', section: s['.name'] })),
    ...want.map((values, i): UciOp => ({ op: 'add', config: 'firewall', type: 'rule', name: `netui_also_${i + 1}`, values })),
  ];
}

/** `ops`, and what they mean for the copies. */
export function withCopies(ops: UciOp[], fw: UciConfig, network: UciConfig | undefined): UciOp[] {
  if (!network || !ops.length) return ops;
  return [...ops, ...copyOps(withOps(fw, 'firewall', ops), withOps(network, 'network', ops))];
}

/** Which ways out a rule to the internet covers; undefined when there is only one. */
export function coveredWays(s: UciSection, fw: UciConfig, network: UciConfig | undefined): { all: boolean; zones: Zone[] } | undefined {
  if (!network) return undefined;
  const ways = waysOut(fw, network);
  if (ways.length < 2 || str(s.dest) !== ways[0]!.name) return undefined;
  const have = new Set(copies(fw).map((c) => key(valuesOf(c))));
  const zones = ways.filter((z, i) => i === 0 || have.has(key(valuesOf(s, z.name))));
  return { all: zones.length === ways.length, zones };
}
