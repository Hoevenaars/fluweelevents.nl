import assert from "node:assert/strict";
import { test } from "node:test";
import { getClientIp, normalizeIp } from "./client-ip.js";

test("normalizes IPv4, IPv6 and IPv4-mapped addresses", () => {
  assert.equal(normalizeIp(" 203.0.113.10 "), "203.0.113.10");
  assert.equal(normalizeIp("::ffff:203.0.113.10"), "203.0.113.10");
  assert.equal(normalizeIp("2001:db8::1"), "2001:db8::1");
  assert.equal(normalizeIp("not-an-ip"), null);
});

test("prefers Vercel forwarded IP and ignores spoofable body values", () => {
  const req = {
    headers: {
      "x-vercel-forwarded-for": "198.51.100.20, 10.0.0.1",
      "x-forwarded-for": "192.0.2.1",
    },
    body: { ip: "192.0.2.99" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(getClientIp(req), "198.51.100.20");
});

test("falls back to socket address", () => {
  assert.equal(getClientIp({ headers: {}, socket: { remoteAddress: "::ffff:127.0.0.1" } }), "127.0.0.1");
});
