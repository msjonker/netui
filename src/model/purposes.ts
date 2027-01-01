// What each network is for (Trusted, Guests, Smart home...), as chosen on the
// Access Map or by Split Up My Network: which checks the Access Map runs, and
// which network the wizard takes for which group. Kept on the router as one
// `netui_purpose` section per network in the firewall config (fw4 ignores the
// type), so every browser sees the same. A choice not saved there yet (a
// read-only login, or made before netui kept them on the router) stays in
// this browser; where the router has one, the router's counts.

import type { UciConfig } from '../api/types';
import { sectionsOfType, str, type UciOp } from '../api/uci';
import { PURPOSES, type Purpose } from './access';

export type Purposes = Record<string, Purpose>;

const KEY = 'netui.networkPurposes';
export const PURPOSE_TYPE = 'netui_purpose';
const sectionFor = (network: string) => `netui_purpose_${network}`;

const KNOWN = new Set<string>(PURPOSES.map((p) => p.value));
const known = (entries: [string, string | undefined][]): Purposes =>
  Object.fromEntries(entries.filter(([, v]) => v !== undefined && KNOWN.has(v))) as Purposes;

/** What this browser keeps by itself. */
export function loadPurposes(): Purposes {
  try {
    return known(Object.entries(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, string>));
  } catch {
    return {};
  }
}

export function savePurposes(p: Purposes) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // Private browsing: the choice lasts for this page only.
  }
}

/** Once the router has them: this browser's own copies go, or they would come back after someone clears the router's. */
export function forgetPurposes(networks: string[]) {
  const mine = loadPurposes();
  savePurposes(Object.fromEntries(Object.entries(mine).filter(([n]) => !networks.includes(n))));
}

/** What the router keeps. */
export function routerPurposes(fw: UciConfig | undefined): Purposes {
  return known(sectionsOfType(fw ?? {}, PURPOSE_TYPE).flatMap((s): [string, string | undefined][] => (str(s.network) ? [[str(s.network)!, str(s.purpose)]] : [])));
}

/** The router's choices, and this browser's for the networks it has none for. */
export const allPurposes = (fw: UciConfig | undefined): Purposes => ({ ...loadPurposes(), ...routerPurposes(fw) });

/** Ops that keep a network's purpose on the router; undefined takes it back. */
export function purposeOps(fw: UciConfig, network: string, purpose: Purpose | undefined): UciOp[] {
  const have = sectionsOfType(fw, PURPOSE_TYPE).filter((s) => str(s.network) === network);
  const [first, ...rest] = have;
  const drop = (purpose ? rest : have).map((s): UciOp => ({ op: 'delete', config: 'firewall', section: s['.name'] }));
  if (!purpose) return drop;
  if (first) return [...drop, ...(str(first.purpose) === purpose ? [] : [{ op: 'set', config: 'firewall', section: first['.name'], values: { purpose } } satisfies UciOp])];
  return [{ op: 'add', config: 'firewall', type: PURPOSE_TYPE, name: sectionFor(network), values: { network, purpose } }];
}
