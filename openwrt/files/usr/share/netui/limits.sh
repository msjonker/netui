# netui: limits per device and per person (Clients > a device > Speed limit,
# People > Pause and Bedtime).
#
# fw4 sources this on every firewall start and reload, through the script
# include netui adds with the first limit or person
# (`config include 'netui_limits'`). It reads two section types from the
# firewall config, which fw4 itself ignores:
#
# netui_limit (mac, download and upload in Mbit/s): the bridge table "netui".
#   Frames the router sends to a device (its downloads) and receives from it
#   (its uploads) beyond the rate are dropped. Matching on the bridge by MAC
#   covers IPv4 and IPv6, devices behind access points (they bridge), and
#   still holds with software flow offloading; hardware offloading bypasses
#   it.
#
# netui_person (name, list mac, paused, paused_until, bedtime, list bed_day,
#   bed_start, bed_stop): the inet table "netui". Its forward chain runs just
#   before fw4's, so it also stops connections that were already open; it
#   rejects what the person's devices send through the router (the internet,
#   other networks) while paused (until paused_until, epoch seconds, if set)
#   and during bedtime. The router itself (DHCP, DNS) and devices on the same
#   network stay reachable. Connections the flow offloader already took over
#   skip it until they close.
#
# netui_approval (list network, list mac): new devices wait for approval.
#   On those networks a device whose MAC is not listed gets addresses, names
#   and time from the router and nothing else: the inet table rejects what it
#   sends through the router and to the router's other services; netdev
#   hooks on the router's own ports and WiFi drop what it sends to other
#   devices on the same network (see the approval part at the end).
#
# Bedtime is in the router's time zone, a night per bed_day ("Mon" is the
# night from Monday into Tuesday). nft compares hours and days in UTC and does
# not move the day when it converts a local hour, so the windows are turned
# into UTC here with the current offset; after a daylight saving change they
# are an hour off until the next firewall reload (any apply, or a restart).
#
# netui_discovery (list network, list service): the discovery relay between
#   networks (Firewall & Security > Sharing). The relay is avahi's reflector;
#   its config is not UCI, so it is written here from the section, and avahi
#   restarted only when it changed. See discovery() below.
#
# netui_watch (enabled): count what the firewall refuses (Access Map >
#   Blocked Attempts). Two sets in fw4's own table, ip and ipv6, keyed by
#   source . destination . protocol . port, each with a counter and a week's
#   timeout from the last attempt, filled by one rule at the top of fw4's
#   handle_reject chain for new TCP/UDP connections that come in on a local
#   network's device (never the internet's: scans would fill it). handle_reject
#   is where fw4 sends everything it rejects; a zone or rule set to DROP is not
#   counted. fw4 rebuilds its chains on every reload but keeps sets and their
#   elements, so the rule is added again here and the counts carry on.
#
# Values come from UCI, which anyone with access can edit, so only MAC
# addresses and plain numbers reach nft, and only interface names and service
# types the patterns below allow reach avahi's config.

# One run at a time: a firewall reload and the WiFi hotplug hook can coincide,
# and two runs side by side would each add the counting rule.
if command -v flock >/dev/null 2>&1; then
	exec 9>/var/lock/netui-limits.lock
	flock 9
fi

TZ="$(cat /etc/TZ 2>/dev/null)" ucode -e '
const uci = require("uci").cursor();
const mac_re = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

// Mbit/s -> bytes per second; 0 for none.
const rate = (v) => match(v ?? "", /^[0-9]+(\.[0-9]+)?$/) && +v > 0 ? int(+v * 125000) : 0;
// A quarter second of burst keeps TCP from stalling at the limit.
const burst = (r) => r / 4 > 32768 ? int(r / 4) : 32768;
const down = [], up = [];
uci.foreach("firewall", "netui_limit", (s) => {
	if (s.enabled == "0" || !match(s.mac ?? "", mac_re))
		return;
	const mac = lc(s.mac), d = rate(s.download), u = rate(s.upload);
	if (d)
		push(down, `ether daddr ${mac} limit rate over ${d} bytes/second burst ${burst(d)} bytes drop`);
	if (u)
		push(up, `ether saddr ${mac} limit rate over ${u} bytes/second burst ${burst(u)} bytes drop`);
});

const now = time();
// Minutes east of UTC right now, from TZ (the router setting).
const offset = int((timegm(localtime(now)) - now) / 60);
const minutes = (v) => {
	const m = match(v ?? "", /^([0-9]{1,2}):([0-9]{2})$/);
	return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : null;
};
const hhmm = (m) => sprintf("\"%02d:%02d\"", int(m / 60), m % 60);
const list = (v) => type(v) == "array" ? v : v == null ? [] : [ v ];

// [day, from, to) pieces in UTC, day 0 = Sunday as nft counts, minutes of day.
function bedtime(s) {
	const start = minutes(s.bed_start), stop = minutes(s.bed_stop);
	if (start == null || stop == null || start == stop)
		return [];
	const length = (stop - start + 1440) % 1440;
	const out = [];
	for (let d in list(s.bed_day)) {
		const i = index(DAYS, lc(substr(d, 0, 3)));
		if (i < 0)
			continue;
		// Minutes of the week from Monday 00:00 UTC.
		let from = ((i * 1440 + start - offset) % 10080 + 10080) % 10080;
		let left = length;
		while (left > 0) {
			const day = int(from / 1440), at = from % 1440;
			const n = left < 1440 - at ? left : 1440 - at;
			push(out, [ (day + 1) % 7, at, at + n ]);
			left -= n;
			from = (from + n) % 10080;
		}
	}
	return out;
}

const blocks = [];
uci.foreach("firewall", "netui_person", (s) => {
	const macs = filter(list(s.mac), (m) => match(m, mac_re));
	if (!length(macs))
		return;
	const who = length(macs) > 1 ? `{ ${join(", ", map(macs, lc))} }` : lc(macs[0]);
	if (s.paused == "1") {
		const until = match(s.paused_until ?? "", /^[0-9]{1,12}$/) ? +s.paused_until : 0;
		if (!until)
			push(blocks, `ether saddr ${who} reject`);
		else if (until > now)
			push(blocks, `ether saddr ${who} meta time < ${until} reject`);
	}
	if (s.bedtime == "1")
		for (let p in bedtime(s))
			push(blocks, `ether saddr ${who} meta day ${p[0]}` +
				(p[1] > 0 ? ` meta hour >= ${hhmm(p[1])}` : "") +
				(p[2] < 1440 ? ` meta hour < ${hhmm(p[2])}` : "") + " reject");
});

// New devices wait for approval (netui_approval, see the header). The
// inet table here; the same network (netdev hooks) further down.
const appr = uci.get_all("firewall", "netui_approval");
const approved = [], l3 = [];
if (appr?.[".type"] == "netui_approval" && appr.enabled != "0" && length(list(appr.network))) {
	for (let m in list(appr.mac))
		if (match(m, mac_re) && index(approved, lc(m)) < 0)
			push(approved, lc(m));
	// Access points this gateway adopted are approved whatever the list says:
	// they carry the traffic of everyone else, and fetch their own updates.
	let reg;
	try {
		reg = json(require("fs").readfile("/etc/netui/devices.json") ?? "{}");
	}
	catch (e) {
	}
	for (let m in keys(reg?.devices ?? {}))
		if (match(m, mac_re) && index(approved, lc(m)) < 0)
			push(approved, lc(m));
	let dump;
	const bus = require("ubus").connect();
	if (bus) {
		dump = bus.call("network.interface", "dump")?.interface;
		bus.disconnect();
	}
	for (let n in list(appr.network)) {
		if (!match(n, /^[A-Za-z0-9_]+$/))
			continue;
		let dev;
		for (let i in dump ?? [])
			if (i.interface == n)
				dev = i.l3_device ?? i.device;
		dev ??= uci.get("network", n, "device");
		if (dev && match(dev, /^[A-Za-z0-9_.@-]{1,15}$/))
			push(l3, dev);
	}
}
const approved_set = `\tset approved {\n\t\ttype ether_addr\n${length(approved) ? `\t\telements = { ${join(", ", approved)} }\n` : ""}\t}\n`;

print("add table bridge netui\ndelete table bridge netui\n");
if (length(down) || length(up)) {
	print("table bridge netui {\n");
	print("\tchain download {\n\t\ttype filter hook output priority 0; policy accept;\n");
	for (let r in down) print(`\t\t${r}\n`);
	print("\t}\n\tchain upload {\n\t\ttype filter hook input priority 0; policy accept;\n");
	for (let r in up) print(`\t\t${r}\n`);
	print("\t}\n}\n");
}
print("add table inet netui\ndelete table inet netui\n");
if (length(blocks) || length(l3)) {
	print("table inet netui {\n");
	if (length(l3)) {
		const devs = join(", ", map(l3, (d) => `"${d}"`));
		print(approved_set);
		// The router itself: addresses, names and time only.
		print("\tchain approval_in {\n\t\ttype filter hook input priority filter - 1; policy accept;\n");
		// Only connections the device itself opened (also ones open from before it
		// had to wait, so a change that cuts off this browser is never confirmed
		// and rolls back). Its replies to the router (adopting a new access
		// point, say) get through.
		print(`\t\tiifname { ${devs} } ether saddr != @approved ct direction original meta l4proto { tcp, udp } th dport != { 53, 67, 68, 123, 546, 547 } reject\n`);
		print("\t}\n");
	}
	print("\tchain forward {\n\t\ttype filter hook forward priority filter - 1; policy accept;\n");
	if (length(l3))
		print(`\t\tiifname { ${join(", ", map(l3, (d) => `"${d}"`))} } ether saddr != @approved reject\n`);
	for (let r in blocks) print(`\t\t${r}\n`);
	print("\t}\n}\n");
}
' | TZ=UTC0 nft -f -

# The discovery relay. netui's own avahi config starts with a marker line (the
# add-on writes one before it installs avahi, so avahi never starts listening
# everywhere). A config without the marker is someone else's: it is left
# alone until a share needs the relay, then kept in
# avahi-daemon.conf.netui-orig while netui's is in place and put back when the
# last such share goes.
ucode -e '
import { readfile, writefile, access, rename, unlink } from "fs";
const uci = require("uci").cursor();
const CONF = "/etc/avahi/avahi-daemon.conf", ORIG = CONF + ".netui-orig";
const INIT = "/etc/init.d/avahi-daemon";
const MARK = "# netui: discovery relay";
const list = (v) => type(v) == "array" ? v : v == null ? [] : [ v ];

if (!access(INIT))
	exit(0);

const s = uci.get_all("firewall", "netui_discovery");
const devices = [], services = [];
if (s?.[".type"] == "netui_discovery" && s.enabled != "0") {
	// Each network by its layer 3 device (a bridge), as avahi names interfaces.
	let dump;
	const bus = require("ubus").connect();
	if (bus) {
		dump = bus.call("network.interface", "dump")?.interface;
		bus.disconnect();
	}
	for (let n in list(s.network)) {
		if (!match(n, /^[A-Za-z0-9_]+$/))
			continue;
		let dev;
		for (let i in dump ?? [])
			if (i.interface == n)
				dev = i.l3_device ?? i.device;
		dev ??= uci.get("network", n, "device");
		if (dev && match(dev, /^[A-Za-z0-9_.@-]{1,15}$/) && index(devices, dev) < 0)
			push(devices, dev);
	}
	for (let t in list(s.service))
		if (match(t, /^_[A-Za-z0-9-]{1,63}\._(tcp|udp)$/) && index(services, t) < 0)
			push(services, t);
}
const want = length(devices) >= 2 && length(services) > 0;

const current = readfile(CONF) ?? "";
const ours = substr(current, 0, length(MARK)) == MARK;
if (!want && !ours)
	exit(0);

// (Not lines of their own: packaging takes lines out that start with #.)
const NOTE = "\n# Written on every firewall start and reload from the firewall config section" +
	"\n# netui_discovery: change the shares in netui, not this file.";

function conf(on) {
	return `${MARK} between networks (Firewall & Security > Sharing).${NOTE}
[server]
use-ipv4=yes
use-ipv6=yes
check-response-ttl=no
use-iff-running=no
allow-interfaces=${length(devices) ? join(",", devices) : "lo"}

[publish]
publish-addresses=yes
publish-hinfo=no
publish-workstation=no
publish-domain=yes

[reflector]
enable-reflector=${on ? "yes" : "no"}
reflect-ipv=no
reflect-filters=${join(",", services)}

[rlimits]
rlimit-core=0
rlimit-data=4194304
rlimit-fsize=0
rlimit-nofile=64
rlimit-stack=4194304
rlimit-nproc=3
`;
}

const sh = (cmd) => system(cmd + " >/dev/null 2>&1");
// Restarts in the background: fw4 waits for this script, avahi takes a second.
// (9: the lock of this script, which a background job must not keep.)
const later = (cmd) => system(`(${cmd}) </dev/null >/dev/null 2>&1 9>&- &`);
const restart = () => later(`${INIT} enable; ${INIT} restart`);
const running = () => sh(`${INIT} running`) == 0;

if (want) {
	// Someone else`s config: set aside, the newest one each time.
	if (!ours && current != "")
		writefile(ORIG, current);
	const next = conf(true);
	if (next != current) {
		writefile(CONF, next);
		restart();
	}
	else if (!running())
		restart();
}
else if (access(ORIG)) {
	// Nothing to relay and the avahi was someone else`s: theirs again.
	rename(ORIG, CONF);
	if (running())
		later(`${INIT} restart`);
}
else {
	// netui`s own avahi with nothing to relay: off, and listening nowhere.
	if (current != conf(false))
		writefile(CONF, conf(false));
	if (running() || sh(`${INIT} enabled`) == 0)
		later(`${INIT} stop; ${INIT} disable`);
}
'

# Blocked attempts (netui_watch).
ucode -e '
const uci = require("uci").cursor();
const list = (v) => type(v) == "array" ? v : v == null ? [] : [ v ];
const w = uci.get_all("firewall", "netui_watch");
const on = w?.[".type"] == "netui_watch" && w.enabled != "0";
if (!on) {
	print("destroy set inet fw4 netui_blocked4\ndestroy set inet fw4 netui_blocked6\n");
	exit(0);
}
let dump;
const bus = require("ubus").connect();
if (bus) {
	dump = bus.call("network.interface", "dump")?.interface;
	bus.disconnect();
}
const devices = [];
const add = (d) => { if (d && match(d, /^[A-Za-z0-9_.@-]{1,15}$/) && index(devices, d) < 0) push(devices, d); };
uci.foreach("firewall", "zone", (z) => {
	// The internet: masquerading or named wan (a zone called lan never is).
	if (z.name != "lan" && (z.name == "wan" || index([ "1", "true", "yes", "on", "enabled" ], lc(z.masq ?? "")) >= 0))
		return;
	for (let d in list(z.device))
		add(d);
	for (let n in list(z.network)) {
		let dev;
		for (let i in dump ?? [])
			if (i.interface == n)
				dev = i.l3_device ?? i.device;
		add(dev ?? uci.get("network", n, "device"));
	}
});
if (!length(devices))
	exit(0);
const devs = join(", ", map(devices, (d) => `"${d}"`));
// Run outside a firewall reload (package install, an add-on), the rule from
// the last run is still there: replace it, never count twice.
const fd = require("fs").popen("nft -a list chain inet fw4 handle_reject 2>/dev/null");
if (fd) {
	for (let l = fd.read("line"); length(l); l = fd.read("line")) {
		const m = match(l, /!netui: blocked attempts.*# handle ([0-9]+)/);
		if (m)
			print(`delete rule inet fw4 handle_reject handle ${m[1]}\n`);
	}
	fd.close();
}
for (let f in [ [ "4", "ipv4_addr", "ip" ], [ "6", "ipv6_addr", "ip6" ] ]) {
	print(`add set inet fw4 netui_blocked${f[0]} { type ${f[1]} . ${f[1]} . inet_proto . inet_service; flags dynamic, timeout; timeout 7d; size 1024; counter; }\n`);
	print(`insert rule inet fw4 handle_reject iifname { ${devs} } ct state new meta l4proto { tcp, udp } update @netui_blocked${f[0]} { ${f[2]} saddr . ${f[2]} daddr . meta l4proto . th dport } comment "!netui: blocked attempts"\n`);
}
' | nft -f - 2>&1 | logger -t netui-firewall

# New devices waiting for approval, on the same network: netdev ingress hooks
# on this router's own ports and WiFi interfaces. A frame from a MAC that is
# not approved passes only when it is for the router itself (the inet table
# above deals with it there) or is one of the broadcasts a device needs to
# get an address: ARP, DHCP, and IPv6 neighbor discovery. Everything else it
# sends to the network is dropped, other broadcast and multicast included
# (a unicast IP packet can ride in a broadcast frame).
#
# Not the bridge family: on stock kernels it has no meta matches (iifname,
# ibrname; kmod-nft-bridge is not installed), and frames a DSA switch passes
# to the router show no VLAN there (bench, DL-WRX36). At ingress an untagged
# frame belongs to the VLAN its port gives it (bridge-vlan "u"), and so does
# one tagged with that VLAN or with VLAN 0, which a bridge takes the same
# way; on a trunk a frame says its VLAN.
#
# What never reaches the router's CPU is not filtered, and nothing here can
# change that: two devices on the same WiFi network of one radio, devices
# behind the same access point, repeater or switch, and on most routers two
# devices on the router's own cable ports (the switch chip passes those
# frames itself). A waiting device can also still answer ARP. Its own nft
# batch, so a failure here cannot take the limits down with it.
ucode -e '
import { readfile, access, popen } from "fs";
const uci = require("uci").cursor();
const list = (v) => type(v) == "array" ? v : v == null ? [] : [ v ];
const mac_re = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const dev_re = /^[A-Za-z0-9_.@-]{1,15}$/;
const sys = (p) => trim(readfile(p) ?? "");

print("add table netdev netui\ndelete table netdev netui\n");
const appr = uci.get_all("firewall", "netui_approval");
if (appr?.[".type"] != "netui_approval" || appr.enabled == "0" || !length(list(appr.network)))
	exit(0);

const approved = [];
for (let m in list(appr.mac))
	if (match(m, mac_re) && index(approved, lc(m)) < 0)
		push(approved, lc(m));
let reg;
try {
	reg = json(readfile("/etc/netui/devices.json") ?? "{}");
}
catch (e) {
}
for (let m in keys(reg?.devices ?? {}))
	if (match(m, mac_re) && index(approved, lc(m)) < 0)
		push(approved, lc(m));

let dump, wifi;
const bus = require("ubus").connect();
if (bus) {
	dump = bus.call("network.interface", "dump")?.interface;
	wifi = bus.call("network.wireless", "status");
	bus.disconnect();
}
const exists = (d) => match(d ?? "", dev_re) && access(`/sys/class/net/${d}`);
const add = (arr, d) => { if (exists(d) && index(arr, d) < 0) push(arr, d); };
const router = [];
const own = (d) => {
	const m = lc(sys(`/sys/class/net/${d}/address`));
	if (match(m, mac_re) && index(router, m) < 0)
		push(router, m);
};
// Each WiFi interface with its network(s) and the VLANs it carries tagged (a mesh trunk).
const radios = [];
for (let r, radio in wifi ?? {})
	for (let i in radio.interfaces ?? [])
		if (exists(i.ifname))
			push(radios, { ifname: i.ifname, networks: list(i.config?.network), tagged: map(filter(list(i.section ? uci.get("wireless", i.section, "network_vlan") : null), (v) => match(v, /:t$/)), (v) => +split(v, ":")[0]) });

// Per network: its devices and which of their frames are its own.
const chains = [];
for (let n in list(appr.network)) {
	if (!match(n, /^[A-Za-z0-9_]+$/))
		continue;
	let dev;
	for (let i in dump ?? [])
		if (i.interface == n)
			dev = i.l3_device ?? i.device;
	dev ??= uci.get("network", n, "device");
	if (!exists(dev))
		continue;
	own(dev);
	const untagged = [], tagged = [];
	const sub = match(dev, /^(.+)\.([0-9]+)$/);
	if (sub && sys(`/sys/class/net/${sub[1]}/bridge/vlan_filtering`) == "1") {
		const br = sub[1], vid = +sub[2];
		own(br);
		uci.foreach("network", "bridge-vlan", (v) => {
			if (v.device != br || +v.vlan != vid)
				return;
			for (let p in list(v.ports)) {
				const m = match(p, /^([^:]+)(:(.*))?$/);
				if (m)
					add(m[3] != null && index(m[3], "t") >= 0 ? tagged : untagged, m[1]);
			}
		});
		for (let r in radios) {
			if (index(r.networks, n) >= 0)
				add(untagged, r.ifname);
			else if (index(r.tagged, vid) >= 0)
				add(tagged, r.ifname);
		}
		if (length(untagged))
			push(chains, { devs: untagged, mine: [ "ether type != 8021q", `vlan id { 0, ${vid} }` ] });
		const trunks = filter(tagged, (d) => index(untagged, d) < 0);
		if (length(trunks))
			push(chains, { devs: trunks, mine: [ `vlan id ${vid}` ] });
	}
	else if (sys(`/sys/class/net/${dev}/bridge/vlan_filtering`) == "0") {
		// A plain bridge: every port it has now (WiFi that comes up later runs this again, hotplug).
		const fd = popen(`ls /sys/class/net/${dev}/brif 2>/dev/null`);
		for (let p in split(trim(fd?.read("all") ?? ""), "\n"))
			add(untagged, p);
		fd?.close();
		if (length(untagged))
			push(chains, { devs: untagged, mine: [ "" ] });
	}
}
if (!length(chains) || !length(router))
	exit(0);
print("table netdev netui {\n");
print(`\tset approved {\n\t\ttype ether_addr\n${length(approved) ? `\t\telements = { ${join(", ", approved)} }\n` : ""}\t}\n`);
print(`\tchain waiting {
		ether daddr { ${join(", ", router)} } accept
		ether daddr & 01:00:00:00:00:00 == 00:00:00:00:00:00 drop
		meta protocol arp accept
		meta protocol ip udp dport 67 accept
		meta protocol ip6 udp dport 547 accept
		meta protocol ip6 icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert, mld-listener-report, mld-listener-done, mld2-listener-report } accept
		drop
	}
`);
let i = 0;
for (let c in chains) {
	print(`\tchain approval${i++} {\n\t\ttype filter hook ingress devices = { ${join(", ", map(c.devs, (d) => `"${d}"`))} } priority 0; policy accept;\n`);
	print("\t\tether saddr @approved accept\n");
	for (let m in c.mine)
		print(`\t\t${m} jump waiting\n`);
	print("\t}\n");
}
print("}\n");
' | nft -f - 2>&1 | logger -t netui-firewall
