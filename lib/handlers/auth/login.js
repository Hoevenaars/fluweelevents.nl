import { login } from "../../auth.js";
import { rejectUnlessAdminHost } from "../../admin-host.js";
import { json } from "../../http.js";
import {
  beginGuardedLogin,
  completeGuardedLogin,
  lockoutResponse,
} from "../../login-guard.js";

function applyRetryAfter(res, seconds) {
  if (typeof res.setHeader === "function") {
    res.setHeader("Retry-After", String(seconds));
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return json(res, 405, { ok: false, error: "Methode niet toegestaan." });
  }
  if (rejectUnlessAdminHost(req, res)) return;

  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return json(res, 400, { ok: false, error: "Vul e-mail en wachtwoord in." });
    }

    const { store, started } = await beginGuardedLogin(req, email);
    if (!started.allowed) {
      if (started.locked) {
        const locked = lockoutResponse(started);
        applyRetryAfter(res, locked.retryAfter);
        return json(res, locked.status, locked.body);
      }
      return json(res, 429, {
        ok: false,
        error: "Te veel gelijktijdige inlogpogingen. Probeer het later opnieuw.",
        code: "busy",
      });
    }

    const result = await login(email, password);
    const completed = await completeGuardedLogin(store, started.attempt_id, {
      success: Boolean(result.ok),
      reason: result.ok ? "ok" : result.code || "invalid_credentials",
      email,
    });

    if (!result.ok) {
      if (completed.locked) {
        const locked = lockoutResponse(completed);
        applyRetryAfter(res, locked.retryAfter);
        return json(res, locked.status, locked.body);
      }
      return json(res, 401, {
        ok: false,
        error: result.error || "Onjuiste inloggegevens.",
        code: result.code || null,
      });
    }

    if (result.provider === "supabase") {
      return json(res, 200, {
        ok: true,
        email: result.email,
        provider: result.provider,
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
      });
    }

    return json(res, 200, {
      ok: true,
      email: result.email,
      provider: result.provider,
      accessToken: result.legacyToken,
    });
  } catch (err) {
    console.error(err);
    const status = err.status || 500;
    return json(res, status, { ok: false, error: "Inloggen is nu niet mogelijk." });
  }
}
