// Outbound intercepts in Chromium (e2e-browser/pages/outbound.ts): engines in Web Workers, fetchers
// on the page across MessagePorts.
import { expect, type Page, test } from "@playwright/test";

async function open(page: Page) {
  await page.goto("/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
}

const json = (line: string, prefix: RegExp) => JSON.parse(line.replace(prefix, ""));

test("Wasmer: intercepted HTTP and HTTPS reach the page's fetcher; nothing else leaves", async ({
  page,
}) => {
  await open(page);
  const r = await page.evaluate(() => (window as any).__outboundWasmer());
  expect(r.post).toMatch(/^200 api /);
  expect(json(r.post, /^200 api /)).toEqual({
    url: "http://api.example.com/v1?q=1",
    method: "POST",
    probe: "yes",
    body: "hi",
  });
  expect(r.cidr).toMatch(/^200 cidr /);
  expect(r.other).toMatch(/^ERR URLError/);
  expect(r.dns).toMatch(/^ERR gaierror/);
  expect(r.late).toMatch(/^200 late /);
  // TLS terminated in the worker (WebCrypto), the CA trusted by the guest
  expect(json(r.https, /^200 tls /)).toEqual({
    url: "https://secure.test/s?x=1",
    method: "POST",
    probe: "yes",
    body: "tls",
  });
});

test("Lifo: HTTP and HTTPS intercepts reach the page's fetcher; nothing else leaves", async ({
  page,
}) => {
  await open(page);
  const r = await page.evaluate(() => (window as any).__outboundLifo());
  expect(json(r.post, /^200 api /)).toEqual({
    url: "http://api.example.com/v1?q=1",
    method: "POST",
    probe: "yes",
    body: "hi",
  });
  expect(r.https).toMatch(/^200 tls /);
  expect(r.other).toMatch(/^ERR .*no egress/);
});
