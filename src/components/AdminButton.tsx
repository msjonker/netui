import type { ComponentProps } from 'preact';
import { getSession } from '../api/ubus';
import { Button } from './ui';

/** A button for what the router refuses to a read-only login: not shown to one. */
export function AdminButton(p: ComponentProps<typeof Button>) {
  return getSession()?.readOnly ? null : <Button {...p} />;
}
