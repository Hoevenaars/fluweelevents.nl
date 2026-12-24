import { sendEmail } from "./email.js";
import { getClientIp, getUserAgent, normalizeIp } from "./client-ip.js";
import { getLoginGuardStore } from "./login-guard-store.js";

export const SECURITY_MAILBOX = "nhoevenaars@gmail.com";
export const PROJECT_NAME = "Fluweel Events";

function amsterdamParts(date) {
  const fmt = new Intl.DateTimeFormat("nl-NL", {
    timeZone: "Europe/Amsterdam",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    date: `${parts.day} ${parts.month} ${parts.year}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
  };
}

export function buildLockoutEmail({ ip, lockedAt, lockedUntil }) {
  const start = amsterdamParts(new Date(lockedAt || Date.now()));
  const end = amsterdamParts(new Date(lockedUntil));
  const subject = `Beveiliging: admin-login geblokkeerd · ${PROJECT_NAME}`;
  const text = [
    `Project: ${PROJECT_NAME}`,
    `Datum: ${start.date}`,
    `Tijd: ${start.time} (Europe/Amsterdam)`,
    `IP-adres: ${ip}`,
    `Lockout tot: ${end.date} ${end.time} (Europe/Amsterdam)`,
    "",
    "Er zijn 3 mislukte admin-loginpogingen binnen 15 minuten vanaf dit IP-adres.",
    "Alleen dit IP-adres is 60 minuten geblokkeerd. Het admin-account zelf is niet vergrendeld.",
    "Herstel: wacht tot de lockout afloopt, of verwijder/wis de lockout-rij voor dit IP.",
  ].join("\n");
  return { subject, text };
}

async function sendLockoutEmail(store, lockout) {
  if (!lockout?.lockout_id && !lockout?.id) return { sent: false };
  const lockoutId = lockout.lockout_id || lockout.id;
  const claim = await store.claimLockoutEmail(lockoutId);
  if (!claim?.claimed) return { sent: false, skipped: true };

  const payload = buildLockoutEmail({
    ip: claim.ip || lockout.ip,
    lockedAt: claim.locked_at || lockout.locked_at,
    lockedUntil: claim.locked_until || lockout.locked_until,
  });

  try {
    await sendEmail({
      to: SECURITY_MAILBOX,
      subject: payload.subject,
      text: payload.text,
    });
    await store.finishLockoutEmail(lockoutId, true);
    return { sent: true };
  } catch (err) {
    console.error("Lockout-mail versturen mislukt:", err?.message || err);
    try {
      await store.finishLockoutEmail(lockoutId, false);
    } catch (finishErr) {
      console.error("Lockout-mailstatus bijwerken mislukt:", finishErr?.message || finishErr);
    }
    return { sent: false, error: err };
  }
}

function persistenceError(err) {
  const wrapped = new Error("Inloggen is nu niet mogelijk.");
  wrapped.status = 503;
  wrapped.code = "persistence_unavailable";
  wrapped.cause = err;
  return wrapped;
}

export async function beginGuardedLogin(req, email) {
  const ip = getClientIp(req);
  if (!ip) {
    const err = new Error("Inloggen is nu niet mogelijk.");
    err.status = 503;
    err.code = "ip_unavailable";
    throw err;
  }

  let store;
  try {
    store = getLoginGuardStore();
    const started = await store.beginLogin({
      ip,
      email: String(email || "").trim().toLowerCase(),
      userAgent: getUserAgent(req),
    });
    if (!started || started.ok === false) {
      throw persistenceError(started?.error || "begin_failed");
    }
    if (started.locked && started.email_needed) {
      await sendLockoutEmail(store, started);
    }
    return { store, ip, started };
  } catch (err) {
    if (err.status) throw err;
    try {
      store = store || getLoginGuardStore();
      await store.recordAuthEvent({
        eventType: "persistence_unavailable",
        ip,
        email,
        detail: { message: String(err?.message || err) },
      });
    } catch {}
    throw persistenceError(err);
  }
}

export async function completeGuardedLogin(store, attemptId, { success, reason, email }) {
  try {
    const completed = await store.completeLogin({
      attemptId,
      success,
      reason,
      email,
    });
    if (!completed || completed.ok === false) {
      throw persistenceError(completed?.error || "complete_failed");
    }
    if (completed.locked && completed.email_needed) {
      await sendLockoutEmail(store, completed);
    }
    return completed;
  } catch (err) {
    if (err.status) throw err;
    throw persistenceError(err);
  }
}

export async function recordAuthEvent(event) {
  try {
    const store = getLoginGuardStore();
    await store.recordAuthEvent(event);
  } catch (err) {
    console.error("Auth-audit schrijven mislukt:", err?.message || err);
  }
}

export function lockoutResponse(startedOrCompleted) {
  const until = startedOrCompleted?.locked_until
    ? new Date(startedOrCompleted.locked_until)
    : null;
  const retryAfter = until ? Math.max(1, Math.ceil((until.getTime() - Date.now()) / 1000)) : 60;
  return {
    status: 429,
    retryAfter,
    body: {
      ok: false,
      error: "Te veel mislukte inlogpogingen. Probeer het later opnieuw.",
      code: "locked",
    },
  };
}

export { getClientIp, normalizeIp };
