import loginHandler from "../lib/handlers/auth/login.js";

/** Top-level /api/login — avoids nested rewrite issues on Vercel. */
export default loginHandler;
