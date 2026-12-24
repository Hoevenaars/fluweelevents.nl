import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import leadsHandler from "./handlers/leads.js";
import phasesHandler from "./handlers/phases.js";
import contentHandler from "./handlers/content.js";
import contactHandler from "../api/contact.js";
import { createMemoryLoginGuardStore, resetLoginGuardStore, setLoginGuardStore } from "./login-guard-store.js";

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

beforeEach(() => {
  setLoginGuardStore(createMemoryLoginGuardStore());
});

afterEach(() => {
  resetLoginGuardStore();
});

test("admin APIs reject unauthenticated requests", async () => {
  for (const handler of [leadsHandler, phasesHandler, contentHandler]) {
    const res = mockRes();
    await handler(
      {
        method: "GET",
        url: handler === contentHandler ? "/api/content/website" : "/api/leads",
        headers: { host: "admin.fluweelevents.nl" },
      },
      res
    );
    assert.equal(res.statusCode, 401);
  }
});

test("admin APIs stay hidden on the public host", async () => {
  const res = mockRes();
  await leadsHandler(
    { method: "GET", url: "/api/leads", headers: { host: "fluweelevents.nl" } },
    res
  );
  assert.equal(res.statusCode, 404);
});

test("public contact form still validates input without admin auth", async () => {
  const res = mockRes();
  await contactHandler(
    {
      method: "POST",
      headers: { host: "fluweelevents.nl" },
      body: { naam: "", email: "", bericht: "" },
    },
    res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.ok, false);
});
