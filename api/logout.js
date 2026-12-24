import logoutHandler from "../lib/handlers/auth/logout.js";

/** Top-level /api/logout — avoids nested rewrite issues on Vercel. */
export default logoutHandler;
