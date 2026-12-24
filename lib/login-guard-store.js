import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { getServiceClient, isSupabaseConfigured } from "./supabase.js";
import { normalizeIp } from "./client-ip.js";

const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 60 * 60 * 1000;
const PENDING_MS = 30 * 1000;
const EMAIL_CLAIM_MS = 2 * 60 * 1000;
const MAX_FAILURES = 3;

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = join(__dirname, "..", ".data", "admin-auth.json");

let overrideStore = null;
let fileQueue = Promise.resolve();

export function setLoginGuardStore(store) {
  overrideStore = store;
}

export function resetLoginGuardStore() {
  overrideStore = null;
}

function nowMs(now = Date.now()) {
  return now;
}

function emptyFileDb() {
  return { attempts: [], lockouts: [], audit: [] };
}

function filePath() {
  return process.env.FLUWEEL_ADMIN_AUTH_FILE || DEFAULT_FILE;
}

function withFileLock(fn) {
  const run = fileQueue.then(fn, fn);
  fileQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function readFileDb() {
  const path = filePath();
  if (!existsSync(path)) return emptyFileDb();
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return {
      attempts: Array.isArray(parsed.attempts) ? parsed.attempts : [],
      lockouts: Array.isArray(parsed.lockouts) ? parsed.lockouts : [],
      audit: Array.isArray(parsed.audit) ? parsed.audit : [],
    };
  } catch {
    return emptyFileDb();
  }
}

async function writeFileDb(db) {
  const path = filePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(db, null, 2));
}

function writeAudit(db, eventType, ip, email, detail = {}) {
  db.audit.push({
    id: randomUUID(),
    event_type: eventType,
    ip: ip || null,
    email: email || null,
    detail,
    created_at: new Date().toISOString(),
  });
}

function expireState(db, ip, now) {
  for (const attempt of db.attempts) {
    if (
      attempt.ip === ip &&
      attempt.outcome === "pending" &&
      Date.parse(attempt.created_at) < now - PENDING_MS
    ) {
      attempt.outcome = "failure";
      attempt.reason = "abandoned";
      attempt.completed_at = new Date(now).toISOString();
    }
  }

  for (const lock of db.lockouts) {
    if (lock.ip === ip && !lock.cleared_at && Date.parse(lock.locked_until) <= now) {
      lock.cleared_at = new Date(now).toISOString();
      lock.clear_reason = "expired";
    }
  }
}

function activeLock(db, ip, now) {
  return (
    db.lockouts.find(
      (lock) => lock.ip === ip && !lock.cleared_at && Date.parse(lock.locked_until) > now
    ) || null
  );
}

function windowStart(db, ip, now) {
  const successes = db.attempts
    .filter((attempt) => attempt.ip === ip && attempt.outcome === "success")
    .map((attempt) => Date.parse(attempt.created_at));
  const lockEnds = db.lockouts
    .filter((lock) => lock.ip === ip)
    .map((lock) => Date.parse(lock.cleared_at || lock.locked_until));
  return Math.max(now - WINDOW_MS, 0, ...successes, ...lockEnds);
}

function countFailures(db, ip, start) {
  return db.attempts.filter(
    (attempt) =>
      attempt.ip === ip && attempt.outcome === "failure" && Date.parse(attempt.created_at) > start
  ).length;
}

function countPending(db, ip, now) {
  return db.attempts.filter(
    (attempt) =>
      attempt.ip === ip &&
      attempt.outcome === "pending" &&
      Date.parse(attempt.created_at) >= now - PENDING_MS
  ).length;
}

function createLock(db, ip, now, failedCount) {
  const lock = {
    id: randomUUID(),
    ip,
    locked_at: new Date(now).toISOString(),
    locked_until: new Date(now + LOCK_MS).toISOString(),
    failed_count: failedCount,
    email_claimed_at: null,
    email_sent_at: null,
    cleared_at: null,
    clear_reason: null,
    created_at: new Date(now).toISOString(),
  };
  db.lockouts.push(lock);
  writeAudit(db, "lockout_started", ip, null, {
    lockout_id: lock.id,
    locked_until: lock.locked_until,
    failed_count: failedCount,
  });
  return lock;
}

export function createMemoryLoginGuardStore({ now = () => Date.now() } = {}) {
  const db = emptyFileDb();
  let queue = Promise.resolve();

  function serialize(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  return {
    kind: "memory",
    beginLogin({ ip, email, userAgent }) {
      return serialize(async () => {
        const normalized = normalizeIp(ip);
        if (!normalized) return { ok: false, error: "invalid_ip" };
        const ts = nowMs(now());
        expireState(db, normalized, ts);
        const lock = activeLock(db, normalized, ts);
        if (lock) {
          db.attempts.push({
            id: randomUUID(),
            ip: normalized,
            email_attempted: email || null,
            outcome: "blocked",
            reason: "lockout",
            user_agent: userAgent || null,
            created_at: new Date(ts).toISOString(),
            completed_at: new Date(ts).toISOString(),
          });
          writeAudit(db, "login_blocked", normalized, email, {
            lockout_id: lock.id,
            locked_until: lock.locked_until,
          });
          return {
            ok: true,
            allowed: false,
            locked: true,
            just_locked: false,
            ip: normalized,
            lockout_id: lock.id,
            locked_until: lock.locked_until,
            email_needed: !lock.email_sent_at,
          };
        }

        const start = windowStart(db, normalized, ts);
        const failures = countFailures(db, normalized, start);
        const pending = countPending(db, normalized, ts);

        if (failures >= MAX_FAILURES) {
          const created = createLock(db, normalized, ts, failures);
          db.attempts.push({
            id: randomUUID(),
            ip: normalized,
            email_attempted: email || null,
            outcome: "blocked",
            reason: "lockout",
            user_agent: userAgent || null,
            created_at: new Date(ts).toISOString(),
            completed_at: new Date(ts).toISOString(),
          });
          return {
            ok: true,
            allowed: false,
            locked: true,
            just_locked: true,
            ip: normalized,
            lockout_id: created.id,
            locked_until: created.locked_until,
            email_needed: true,
          };
        }

        if (failures + pending >= MAX_FAILURES) {
          db.attempts.push({
            id: randomUUID(),
            ip: normalized,
            email_attempted: email || null,
            outcome: "blocked",
            reason: "concurrent",
            user_agent: userAgent || null,
            created_at: new Date(ts).toISOString(),
            completed_at: new Date(ts).toISOString(),
          });
          writeAudit(db, "login_blocked", normalized, email, {
            reason: "concurrent",
            pending,
            failures,
          });
          return { ok: true, allowed: false, locked: false, busy: true, ip: normalized };
        }

        const attempt = {
          id: randomUUID(),
          ip: normalized,
          email_attempted: email || null,
          outcome: "pending",
          reason: null,
          user_agent: userAgent || null,
          created_at: new Date(ts).toISOString(),
          completed_at: null,
        };
        db.attempts.push(attempt);
        return {
          ok: true,
          allowed: true,
          locked: false,
          ip: normalized,
          attempt_id: attempt.id,
        };
      });
    },

    completeLogin({ attemptId, success, reason, email }) {
      return serialize(async () => {
        const ts = nowMs(now());
        const attempt = db.attempts.find((row) => row.id === attemptId);
        if (!attempt) return { ok: false, error: "attempt_not_found" };
        expireState(db, attempt.ip, ts);
        if (attempt.outcome !== "pending") {
          return { ok: true, already_completed: true, ip: attempt.ip };
        }

        if (success) {
          attempt.outcome = "success";
          attempt.reason = reason || "ok";
          attempt.email_attempted = email || attempt.email_attempted;
          attempt.completed_at = new Date(ts).toISOString();
          writeAudit(db, "login_success", attempt.ip, email || attempt.email_attempted, {
            attempt_id: attempt.id,
          });
          return { ok: true, locked: false, just_locked: false, ip: attempt.ip };
        }

        attempt.outcome = "failure";
        attempt.reason = reason || "invalid_credentials";
        attempt.email_attempted = email || attempt.email_attempted;
        attempt.completed_at = new Date(ts).toISOString();
        writeAudit(db, "login_failure", attempt.ip, email || attempt.email_attempted, {
          attempt_id: attempt.id,
          reason: attempt.reason,
        });

        const start = windowStart(db, attempt.ip, ts);
        const failures = countFailures(db, attempt.ip, start);
        if (failures >= MAX_FAILURES) {
          let lock = db.lockouts.find((row) => row.ip === attempt.ip && !row.cleared_at);
          let justLocked = false;
          if (!lock) {
            lock = createLock(db, attempt.ip, ts, failures);
            justLocked = true;
          }
          return {
            ok: true,
            locked: true,
            just_locked: justLocked,
            ip: attempt.ip,
            lockout_id: lock.id,
            locked_until: lock.locked_until,
            email_needed: !lock.email_sent_at,
            failed_count: failures,
          };
        }

        return { ok: true, locked: false, just_locked: false, ip: attempt.ip, failed_count: failures };
      });
    },

    claimLockoutEmail(lockoutId) {
      return serialize(async () => {
        const ts = nowMs(now());
        const lock = db.lockouts.find((row) => row.id === lockoutId);
        if (!lock || lock.email_sent_at) return { ok: true, claimed: false };
        if (lock.email_claimed_at && Date.parse(lock.email_claimed_at) >= ts - EMAIL_CLAIM_MS) {
          return { ok: true, claimed: false };
        }
        lock.email_claimed_at = new Date(ts).toISOString();
        return {
          ok: true,
          claimed: true,
          lockout_id: lock.id,
          ip: lock.ip,
          locked_at: lock.locked_at,
          locked_until: lock.locked_until,
        };
      });
    },

    finishLockoutEmail(lockoutId, sent) {
      return serialize(async () => {
        const lock = db.lockouts.find((row) => row.id === lockoutId);
        if (!lock) return { ok: true };
        if (sent) {
          if (!lock.email_sent_at) {
            lock.email_sent_at = new Date(nowMs(now())).toISOString();
            writeAudit(db, "lockout_email_sent", lock.ip, null, {
              lockout_id: lock.id,
              locked_until: lock.locked_until,
            });
          }
        } else if (!lock.email_sent_at) {
          lock.email_claimed_at = null;
          writeAudit(db, "lockout_email_failed", lock.ip, null, { lockout_id: lock.id });
        }
        return { ok: true };
      });
    },

    recordAuthEvent({ eventType, ip, email, detail }) {
      return serialize(async () => {
        writeAudit(db, eventType, normalizeIp(ip) || ip || null, email || null, detail || {});
        return { ok: true };
      });
    },

    clearLockout(ip, reason = "owner") {
      return serialize(async () => {
        const normalized = normalizeIp(ip);
        const ts = nowMs(now());
        for (const lock of db.lockouts) {
          if (lock.ip === normalized && !lock.cleared_at) {
            lock.cleared_at = new Date(ts).toISOString();
            lock.clear_reason = reason;
          }
        }
        return { ok: true };
      });
    },

    inspect() {
      return db;
    },
  };
}

function createFileLoginGuardStore() {
  return {
    kind: "file",
    async beginLogin(args) {
      return withFileLock(async () => {
        const db = await readFileDb();
        const inner = createMemoryLoginGuardStore();
        inner.inspect().attempts.push(...db.attempts);
        inner.inspect().lockouts.push(...db.lockouts);
        inner.inspect().audit.push(...db.audit);
        const result = await inner.beginLogin(args);
        await writeFileDb(inner.inspect());
        return result;
      });
    },
    async completeLogin(args) {
      return withFileLock(async () => {
        const db = await readFileDb();
        const inner = createMemoryLoginGuardStore();
        inner.inspect().attempts.push(...db.attempts);
        inner.inspect().lockouts.push(...db.lockouts);
        inner.inspect().audit.push(...db.audit);
        const result = await inner.completeLogin(args);
        await writeFileDb(inner.inspect());
        return result;
      });
    },
    async claimLockoutEmail(lockoutId) {
      return withFileLock(async () => {
        const db = await readFileDb();
        const inner = createMemoryLoginGuardStore();
        inner.inspect().attempts.push(...db.attempts);
        inner.inspect().lockouts.push(...db.lockouts);
        inner.inspect().audit.push(...db.audit);
        const result = await inner.claimLockoutEmail(lockoutId);
        await writeFileDb(inner.inspect());
        return result;
      });
    },
    async finishLockoutEmail(lockoutId, sent) {
      return withFileLock(async () => {
        const db = await readFileDb();
        const inner = createMemoryLoginGuardStore();
        inner.inspect().attempts.push(...db.attempts);
        inner.inspect().lockouts.push(...db.lockouts);
        inner.inspect().audit.push(...db.audit);
        const result = await inner.finishLockoutEmail(lockoutId, sent);
        await writeFileDb(inner.inspect());
        return result;
      });
    },
    async recordAuthEvent(args) {
      return withFileLock(async () => {
        const db = await readFileDb();
        const inner = createMemoryLoginGuardStore();
        inner.inspect().attempts.push(...db.attempts);
        inner.inspect().lockouts.push(...db.lockouts);
        inner.inspect().audit.push(...db.audit);
        const result = await inner.recordAuthEvent(args);
        await writeFileDb(inner.inspect());
        return result;
      });
    },
  };
}

async function rpc(name, args) {
  const client = getServiceClient();
  if (!client) {
    const err = new Error("Supabase persistence ontbreekt.");
    err.code = "persistence_unavailable";
    throw err;
  }
  const { data, error } = await client.rpc(name, args);
  if (error) {
    const err = new Error(error.message || "Lockout-opslag mislukt.");
    err.code = "persistence_unavailable";
    throw err;
  }
  return data;
}

function createSupabaseLoginGuardStore() {
  return {
    kind: "supabase",
    async beginLogin({ ip, email, userAgent }) {
      return rpc("fluweel_admin_begin_login", {
        p_ip: ip,
        p_email: email || "",
        p_user_agent: userAgent || "",
      });
    },
    async completeLogin({ attemptId, success, reason, email }) {
      return rpc("fluweel_admin_complete_login", {
        p_attempt_id: attemptId,
        p_success: Boolean(success),
        p_reason: reason || "",
        p_email: email || "",
      });
    },
    async claimLockoutEmail(lockoutId) {
      return rpc("fluweel_admin_claim_lockout_email", { p_lockout_id: lockoutId });
    },
    async finishLockoutEmail(lockoutId, sent) {
      return rpc("fluweel_admin_finish_lockout_email", {
        p_lockout_id: lockoutId,
        p_sent: Boolean(sent),
      });
    },
    async recordAuthEvent({ eventType, ip, email, detail }) {
      return rpc("fluweel_admin_record_auth_event", {
        p_event_type: eventType,
        p_ip: ip || "",
        p_email: email || "",
        p_detail: detail || {},
      });
    },
  };
}

export function getLoginGuardStore() {
  if (overrideStore) return overrideStore;
  if (isSupabaseConfigured()) return createSupabaseLoginGuardStore();
  if (process.env.VERCEL) {
    const err = new Error("Lockout-opslag is niet beschikbaar.");
    err.code = "persistence_unavailable";
    throw err;
  }
  return createFileLoginGuardStore();
}

export const LOGIN_GUARD_LIMITS = {
  windowMs: WINDOW_MS,
  lockMs: LOCK_MS,
  maxFailures: MAX_FAILURES,
};
