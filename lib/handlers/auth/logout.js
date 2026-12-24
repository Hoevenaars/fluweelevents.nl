import { logout } from "../../auth.js";
import { rejectUnlessAdminHost } from "../../admin-host.js";
import { json } from "../../http.js";
import { getClientIp } from "../../client-ip.js";
import { recordAuthEvent } from "../../login-guard.js";
import { getSessionFromRequest } from "../../auth.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return json(res, 405, { ok: false, error: "Methode niet toegestaan." });
  }
  if (rejectUnlessAdminHost(req, res)) return;

  const session = await getSessionFromRequest(req, res);
  await logout(req, res);
  await recordAuthEvent({
    eventType: "logout",
    ip: getClientIp(req),
    email: session?.email || null,
    detail: { provider: session?.provider || null },
  });
  return json(res, 200, { ok: true });
}
