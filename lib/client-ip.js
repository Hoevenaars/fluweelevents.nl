import { isIP } from "node:net";

function headerValue(req, name) {
  const headers = req?.headers || {};
  const direct = headers[name] || headers[name.toLowerCase()];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const found = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  if (found && typeof found[1] === "string" && found[1].trim()) return found[1].trim();
  if (found && Array.isArray(found[1]) && found[1][0]) return String(found[1][0]).trim();
  return "";
}

export function normalizeIp(value) {
  let ip = String(value || "").trim().toLowerCase();
  if (!ip) return null;
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.includes("%")) ip = ip.split("%")[0];
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip.includes(":") && ip.includes(".")) {
    const last = ip.split(":").pop();
    if (isIP(last) === 4) ip = last;
  }
  const version = isIP(ip);
  if (version === 4 || version === 6) return ip;
  return null;
}

function firstForwardedIp(value) {
  if (!value) return null;
  const first = String(value).split(",")[0].trim();
  return normalizeIp(first);
}

/**
 * Client-IP voor lockouts. Op Vercel zijn forwarding-headers door het platform gezet.
 * Body- of query-waarden worden nooit gebruikt.
 */
export function getClientIp(req) {
  const vercel = firstForwardedIp(headerValue(req, "x-vercel-forwarded-for"));
  if (vercel) return vercel;

  const realIp = normalizeIp(headerValue(req, "x-real-ip"));
  if (realIp) return realIp;

  const forwarded = firstForwardedIp(headerValue(req, "x-forwarded-for"));
  if (forwarded) return forwarded;

  const remote =
    req?.socket?.remoteAddress ||
    req?.connection?.remoteAddress ||
    req?.info?.remoteAddress ||
    "";
  return normalizeIp(remote);
}

export function getUserAgent(req) {
  return headerValue(req, "user-agent").slice(0, 300);
}
