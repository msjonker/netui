#!/bin/sh
# Runs inside an OpenWrt rootfs container of its own (scripts/test-plugins.sh):
# netui-agent's access-point script, which turns a router into an access point,
# from the configurations people have. It must get to the end (the network
# reload, a stand-in here) from every one of them: stopping halfway leaves an
# adopted device that still routes.
SRC=${1:-/src}
mkdir -p /tmp/stub /var/run /var/lock /usr/libexec/netui-agent /etc/config/kept-by-someone
cp "$SRC"/openwrt/agent/files/usr/libexec/netui-agent/* /usr/libexec/netui-agent/
sh "$SRC/openwrt/strip-comments.sh" /usr/libexec/netui-agent/*
printf '#!/bin/sh\necho "$*" >>/tmp/ran\n' >/tmp/stub/service
chmod +x /tmp/stub/service
export PATH=/tmp/stub:$PATH
touch /etc/config/wireless
failed=0

# name, /etc/config/dhcp ('-': no such file), the LAN's protocol afterwards
try() {
	rm -rf /etc/netui-agent /tmp/ran
	cat >/etc/config/network <<UCI
config device
	option name 'br-lan'
	option type 'bridge'
	list ports 'lan1'
config interface 'lan'
	option device 'br-lan'
	option proto 'static'
	option ipaddr '192.168.1.2'
	option netmask '255.255.255.0'
UCI
	if [ "$2" = - ]; then rm -f /etc/config/dhcp; else printf "$2" >/etc/config/dhcp; fi
	sh /usr/libexec/netui-agent/access-point apply >/tmp/ap.log 2>&1
	rc=$?
	proto=$(uci -q get network.lan.proto)
	serving=$(uci -q show dhcp | sed -n "s/\.interface='lan'$//p" | while read -r p; do [ "$(uci -q get "$p.ignore")" = 1 ] || echo "$p"; done)
	if [ $rc = 0 ] && [ "$(cat /tmp/ran 2>/dev/null)" = 'network reload' ] && [ "$proto" = "$3" ] && [ -z "$serving" ] &&
		[ -f /etc/netui-agent/before/config/network ]; then
		echo "ok    $1: becomes an access point, LAN $proto"
	else
		echo "FAIL  $1: exit $rc, LAN $proto, still serving DHCP: ${serving:-none}, $(tail -n 1 /tmp/ap.log)"
		failed=1
	fi
}

try 'a router' "config dhcp 'lan'\n\toption interface 'lan'\n" dhcp
try 'a router whose DHCP section has no name' "config dhcp\n\toption interface 'lan'\n" dhcp
try 'an access point with DHCP switched off' "config dhcp 'lan'\n\toption interface 'lan'\n\toption ignore '1'\n" static
try 'one whose DHCP section was deleted' 'config dnsmasq\n' static
try 'one without any DHCP settings' - static
exit $failed
