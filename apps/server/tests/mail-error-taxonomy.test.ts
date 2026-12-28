import { describe, expect, it } from "vitest";
import {
  mailErrorCode,
  mailErrorHttpStatus,
  mailFailureDiagnostic,
  safeMailError,
  type MailErrorCode,
} from "../src/mail.js";

function transportError(message: string, details: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), details);
}

describe("mail transport error taxonomy", () => {
  const cases: Array<{ error: Error; code: MailErrorCode; status: number }> = [
    { error: transportError("Stored account credential could not be authenticated.", { code: "local_data_invalid" }), code: "local_data_invalid", status: 422 },
    { error: transportError("getaddrinfo ENOTFOUND imap.example.invalid", { code: "ENOTFOUND" }), code: "server_not_found", status: 503 },
    { error: transportError("getaddrinfo EAI_AGAIN", { code: "EAI_AGAIN" }), code: "network_unavailable", status: 503 },
    { error: transportError("connect ENETUNREACH", { code: "ENETUNREACH" }), code: "network_unavailable", status: 503 },
    { error: transportError("connect ECONNREFUSED", { code: "ECONNREFUSED" }), code: "connection_refused", status: 503 },
    { error: transportError("socket timed out", { code: "ETIMEDOUT" }), code: "timeout", status: 504 },
    { error: transportError("certificate has expired", { code: "CERT_HAS_EXPIRED" }), code: "tls_certificate_failed", status: 422 },
    { error: transportError("write EPROTO", { code: "EPROTO" }), code: "tls_handshake_failed", status: 422 },
    { error: transportError("TLS upgrade timed out", { code: "UPGRADE_TIMEOUT", tlsFailed: true }), code: "tls_handshake_failed", status: 422 },
    { error: transportError("IMAP is disabled by administrator"), code: "imap_disabled", status: 422 },
    { error: transportError("Login is disabled", { authenticationFailed: true }), code: "imap_disabled", status: 422 },
    { error: transportError("SMTP AUTH is disabled for this tenant"), code: "provider_configuration", status: 422 },
    { error: transportError("535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled for the Tenant."), code: "provider_configuration", status: 422 },
    { error: transportError("Command failed", { authenticationFailed: true, serverResponseCode: "AUTHENTICATIONFAILED" }), code: "imap_auth_failed", status: 422 },
    { error: transportError("Invalid login", { code: "EAUTH" }), code: "smtp_auth_failed", status: 422 },
  ];

  it.each(cases)("maps $code without relying on raw text", ({ error, code, status }) => {
    expect(mailErrorCode(error)).toBe(code);
    expect(mailErrorHttpStatus(code)).toBe(status);
  });

  it("uses a nested cause and keeps its response safe", () => {
    const secret = "do-not-expose-this-secret";
    const error = transportError("connect failed", {
      cause: transportError(`getaddrinfo ENOTFOUND password=${secret}`, { code: "ENOTFOUND" }),
    });

    const result = safeMailError(error);

    expect(result.code).toBe("server_not_found");
    expect(result.message).not.toContain(secret);
    expect(result.message).not.toContain("ENOTFOUND");
  });

  it("reports local credential integrity failure without implying a server login attempt", () => {
    const result = safeMailError(transportError("Stored account credential could not be authenticated.", {
      code: "local_data_invalid",
    }));

    expect(result).toMatchObject({ code: "local_data_invalid" });
    expect(result.message).toContain("本地账户数据与已保存的连接配置不匹配");
    expect(result.message).toContain("未连接邮件服务器");
    expect(result.message).not.toContain("服务器拒绝");
  });

  it("does not label an unrecognized provider response as a network outage", () => {
    const secret = "do-not-expose-this-secret";
    const result = safeMailError(transportError(`provider replied: ${secret}`));

    expect(result.code).toBe("unknown");
    expect(result.message).not.toContain(secret);
    expect(mailErrorHttpStatus(result.code)).toBe(422);
  });
});

describe("mail failure diagnostic for encrypted ledger details", () => {
  it("maps structured commands to whitelisted tokens and phases", () => {
    expect(mailFailureDiagnostic(transportError("connect timed out", {
      code: "ETIMEDOUT",
      command: "CONN",
    }))).toEqual({ code: "timeout", smtpCommand: "CONN", phase: "connection" });

    expect(mailFailureDiagnostic(transportError("auth failed", {
      code: "EAUTH",
      command: "AUTH",
    }))).toEqual({ code: "smtp_auth_failed", smtpCommand: "AUTH", phase: "auth" });

    expect(mailFailureDiagnostic(transportError("recipient command failed", {
      code: "EENVELOPE",
      command: "RCPT TO",
    }))).toEqual({ code: "unknown", smtpCommand: "RCPT TO", phase: "rcpt_to" });

    expect(mailFailureDiagnostic(transportError("post-acceptance reset", {
      command: "DATA",
    }))).toEqual({ code: "unknown", smtpCommand: "DATA", phase: "data_post_acceptance" });
  });

  it("normalizes command casing and folded whitespace", () => {
    expect(mailFailureDiagnostic(transportError("bad recipient", {
      command: "  rcpt\t to ",
    }))).toMatchObject({ smtpCommand: "RCPT TO", phase: "rcpt_to" });
  });

  it("walks the cause chain for the command token", () => {
    const error = transportError("outer failure", {
      code: "ESOCKET",
      cause: transportError("inner failure", { command: "STARTTLS" }),
    });

    expect(mailFailureDiagnostic(error)).toMatchObject({
      smtpCommand: "STARTTLS",
      phase: "ehlo",
    });
  });

  it("infers the auth phase from the normalized code when command is absent", () => {
    expect(mailFailureDiagnostic(transportError("535 invalid credentials", {
      code: "EAUTH",
    }))).toEqual({ code: "smtp_auth_failed", phase: "auth" });
  });

  it("omits commands outside the whitelist", () => {
    const diagnostic = mailFailureDiagnostic(transportError("injection attempt", {
      command: "DROP TABLE messages",
    }));

    expect(diagnostic).toEqual({ code: "unknown" });
    expect(diagnostic).not.toHaveProperty("smtpCommand");
    expect(diagnostic).not.toHaveProperty("phase");
  });

  it("never copies raw error or server text into the diagnostic", () => {
    const secret = "super-secret-password-42";
    const diagnostic = mailFailureDiagnostic(transportError(`535 auth failed password=${secret}`, {
      code: "EAUTH",
      command: "AUTH",
      response: `535 5.7.139 ${secret}`,
    }));

    const serialized = JSON.stringify(diagnostic);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("535");
    expect(diagnostic).toEqual({ code: "smtp_auth_failed", smtpCommand: "AUTH", phase: "auth" });
  });
});
