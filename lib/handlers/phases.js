import { FASES } from "../phases.js";
import { withAuth } from "../api-handler.js";
import { json } from "../http.js";

export { FASES };

export default async function handler(req, res) {
  return withAuth(req, res, async () => {
    if (req.method !== "GET") {
      return json(res, 405, { ok: false, error: "Methode niet toegestaan." });
    }
    return json(res, 200, { ok: true, fases: FASES });
  });
}
