// All settings come from environment variables (see .env.example).
function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing environment variable ${name}. See .env.example.`);
}

export const config = {
  port: Number(env("PORT", "3000")),
  /** Public address of this server, e.g. https://beshmi.co.il (used in login links). */
  // On Railway these fall back to the service's public domain and its attached volume.
  baseUrl: env("BASE_URL", process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "http://localhost:3000").replace(/\/$/, ""),
  dbPath: env("DB_PATH", process.env.RAILWAY_VOLUME_MOUNT_PATH ? `${process.env.RAILWAY_VOLUME_MOUNT_PATH}/beshmi.db` : "./data/beshmi.db"),
  /** If set (comma separated), only these emails can log in. Use it while testing. */
  allowedEmails: (process.env.ALLOWED_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean),

  /** Optional: if empty, the server creates the agent on first start and remembers it. */
  agentId: process.env.AGENT_ID || "",
  environmentId: process.env.ENVIRONMENT_ID || "",
  /** Hard spending cap per case, in US cents ("500" = $5). */
  caseBudgetCents: env("CASE_BUDGET_CENTS", "500"),

  /** Domain that sends and receives case email, e.g. mail.beshmi.co.il */
  mailDomain: env("MAIL_DOMAIN", "localhost"),
  /** Postmark server token. Empty = development mode: emails are printed to the console. */
  postmarkToken: process.env.POSTMARK_TOKEN || "",
  /** Shared secret appended to the inbound-email webhook URL. */
  inboundSecret: env("INBOUND_SECRET", "dev-secret"),

  /** WhatsApp Cloud API (Meta). Empty token = WhatsApp messages are printed instead of sent. */
  whatsapp: {
    token: process.env.WHATSAPP_TOKEN || "",
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || "",
    /** Any string; typed again in Meta's webhook settings so Meta can confirm the webhook is ours. */
    verifyToken: env("WHATSAPP_VERIFY_TOKEN", "beshmi-verify"),
    /** The Meta app's secret, used to check that webhook calls really come from Meta. */
    appSecret: process.env.WHATSAPP_APP_SECRET || "",
    apiVersion: env("WHATSAPP_API_VERSION", "v23.0"),
    /** Approved template used to reach a customer more than 24 hours after their last message. */
    template: process.env.WHATSAPP_TEMPLATE || "",
    templateLang: env("WHATSAPP_TEMPLATE_LANG", "he"),
    /** "1" if the template has one {{1}} variable in its body (filled with the case's company or title). */
    templateHasParam: process.env.WHATSAPP_TEMPLATE_PARAM === "1",
    /** If set (comma separated, e.g. 972541234567), only these numbers are served. Use it while testing. */
    allowedPhones: (process.env.ALLOWED_PHONES || "").split(",").map((p) => p.replace(/\D/g, "")).filter(Boolean),
  },

  /** Limits that keep the agent from flooding a company. */
  maxEmailsPerCasePerDay: Number(env("MAX_EMAILS_PER_CASE_PER_DAY", "4")),
  pollSeconds: Number(env("POLL_SECONDS", "8")),
};

export const devMode = !config.postmarkToken;
export const waEnabled = !!(config.whatsapp.token && config.whatsapp.phoneNumberId);
