#!/bin/sh
# The outbound-intercepts conformance probes on workerd (test/outbound-conformance.test.ts), with
# busybox's wget. $PROBES is a list of name=url (a name starting with "post" POSTs a body; "dns="
# a name to resolve). Each outcome is POSTed to http://report.test/<name>, itself an intercept.
report() { wget -q -O /dev/null -T 20 --header "Content-Type: text/plain" --post-data "$2" "http://report.test/$1" 2>/dev/null; }
for p in $PROBES; do
  name="${p%%=*}"; target="${p#*=}"
  case "$name" in
    post*) out=$(wget -q -O - -T 20 --header "X-Probe: yes" --header "Content-Type: text/plain" --post-data "hello body" "$target" 2>/dev/null || echo ERR);;
    dns*) o=$(wget -q -O /dev/null -T 5 "http://$target/" 2>&1); case "$o" in *"bad address"*) out=ERR;; *) out=resolved;; esac;;
    *) out=$(wget -q -O - -T 20 --header "X-Probe: yes" "$target" 2>/dev/null || echo ERR);;
  esac
  report "$name" "$out"
done
report done done
sleep 3600
