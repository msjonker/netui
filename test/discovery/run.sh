#!/bin/sh
# Inside the OpenWrt rootfs container (scripts/test-discovery.sh). The router
# has a LAN (br-lan, a phone at .50) and an IoT network (br-iot, a printer at
# .2 announcing printing and file sharing). For each firewall config: load it
# as fw4 compiles it, run netui's firewall script the way fw4's include does
# (it writes the relay's config), start the relay, and ask from the phone.
mkdir -p /var/lock /var/run /var/run/avahi-daemon
if command -v apk >/dev/null; then
	apk update >/dev/null 2>&1 && apk add ip-full python3-light avahi-nodbus-daemon >/dev/null 2>&1
else
	opkg update >/dev/null 2>&1 && opkg install ip-full python3-light avahi-nodbus-daemon >/dev/null 2>&1
fi || { echo 'installing the test tools failed' >&2; exit 1; }
cp /src/openwrt/files/usr/share/netui/limits.sh /tmp/limits.sh
sh /src/openwrt/strip-comments.sh /tmp/limits.sh

cat > /etc/config/network <<'NET'
config interface 'lan'
	option device 'br-lan'
config interface 'iot'
	option device 'br-iot'
NET

M="python3 /src/test/discovery/mdns.py"
setup() {
	sysctl -qw net.ipv4.ip_forward=1
	for n in lan:1 iot:10; do
		name=${n%:*}; o=${n#*:}
		ip link add br-$name type bridge
		ip addr add 192.168.$o.1/24 dev br-$name
		ip link set br-$name up
	done
	host() { # ns bridge ip
		ip netns add $1
		ip link add v$1 type veth peer name p$1
		ip link set v$1 master $2 up
		ip link set p$1 netns $1
		ip netns exec $1 ip link set lo up
		ip netns exec $1 ip link set p$1 up
		ip netns exec $1 ip addr add $3/24 dev p$1
		ip netns exec $1 ip route add default via ${3%.*}.1
	}
	host phone br-lan 192.168.1.50
	host printer br-iot 192.168.10.2
	ip link set dev br-lan multicast on; ip link set dev br-iot multicast on
}
teardown() {
	pkill -f mdns.py 2>/dev/null || true
	avahi-daemon -k 2>/dev/null || true
	for h in phone printer; do
		ip link del v$h 2>/dev/null || true
		ip netns del $h 2>/dev/null || true
	done
	ip link del br-lan 2>/dev/null || true
	ip link del br-iot 2>/dev/null || true
	nft flush ruleset
	sleep 1
}

fail=0
check() { # what got want
	if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi
}

run() { # config
	teardown
	setup
	cp /out/$1.uci /etc/config/firewall
	fw4 print > /tmp/ruleset.nft 2>/tmp/fw4.err || { cat /tmp/fw4.err; exit 1; }
	nft -f /tmp/ruleset.nft
	sh /tmp/limits.sh >/tmp/limits.out 2>&1 || true
	# (No netifd or procd here: those complaints are the container's.)
	grep -vE 'netlink|Failed to connect to ubus|Command failed|Unable to connect' /tmp/limits.out | sed 's/^/     script: /' 
	grep -q '^# netui: discovery relay' /etc/avahi/avahi-daemon.conf || { echo "FAIL $1: relay config not written"; return 1; }
	avahi-daemon -k 2>/dev/null; sleep 1
	avahi-daemon -D -f /etc/avahi/avahi-daemon.conf || { echo "FAIL $1: relay did not start"; return 1; }
	ip netns exec printer $M serve 192.168.10.2 _ipp._tcp _smb._tcp > /tmp/serve.log &
	# Before the relay is up: the printer itself answers, so the network is there.
	# The relay checks its own name on each network first.
	sleep 4
}

# The avahi config as the package ships it stands for one somebody wrote by
# hand: it has no netui marker.
cp /etc/avahi/avahi-daemon.conf /tmp/avahi.theirs
run shared || exit 1
check "a config that was not netui's is set aside" "$(cmp -s /etc/avahi/avahi-daemon.conf.netui-orig /tmp/avahi.theirs && echo kept)" "kept"
grep -E '^(allow-interfaces|enable-reflector|reflect-filters)=' /etc/avahi/avahi-daemon.conf | sed 's/^/     /'
check "shared: the phone finds the printer for printing" "$(ip netns exec phone $M ask _ipp._tcp)" "Test Device._ipp._tcp.local."
check "shared: file sharing is not passed (not shared)" "$(ip netns exec phone $M ask _smb._tcp)" ""

run norule || exit 1
check "without the 5353 rule: the relay runs" "$(avahi-daemon -c && echo running)" "running"
check "without the 5353 rule: the IoT network's answers never reach the relay" "$(ip netns exec phone $M ask _ipp._tcp)" ""

# The last share gone: their config is theirs again, and netui's copy of it is gone.
cp /out/none.uci /etc/config/firewall
sh /tmp/limits.sh >/dev/null 2>&1 || true
check "with nothing shared, their config is back" "$(cmp -s /etc/avahi/avahi-daemon.conf /tmp/avahi.theirs && echo back)" "back"
check "and nothing of netui's is left beside it" "$(ls /etc/avahi | grep -c netui-orig)" "0"
# And once more with nothing shared: a config that is not netui's is never touched.
sh /tmp/limits.sh >/dev/null 2>&1 || true
check "a config netui does not own is left alone" "$(cmp -s /etc/avahi/avahi-daemon.conf /tmp/avahi.theirs && echo same)" "same"

# The add-on's own install order: netui's marked config first, so avahi never
# starts with the package's (which listens on every interface).
if command -v apk >/dev/null; then apk del avahi-nodbus-daemon >/dev/null 2>&1; else opkg remove avahi-nodbus-daemon >/dev/null 2>&1; fi
rm -rf /etc/avahi
mkdir -p /etc/avahi; printf "# netui: discovery relay (not set up yet)\n[server]\nallow-interfaces=lo\n[reflector]\nenable-reflector=no\n" > /etc/avahi/avahi-daemon.conf
if command -v apk >/dev/null; then apk add avahi-nodbus-daemon >/dev/null 2>&1; else opkg install avahi-nodbus-daemon >/dev/null 2>&1; fi
check "installing avahi keeps the config that was there" "$(head -n 1 /etc/avahi/avahi-daemon.conf | cut -c1-24)" "# netui: discovery relay"
rm -f /etc/avahi/avahi-daemon.conf.apk-new /etc/avahi/avahi-daemon.conf-opkg
sh /tmp/limits.sh >/dev/null 2>&1 || true
check "with nothing shared it listens nowhere" "$(grep -E '^(allow-interfaces|enable-reflector)=' /etc/avahi/avahi-daemon.conf | tr '\n' ' ')" "allow-interfaces=lo enable-reflector=no "
cp /out/shared.uci /etc/config/firewall
setup; sh /tmp/limits.sh >/dev/null 2>&1 || true
check "and a share turns it on for the networks involved" "$(grep -E '^(allow-interfaces|enable-reflector)=' /etc/avahi/avahi-daemon.conf | tr '\n' ' ')" "allow-interfaces=br-iot,br-lan enable-reflector=yes "
check "its own config is never set aside as someone else's" "$(ls /etc/avahi | grep -c netui-orig)" "0"

teardown
exit $fail
