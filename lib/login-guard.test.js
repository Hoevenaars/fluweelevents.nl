import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import loginHandler from "./handlers/auth/login.js";
import {
  createMemoryLoginGuardStore,
  resetLoginGuardStore,
  setLoginGuardStore,
} from "./login-guard-store.js";
import { buildLockoutEmail, SECURITY_MAILBOX } from "./login-guard.js";

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function loginReq({ ip = "203.0.113.10", email = "admin@fluweelevents.nl", password = "wrong" } = {}) {
  return {
    method: "POST",
    headers: {
      host: "admin.fluweelevents.nl",
      "x-vercel-forwarded-for": ip,
    },
    body: { email, password },
  };
}

let store;
let sentMails;
let originalFetch;

beforeEach(() => {
  process.env.ADMIN_EMAIL = "admin@fluweelevents.nl";
  process.env.ADMIN_PASSWORD = "correct-horse";
  process.env.ADMIN_SESSION_SECRET = "test-session-secret";
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  store = createMemoryLoginGuardStore();
  setLoginGuardStore(store);
  sentMails = [];
  originalFetch = globalThis.fetch;
  process.env.RESEND_API_KEY = "test-resend-key";
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url;
    if (String(url).startsWith("https://api.resend.com/emails")) {
      sentMails.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: "test-mail" }), { status: 200 });
    }
    return originalFetch(input, init);
  };
});

afterEach(() => {
  resetLoginGuardStore();
  globalThis.fetch = originalFetch;
});

test("locks an IP after 3 failed attempts and sends exactly one security email", async () => {
  for (let i = 0; i < 3; i += 1) {
    const res = mockRes();
    await loginHandler(loginReq(), res);
    assert.equal(res.statusCode, i < 2 ? 401 : 429);
  }

  const blocked = mockRes();
  await loginHandler(loginReq({ password: "correct-horse" }), blocked);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.body.code, "locked");

  assert.equal(sentMails.length, 1);
  assert.deepEqual(sentMails[0].to, [SECURITY_MAILBOX]);
  assert.match(sentMails[0].text, /Project: Fluweel Events/);
  assert.match(sentMails[0].text, /IP-adres: 203.0.113.10/);
  assert.match(sentMails[0].text, /Lockout tot:/);
  assert.match(sentMails[0].text, /Europe\/Amsterdam/);
  assert.equal(store.inspect().lockouts.length, 1);
  assert.equal(store.inspect().audit.some((row) => row.event_type === "lockout_started"), true);
});

test("does not lock the admin account globally", async () => {
  for (let i = 0; i < 3; i += 1) {
    await loginHandler(loginReq({ ip: "203.0.113.10" }), mockRes());
  }

  const otherIp = mockRes();
  await loginHandler(loginReq({ ip: "198.51.100.20", password: "correct-horse" }), otherIp);
  assert.equal(otherIp.statusCode, 200);
  assert.equal(otherIp.body.ok, true);
});

test("counts legacy password failures and allows a later successful login from a fresh IP", async () => {
  const fail = mockRes();
  await loginHandler(loginReq({ ip: "203.0.113.77", password: "nope" }), fail);
  assert.equal(fail.statusCode, 401);

  const ok = mockRes();
  await loginHandler(loginReq({ ip: "203.0.113.77", password: "correct-horse" }), ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(store.inspect().attempts.filter((row) => row.outcome === "failure").length, 1);
});

test("serializes concurrent attempts so a fourth try cannot slip through", async () => {
  const results = await Promise.all(
    Array.from({ length: 5 }, () => store.beginLogin({ ip: "203.0.113.55", email: "a@b.c" }))
  );
  const allowed = results.filter((row) => row.allowed);
  const blocked = results.filter((row) => !row.allowed);
  assert.equal(allowed.length, 3);
  assert.equal(blocked.length, 2);
});

test("owner can clear a lockout row", async () => {
  for (let i = 0; i < 3; i += 1) {
    await loginHandler(loginReq({ ip: "203.0.113.88" }), mockRes());
  }
  await store.clearLockout("203.0.113.88");
  const res = mockRes();
  await loginHandler(loginReq({ ip: "203.0.113.88", password: "correct-horse" }), res);
  assert.equal(res.statusCode, 200);
});

test("fails closed when persistence is down", async () => {
  setLoginGuardStore({
    async beginLogin() {
      throw new Error("db down");
    },
  });
  const res = mockRes();
  await loginHandler(loginReq(), res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.ok, false);
});

test("lockout email contains the required fields", () => {
  const mail = buildLockoutEmail({
    ip: "203.0.113.10",
    lockedAt: "2026-12-24T21:00:00.000Z",
    lockedUntil: "2026-12-24T22:00:00.000Z",
  });
  assert.match(mail.text, /Project: Fluweel Events/);
  assert.match(mail.text, /Datum:/);
  assert.match(mail.text, /Tijd:/);
  assert.match(mail.text, /IP-adres: 203.0.113.10/);
  assert.match(mail.text, /Lockout tot:/);
});
