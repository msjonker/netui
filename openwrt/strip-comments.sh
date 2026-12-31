#!/bin/sh
# Take the comment lines out of router scripts, in place: about a third of
# their size, which counts on routers with 8 MB of flash. The packages ship the
# result (Makefile), and the router tests run on it.
#
#   strip-comments.sh <file>...
#
# Only lines that are nothing but a comment, so what is left is the source
# line for line. ucode files start with one ("// netui.x: ..."); the rest is
# shell, with ucode in quotes here and there. A line of text in a script must
# not start with # (or //): test/plugins/strip.sh and
# src/lib/stripComments.test.ts compare the programs before and after.
for f; do
	awk '
		NR == 1 { ucode = /^\/\//; if (/^#!/) { print; next } }
		/^[ \t]*\/\// || (!ucode && /^[ \t]*#/) { next }
		{ print }
	' "$f" >"$f.stripped" || exit 1
	# (Written back into the file, which keeps its mode.)
	cat "$f.stripped" >"$f" && rm "$f.stripped" || exit 1
done
