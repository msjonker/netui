// The groups of Split Up My Network, and which one a device probably belongs
// in, from its name and maker. On its own (not in homePlan.ts) because the
// Dashboard's suggestion needs only this.

import { clientKind, displayName, type Client } from './clients';

export type GroupKey = 'guests' | 'smart' | 'cameras' | 'work';
/** 'stay': leave the device on the network it is on. */
export type Assign = 'stay' | 'family' | GroupKey;

/** Where a device probably belongs, from its name and maker; undefined for routers and switches. */
export function suggestGroup(c: Client): Exclude<Assign, 'stay'> | undefined {
  switch (clientKind(c)) {
    case 'tv':
    case 'speaker':
    case 'iot':
      return 'smart';
    case 'camera':
      return 'cameras';
    case 'network':
      return undefined;
    default:
      return 'family';
  }
}

/** A camera or doorbell, by its name or maker. */
export const isCamera = (c: Client): boolean => suggestGroup(c) === 'cameras';

/** "Living room TV, speaker and 3 more" */
export function deviceList(cs: Client[], max = 3): string {
  const names = cs.map(displayName);
  if (names.length <= max) return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? '');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}
