import { useState } from 'preact/hooks';
import { Link } from 'wouter-preact';
import { getSession } from '../../api/ubus';
import { deviceList, suggestGroup } from '../../model/deviceGroups';
import { useClients, useSwitch } from '../../model/hooks';
import { canAddVlan, editView } from '../../model/ports';
import { Banner } from '../../components/ui';

const KEY = 'netui.splitDismissed';

function dismissed(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * One network with gadgets or cameras on it next to the family's computers:
 * a nudge towards Split Up My Network, until it is waved off. Only where the
 * router can add networks at all. Loaded on demand.
 */
export function SplitSuggestion() {
  const { clients, subnets } = useClients();
  const { sw: shown } = useSwitch();
  const [off, setOff] = useState(dismissed);
  const sw = shown && editView(shown);
  if (off || getSession()?.readOnly || subnets.length !== 1 || !sw || sw.unsupported || !canAddVlan(sw)) return null;
  const gadgets = clients.filter((c) => c.network === subnets[0]!.network && (suggestGroup(c) === 'smart' || suggestGroup(c) === 'cameras'));
  if (gadgets.length < 2) return null;
  const dismiss = () => {
    setOff(true);
    try {
      localStorage.setItem(KEY, '1');
    } catch {
      // Private browsing: for this page only.
    }
  };
  return (
    <div class="lg:col-span-3">
      <Banner
        role="status"
        actions={
          <>
            <button type="button" class="px-2 text-[13px] text-muted hover:text-fg" onClick={dismiss}>
              Not Now
            </button>
            <Link
              href="/settings/networks/plan"
              class="inline-flex h-8 items-center rounded-md border border-transparent bg-accent px-3 text-[13px] font-medium text-white hover:bg-accent-hover"
            >
              Split It Up
            </Link>
          </>
        }
      >
        {deviceList(gadgets)} share a network with your computers and phones. Giving them their own keeps a hacked gadget away
        from everything else.
      </Banner>
    </div>
  );
}
