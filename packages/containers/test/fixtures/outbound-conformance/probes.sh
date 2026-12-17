#!/bin/sh
# The outbound-intercepts conformance probes on workerd (test/outbound-conformance.test.ts), with
# busybox's wget. $PROBES is a list of name=url (a name starting with "post" POSTs a body; "dns="
# a name to resolve). Each outcome is POSTed to http://report.test/<name>, itself an intercept.
# HTTPS intercepts: trust the CA workerd injects (cellb's engines point SSL_CERT_FILE at theirs)
ca=/etc/cloudflare/certs/cloudflare-containers-ca.crt
[ -f "$ca" ] && export SSL_CERT_FILE="$ca"
report() { wget -q -O /dev/null -T 20 --header "Content-Type: text/plain" --post-data "$2" "http://report.test/$1" 2>/dev/null; }
for p in $PROBES; do
  name="${p%%=*}"; target="${p#*=}"
  case "$name" in
    post*) out=$(wget -q -O - -T 20 --header "X-Probe: yes" --header "Content-Type: text/plain" --post-data "hello body" "$target" 2>/tmp/err || echo "ERR $(cat /tmp/err)");;
    dns*) o=$(wget -q -O /dev/null -T 5 "http://$target/" 2>&1); case "$o" in *"bad address"*) out=ERR;; *) out=resolved;; esac;;
    *) out=$(wget -q -O - -T 20 --header "X-Probe: yes" "$target" 2>/tmp/err || echo "ERR $(cat /tmp/err)");;
  esac
  report "$name" "$out"
done
report done done
sleep 3600
