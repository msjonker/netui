#!/bin/sh
# Runs inside an OpenWrt rootfs container (scripts/test-plugins.sh): taking the
# comments out (openwrt/strip-comments.sh) changes no program. Every ucode file,
# and every ucode program in quotes in a shell script, must compile to the same
# bytecode as before. Bytecode holds where each function starts, so the lines
# taken out are put back as blanks of the same length: text in a string that
# only looks like a comment would still differ.
# The shell around it: src/lib/stripComments.test.ts.
export LC_ALL=C
SRC=${1:-/src}
rm -rf /tmp/strip
mkdir -p /tmp/strip/before /tmp/strip/after
n=0
for f in $(find "$SRC/openwrt/files" "$SRC/openwrt/agent/files" -type f ! -name '*.json'); do
	n=$((n + 1))
	cp "$f" "/tmp/strip/before/$n"
	cp "$f" "/tmp/strip/after/$n"
	echo "$n ${f#"$SRC"/openwrt/}" >>/tmp/strip/names
done
sh "$SRC/openwrt/strip-comments.sh" /tmp/strip/after/* || exit 1
shipped=$(cat /tmp/strip/after/* | wc -c)
# Blanks for every line that is gone; any other difference is a failure.
for f in /tmp/strip/before/*; do
	a=/tmp/strip/after/${f##*/}
	awk -v kept="$a" '
		BEGIN { more = (getline next_kept <kept) > 0 }
		more && $0 == next_kept { print; more = (getline next_kept <kept) > 0; next }
		{ gsub(/./, " "); print }
		END { exit more }
	' "$f" >"$a.blank" || { echo "FAIL  $(grep "^${f##*/} " /tmp/strip/names) lost more than whole lines"; exit 1; }
	mv "$a.blank" "$a"
done

# program <file> <out> <the file as in the repository>: its bytecode; for a shell script, that of each
# `ucode -e '...'` in it, in order.
program() {
	rm -rf "$2"
	mkdir -p "$2"
	if [ "$(head -c 2 "$3")" = // ]; then
		cp "$1" "$2/1.uc"
	else
		awk -v out="$2" "
			!on && /ucode -e '\$/ { on = 1; k++; next }
			on && /^'/ { on = 0 }
			on { print > (out \"/\" k \".uc\") }
		" "$1"
	fi
	for u in "$2"/*.uc; do
		[ -f "$u" ] || continue
		(cd "$2" && cp "$u" program.uc && ucode -c -s -o "$u.bin" program.uc) || echo "does not compile: $1 ${u##*/}" >>/tmp/strip/failed
		rm -f "$2/program.uc" "$u"
	done
	(cd "$2" && md5sum * 2>/dev/null)
}
failed=0 programs=0
while read -r i name; do
	a=$(program "/tmp/strip/before/$i" /tmp/strip/a "/tmp/strip/before/$i")
	b=$(program "/tmp/strip/after/$i" /tmp/strip/b "/tmp/strip/before/$i")
	c=$(echo "$a" | grep -c .)
	programs=$((programs + c))
	[ "$a" = "$b" ] || { echo "FAIL  $name is another program without its comments"; failed=1; }
done </tmp/strip/names
[ -f /tmp/strip/failed ] && { sed 's/^/FAIL  /' /tmp/strip/failed; failed=1; }
[ "$n" -gt 20 ] && [ "$programs" -gt 15 ] || { echo "FAIL  only $n files, $programs ucode programs compared"; failed=1; }
[ $failed = 0 ] && echo "ok    $programs ucode programs in $n files are the same without comments, $(cat /tmp/strip/before/* | wc -c) -> $shipped bytes"
exit $failed
