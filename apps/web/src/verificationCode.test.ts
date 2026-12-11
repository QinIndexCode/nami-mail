import { describe, expect, it } from "vitest";
import { findVerificationCodes, verificationMailHint } from "@nami/agent-contracts";

describe("findVerificationCodes", () => {
  it("finds a Chinese verification code and normalizes spaced digits", () => {
    expect(findVerificationCodes({
      subject: "登录验证码",
      body: "你的验证码是 123 456，10 分钟内有效。",
    })).toMatchObject([{ code: "123456", source: "body" }]);
  });

  it("ranks explicit verification context ahead of a weaker subject candidate", () => {
    expect(findVerificationCodes({
      subject: "Use code 654321 to continue",
      body: "Your verification code is 123456. Do not share it.",
    })).toMatchObject([{ code: "123456" }, { code: "654321" }]);
  });

  it("finds a direct generic code label in a message body", () => {
    expect(findVerificationCodes({
      subject: "Continue your sign-in",
      body: "Your code is 654321.",
    })).toMatchObject([{ code: "654321", source: "body" }]);
  });

  it("finds a verification label that follows the numeric code", () => {
    expect(findVerificationCodes({
      subject: "Account confirmation",
      body: "Use 654321 as your verification code to continue.",
    })).toMatchObject([{ code: "654321", source: "body" }]);
  });

  it("does not surface an unrelated session number from a sign-in notice", () => {
    expect(findVerificationCodes({
      subject: "A new sign-in was detected",
      body: "We recorded session 20216706 on your account. Review the activity if this was not you.",
    })).toEqual([]);
  });

  it("does not surface ordinary order, tracking, and invoice numbers", () => {
    expect(findVerificationCodes({
      subject: "Order confirmation # 12345678",
      body: "订单号：2024071801。物流单号：98765432。发票号码：12345678。",
    })).toEqual([]);
  });

  it("does not use a longer phone-like number as a verification code", () => {
    expect(findVerificationCodes({
      subject: "客服联系",
      body: "客服电话是 86 138 0013 8000。",
    })).toEqual([]);
  });

  it("does not mistake an expiry date for a verification code", () => {
    expect(findVerificationCodes({
      subject: "Verification code expired",
      body: "Your verification code expired on 2024-12-31.",
    })).toEqual([]);
  });

  it("allows an explicit verification code even when an email also mentions an order", () => {
    expect(findVerificationCodes({
      subject: "确认订单",
      body: "为确认本次订单，请使用验证码：248901。",
    })).toMatchObject([{ code: "248901" }]);
  });
});

describe("verification mail notices", () => {
  it("shows the text that supports a normalized, directly labelled code", () => {
    expect(verificationMailHint({ body: "Acme 登录验证。你的验证码是 123 456，10 分钟内有效。" })).toEqual({
      code: "123456", source: "body", excerpt: "Acme 登录验证。你的验证码是 123 456，10 分钟内有效。",
    });
    expect(verificationMailHint({ subject: "Your verification code", body: "\n135724\n" })).toMatchObject({ code: "135724" });
  });

  it("offers a review notice for weak, conflicting, or non-numeric candidates", () => {
    expect(verificationMailHint({ subject: "Continue your sign-in", body: "Your code is 135724." })).toMatchObject({ code: null });
    expect(verificationMailHint({ subject: "Verification code: 135724", body: "The new verification code is 642809." })).toMatchObject({ code: null });
    expect(verificationMailHint({ subject: "Verify with your one-time password", body: "ALPHA-23" })).toMatchObject({ code: null });
    const body = "Your login code is 123456AB.";
    expect(verificationMailHint({ body })).toMatchObject({ code: null, source: "body", excerpt: body });
    expect(findVerificationCodes({ body })).toEqual([]);
  });

  it("reads the HTML text alternate and identifies disagreements between MIME parts", () => {
    const alternateBody = "Your login code is 135724.";
    expect(verificationMailHint({ body: "View this message in HTML.", alternateBody })).toMatchObject({ code: "135724", excerpt: alternateBody });
    expect(verificationMailHint({ body: "Your login code is 642809.", alternateBody })).toMatchObject({ code: null });
  });

  it("keeps codes from reply and forward history out of the copy shortcut", () => {
    const quoted = "> Your verification code is 246810.";
    expect(verificationMailHint({ subject: "Re: Sign-in", body: `Thanks, it worked.\n\n${quoted}` })).toBeNull();
    expect(verificationMailHint({ subject: "Fwd: Verification code: 246810", body: `See below.\n---------- Forwarded message ----------\n${quoted}` })).toMatchObject({ code: null });
    expect(verificationMailHint({ body: `${quoted}\n\nYour new verification code is 128460.` })).toMatchObject({ code: "128460" });
  });

  it("requires review for expired codes and allows an explicitly labelled replacement", () => {
    expect(verificationMailHint({ body: "Your verification code 246810 has expired." })).toMatchObject({ code: null });
    expect(verificationMailHint({ body: "你的验证码 246810 已失效。" })).toMatchObject({ code: null });
    expect(verificationMailHint({ body: "你的验证码是 246810。该验证码已过期，请重新获取。" })).toMatchObject({ code: null });
    expect(verificationMailHint({ subject: "Your verification code: 246810", body: "Your verification code is 246810. This code has expired." })).toMatchObject({ code: null });
    expect(verificationMailHint({ subject: "Verification code expired", body: "Your verification code is 246810." })).toMatchObject({ code: null });
    expect(verificationMailHint({ body: "Verification code 246810 has expired. Your new verification code is 128460. It expires in 5 minutes." })).toMatchObject({ code: "128460" });
  });

  it("does not interrupt on delivery references, offers, or unrelated code numbers", () => {
    expect(verificationMailHint({ subject: "Tracking update", body: "Your tracking number is 135724." })).toBeNull();
    expect(verificationMailHint({ subject: "A one-time offer", body: "Use code 135724 today." })).toBeNull();
    expect(verificationMailHint({ body: "Error code 135724. Please sign in again." })).toBeNull();
  });
});
