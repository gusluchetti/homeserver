/** Email through Resend's HTTP API (https://resend.com/docs/api-reference/emails/send-email). */
import { readJson, type FetchLike } from "./collect/http.js";

export interface Mail {
  subject: string;
  text: string;
  html?: string;
}

export type Mailer = (m: Mail) => Promise<void>;

export function resendMailer(opts: { apiKey: string; from: string; to: string; fetch?: FetchLike }): Mailer {
  return async (m) => {
    let res: Response;
    try {
      res = await (opts.fetch ?? fetch)("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: opts.from, to: [opts.to], subject: m.subject, text: m.text, ...(m.html ? { html: m.html } : {}) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error("Resend unreachable");
    }
    if (!res.ok) {
      // Resend error bodies are short JSON ({name, message}) without secrets; keep the message for diagnosis.
      let detail = "";
      try {
        detail = String((await readJson<{ message?: string | number }>(res))?.message ?? "").slice(0, 200);
      } catch {
        // ignore
      }
      throw new Error(`Resend returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
  };
}
