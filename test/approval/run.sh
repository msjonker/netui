#!/bin/sh
# Inside the OpenWrt rootfs container (scripts/test-approval.sh): netui's
# firewall script with new devices waiting for approval on the LAN, on a
# VLAN-filtering bridge as netui sets one up (LAN = VLAN 1 on br-lan.1, IoT =
# VLAN 10 on br-lan.10), probed between network namespaces:
#   ok1 (LAN, approved)  w1 (LAN, waiting)  t1 (LAN behind a trunk, waiting)
#   i1, i2 (IoT, no approval there)
mkdir -p /var/lock /var/run/netns
if command -v apk >/dev/null; then
	apk update >/dev/null 2>&1 && apk add ip-full ip-bridge python3-light >/dev/null 2>&1
else
	opkg update >/dev/null 2>&1 && opkg install ip-full ip-bridge python3-light >/dev/null 2>&1
fi || { echo 'installing the test tools failed' >&2; exit 1; }
cp /src/openwrt/files/usr/share/netui/limits.sh /tmp/limits.sh
sh /src/openwrt/strip-comments.sh /tmp/limits.sh

cat > /etc/config/network <<'NET'
config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'vok1'
	list ports 'vap1'
	list ports 'vw1'
	list ports 'vtrunk'
	list ports 'vi1'
	list ports 'vi2'
config bridge-vlan
	option device 'br-lan'
	option vlan '1'
	list ports 'vok1:u*'
	list ports 'vap1:u*'
	list ports 'vw1:u*'
	list ports 'vtrunk:t'
config bridge-vlan
	option device 'br-lan'
	option vlan '10'
	list ports 'vi1:u*'
	list ports 'vi2:u*'
	list ports 'vtrunk:t'
config interface 'lan'
	option device 'br-lan.1'
config interface 'iot'
	option device 'br-lan.10'
config interface 'guest'
	option device 'br-guest'
NET
# An adopted access point (the gateway's registry), not in the list: approved all the same.
mkdir -p /etc/netui
echo '{"devices":{"02:00:00:00:01:03":{"name":"Lab AP"}}}' > /etc/netui/devices.json
cat > /etc/config/firewall <<'FW'
config netui_approval 'netui_approval'
	list network 'lan'
	list network 'guest'
	list mac '02:00:00:00:01:01'
	list mac '02:00:00:00:20:01'
FW

ip link add br-lan type bridge vlan_filtering 1
ip link set br-lan up
bridge vlan add dev br-lan vid 1 self
bridge vlan add dev br-lan vid 10 self
for v in 1:1 10:10; do
	vid=${v%:*}; o=${v#*:}
	ip link add link br-lan name br-lan.$vid type vlan id $vid
	ip addr add 192.168.$o.1/24 dev br-lan.$vid
	ip link set br-lan.$vid up
done
sysctl -qw net.ipv4.ip_forward=1
host() { # name vid ip mac
	ip netns add $1
	ip link add v$1 type veth peer name p$1
	ip link set v$1 master br-lan up
	bridge vlan del dev v$1 vid 1
	bridge vlan add dev v$1 vid $2 pvid untagged
	ip link set p$1 netns $1
	ip netns exec $1 ip link set lo up
	ip netns exec $1 ip link set p$1 address $4
	ip netns exec $1 ip link set p$1 up
	ip netns exec $1 ip addr add $3/24 dev p$1
	ip netns exec $1 ip route add default via ${3%.*}.1
}
host ok1 1 192.168.1.10 02:00:00:00:01:01
host ap1 1 192.168.1.12 02:00:00:00:01:03
host w1 1 192.168.1.11 02:00:00:00:01:02
host i1 10 192.168.10.10 02:00:00:00:10:01
host i2 10 192.168.10.11 02:00:00:00:10:02
# A trunk (an access point's uplink) with a device on VLAN 1 behind it.
ip netns add t1
ip link add vtrunk type veth peer name ptrunk
ip link set vtrunk master br-lan up
bridge vlan del dev vtrunk vid 1
bridge vlan add dev vtrunk vid 1
bridge vlan add dev vtrunk vid 10
ip link set ptrunk netns t1
ip netns exec t1 ip link set lo up
ip netns exec t1 ip link set ptrunk up
ip netns exec t1 ip link add link ptrunk name pt.1 type vlan id 1
ip netns exec t1 ip link set pt.1 address 02:00:00:00:01:09
ip netns exec t1 ip link set pt.1 up
ip netns exec t1 ip addr add 192.168.1.19/24 dev pt.1
ip netns exec t1 ip route add default via 192.168.1.1

# A network on a plain bridge (no VLAN filtering), as on a stock router.
ip link add br-guest type bridge
ip addr add 192.168.20.1/24 dev br-guest
ip link set br-guest up
plain() { # name ip mac
	ip netns add $1
	ip link add v$1 type veth peer name p$1
	ip link set v$1 master br-guest up
	ip link set p$1 netns $1
	ip netns exec $1 ip link set lo up
	ip netns exec $1 ip link set p$1 address $3
	ip netns exec $1 ip link set p$1 up
	ip netns exec $1 ip addr add $2/24 dev p$1
	ip netns exec $1 ip route add default via 192.168.20.1
}
plain gok 192.168.20.10 02:00:00:00:20:01
plain gw 192.168.20.11 02:00:00:00:20:02

# Listeners: the router (22 = admin, 53 = DNS), every device on 80.
L="python3 /src/test/approval/listen.py"
$L 22 53 > /dev/null &
for h in ok1 w1 t1 ap1 i1 i2 gok gw; do ip netns exec $h $L 80 > /dev/null & done
sleep 1

# Ways around a filter that only looks at plain unicast frames: the waiting
# device tags its frames with its own VLAN (1) or with VLAN 0, which the bridge
# takes like untagged ones, or puts a packet for one device in a broadcast
# frame. Each is sent once before the rules load (it must arrive: the test
# itself works) and once after (it must not).
ip netns exec ok1 $L --sink 9999 /tmp/ok1.udp &
ip netns exec i2 $L --sink 9999 /tmp/i2.udp &
for v in 0 1; do
	ip netns exec w1 ip link add link pw1 name pw1.$v type vlan id $v
	ip netns exec w1 ip link set pw1.$v up
	ip netns exec w1 ip neigh replace 192.168.1.10 lladdr 02:00:00:00:01:01 dev pw1.$v
done
sleep 1
sneak() { # label
	ip netns exec w1 $L --send 192.168.1.10 9999 "$1-plain"
	ip netns exec w1 $L --send 192.168.1.10 9999 "$1-vlan1" pw1.1
	ip netns exec w1 $L --send 192.168.1.10 9999 "$1-vlan0" pw1.0
	ip netns exec w1 ip neigh replace 192.168.1.10 lladdr ff:ff:ff:ff:ff:ff dev pw1
	ip netns exec w1 $L --send 192.168.1.10 9999 "$1-broadcast"
	ip netns exec w1 ip neigh del 192.168.1.10 dev pw1
	ip netns exec i1 $L --send 192.168.10.11 9999 "$1-iot"
	sleep 1
}
sneak before

sh /tmp/limits.sh >/tmp/limits.out 2>&1
nft list table netdev netui >/dev/null 2>&1 || { echo "FAIL: no netdev table"; cat /tmp/limits.out; exit 1; }

fail=0
probe() { # from ip port want
	got=$(ip netns exec $1 python3 /src/test/approval/listen.py --connect $2 $3)
	if [ "$got" = "$4" ]; then echo "ok   $1 -> $2:$3 $got"; else echo "FAIL $1 -> $2:$3: got $got, want $4"; fail=1; fi
}
# Approved: everything as before.
probe ok1 192.168.1.1 22 open
probe ok1 192.168.10.10 80 open
probe ok1 192.168.1.19 80 refused-or-blocked
# An adopted access point is approved by the registry.
probe ap1 192.168.10.10 80 open
probe ap1 192.168.1.1 22 open
# The router reaches a waiting device (adopting a new access point): its reply comes back.
got=$(python3 /src/test/approval/listen.py --connect 192.168.1.11 80)
if [ "$got" = open ]; then echo "ok   router -> w1:80 open"; else echo "FAIL router -> w1:80: got $got, want open"; fail=1; fi
# Waiting on an access port: DNS on the router only.
probe w1 192.168.1.1 53 open
probe w1 192.168.1.1 22 refused-or-blocked
probe w1 192.168.10.10 80 refused-or-blocked
probe w1 192.168.1.10 80 refused-or-blocked
probe ok1 192.168.1.11 80 refused-or-blocked
# Waiting behind a trunk (tagged frames): the same.
probe t1 192.168.1.1 53 open
probe t1 192.168.1.10 80 refused-or-blocked
probe t1 192.168.10.10 80 refused-or-blocked
# IoT has no approval: untouched, also the same VLAN through the trunk port.
probe i1 192.168.10.11 80 open
probe i1 192.168.1.1 22 open
# Tagged and broadcast frames from the waiting device (see "sneak" above).
sneak after
got() { grep -qx "$1" "$2" 2>/dev/null && echo arrived || echo dropped; }
check() { # label file line want
	r=$(got "$3" "$2")
	if [ "$r" = "$4" ]; then echo "ok   $1: $r"; else echo "FAIL $1: $r, want $4"; fail=1; fi
}
for k in plain vlan1 vlan0 broadcast; do
	check "w1 -> ok1 udp, $k frame, before the rules" /tmp/ok1.udp "before-$k" arrived
	check "w1 -> ok1 udp, $k frame, waiting" /tmp/ok1.udp "after-$k" dropped
done
check "i1 -> i2 udp (no approval on IoT), before" /tmp/i2.udp before-iot arrived
check "i1 -> i2 udp (no approval on IoT), after" /tmp/i2.udp after-iot arrived
# The plain bridge: the same, by bridge name.
probe gok 192.168.20.1 22 open
probe gw 192.168.20.1 53 open
probe gw 192.168.20.1 22 refused-or-blocked
probe gw 192.168.20.10 80 refused-or-blocked
probe gok 192.168.20.11 80 refused-or-blocked
probe gw 192.168.10.10 80 refused-or-blocked
nft list table netdev netui | grep -E "drop|hook" | sed 's/^/     /'
# nft must keep the rules as written: a MAC match read inside the VLAN header
# prints as "vlan pcp", "@ll,..." and the like.
if nft list table netdev netui | grep -qE '@ll|vlan pcp|vlan dei'; then echo "FAIL: nft compiled a rule into something else"; fail=1; fi
# The trunk rule also lets a waiting device reach the router itself: the
# frames to its MAC pass, so DNS above worked through the trunk.
exit $fail
