import { normalizeLocale, oauthCallbackCopy, type SupportedLocale } from "../localization.js";
import type { AppSettings } from "../settings.js";

export type CallbackPageOptions = {
  settings: Pick<AppSettings, "locale" | "theme">;
  ok: boolean;
  detail?: string;
  detailLabel?: string;
  autoClose?: boolean;
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "'": "&#39;",
    '"': "&quot;",
  })[character] ?? character);
}

function localizeKnownError(locale: SupportedLocale, detail: string): string | undefined {
  if (locale !== "zh-CN") return undefined;
  const normalized = detail.trim();
  if (normalized.includes("state is invalid or already used")) {
    return "登录状态已失效或已被使用，请回到 Nami Mail 重新发起授权。";
  }
  if (normalized.includes("no longer pending")) {
    return "本次登录流程已结束，请回到 Nami Mail 重新发起授权。";
  }
  if (normalized.includes("attempt expired")) {
    return "本次登录授权已超时，请回到 Nami Mail 重新发起。";
  }
  if (normalized.toLowerCase().includes("access_denied")) {
    return "你取消了本次授权，或未授予所需权限。";
  }
  return undefined;
}

const BRAND_MARK_SVG = `<svg width="20" height="20" viewBox="0 0 190 190" fill="none" aria-hidden="true">
  <rect width="190" height="190" rx="44" fill="#1b1b1f"/>
  <path d="M3 0C3 0 109.55679 -0.50536 113 0C116.44321 0.50536 120.05498 1.14582 123 3C125.94502 4.85418 260.12275 154.74543 265 159C269.87725 163.25457 281 170 281 170C281 170 291.30026 168.97798 296 167C300.69974 165.02202 391.85972 101.0221 397 98C402.14028 94.9779 413 90 413 90L266 239L258 239L91 68L91 314L56 336C56 336 56.02746 50.28624 55 45C53.97254 39.71376 50.85108 33.02143 49 30C47.14892 26.97857 44.78129 24.19545 42 22C39.21871 19.80455 29.40603 14.09934 23 12C16.59397 9.90066 3 9 3 9L3 0ZM395 0C396.15028 -0.34828 500 0 500 0L504 5L503 9C503 9 493.40359 9.31755 489 11C484.59641 12.68245 480.01497 15.25553 477 19C473.98503 22.74447 469.52647 33.91003 468 42C466.47353 50.08997 469.00489 325.85159 468 336C466.99511 346.14841 464.82707 358.44966 462 366C459.17293 373.55034 455.16311 380.80788 450 387C444.83689 393.19212 436.86126 399.41282 431 403C425.13874 406.58718 418.58649 409.04033 412 411C405.41351 412.95967 397.42344 414.33063 390 415C382.57656 415.66937 373.95223 415.87293 366 415C358.04777 414.12707 329.43356 409.00592 312 403C294.56644 396.99408 242.2345 368.26249 226 362C209.7655 355.73751 183.56082 348.61611 176 347C168.43918 345.38389 160.72055 344.41336 153 344C145.27945 343.58664 123.52101 342.91131 109 345C94.47899 347.08869 57 359 57 359C57 359 74.51379 343.54636 83 338C91.48621 332.45364 100.70094 328.03797 110 324C119.29906 319.96203 130.39102 315.76978 141 313C151.60898 310.23022 165.37174 307.9044 176 307C186.62826 306.0956 197.38524 305.94893 208 307C218.61476 308.05107 235.00175 311.00822 248 315C260.99825 318.99178 273.58129 325.11234 286 331C298.41871 336.88766 330.24626 355.28209 337 358C343.75374 360.71791 350.79026 362.99024 358 364C365.20974 365.00976 384.712 365.01838 390 364C395.288 362.98162 401.31178 360.14924 405 358C408.68822 355.85076 412.20491 353.22641 415 350C417.79509 346.77359 422.73358 339.17135 425 333C427.26642 326.82865 428.33085 317.75292 429 310C429.66915 302.24708 429.33417 51.70219 429 47C428.66583 42.29781 428.40558 37.49962 427 33C425.59442 28.50038 423.18155 22.604 420 19C416.81845 15.396 412.40359 12.68245 408 11C403.59641 9.31755 394 9 394 9L392 2C392 2 393.84972 0.34828 395 0ZM125 354C138.43623 353.84772 164.79092 357.18234 174 359C183.20908 360.81766 192.25128 363.59837 201 367C209.74872 370.40163 281 406 281 406C281 406 262.8494 404.11328 254 402C245.1506 399.88672 181.53814 377.23361 173 375C164.46186 372.76639 155.77357 370.95572 147 370C138.22643 369.04428 122.28562 367.86607 110 369C97.71438 370.13393 63.3653 377.95186 54 381C44.6347 384.04814 35.71331 388.40891 27 393C18.28669 397.59109 1 409 1 409C1 409 15.37173 392.5657 24 386C32.62827 379.4343 44.05871 373.36573 54 369C63.94129 364.63427 74.39978 361.35037 85 359C95.60022 356.64963 111.56377 354.15228 125 354Z" transform="translate(31 42) scale(0.25595)" fill="#fafafb" fill-rule="evenodd"/>
</svg>`;

const SUCCESS_ICON_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path d="M5.5 12.5L10 17L18.5 7.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const FAILURE_ICON_SVG = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path d="M12 8.2V12.6" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>
  <circle cx="12" cy="16.2" r="1.15" fill="currentColor"/>
</svg>`;

export function renderOAuthCallbackPage(options: CallbackPageOptions): string {
  const locale = normalizeLocale(options.settings.locale);
  const theme = options.settings.theme === "light" || options.settings.theme === "dark" ? options.settings.theme : "system";
  const copy = oauthCallbackCopy(locale, options.ok);
  const title = escapeHtml(copy.title);
  const message = escapeHtml(copy.message);
  const badgeText = options.ok
    ? (locale === "zh-CN" ? "授权成功" : "Authorized")
    : (locale === "zh-CN" ? "授权未完成" : "Not completed");
  const detailLabel = escapeHtml(options.detailLabel ?? (locale === "zh-CN" ? "关联账户" : "Account"));

  let detailHtml = "";
  if (options.detail) {
    if (options.ok) {
      detailHtml = `<dl class="meta"><dt>${detailLabel}</dt><dd>${escapeHtml(options.detail)}</dd></dl>`;
    } else {
      const friendly = localizeKnownError(locale, options.detail);
      const rawNote = friendly
        ? `<p class="detail-friendly">${escapeHtml(friendly)}</p><p class="detail-raw" role="alert">${escapeHtml(options.detail)}</p>`
        : `<p class="detail-raw" role="alert">${escapeHtml(options.detail)}</p>`;
      detailHtml = `<div class="detail-box">${rawNote}</div>`;
    }
  }

  const autoCloseScript = options.ok && options.autoClose !== false
    ? "<script>setTimeout(function(){window.close();},1200);</script>"
    : "";

  return `<!doctype html>
<html lang="${locale}" data-theme="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
:root{
  color-scheme:light dark;
  --canvas:light-dark(#f4f5f8,#0c0d10);
  --panel:light-dark(#ffffff,#17181d);
  --panel-muted:light-dark(#f6f7f9,#1b1c22);
  --text:light-dark(#20212a,#f0f1f5);
  --text-soft:light-dark(#575b68,#bec1cc);
  --text-faint:light-dark(#626674,#9da1b0);
  --line:light-dark(#20212a12,#ffffff12);
  --line-strong:light-dark(#20212a24,#ffffff24);
  --success:light-dark(#2f6d42,#75b98a);
  --danger:light-dark(#b03737,#e47070);
  --shadow:0 24px 64px #20212a1f, 0 1px 4px #20212a0f;
  --radius-sm:8px;
  --radius-lg:16px;
  --font-ui:Inter,-apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
  --font-mono:ui-monospace,"SFMono-Regular",Consolas,monospace;
}
@media (prefers-color-scheme:dark){
  :root:not([data-theme="light"]){
    --shadow:0 32px 90px #00000094, 0 2px 14px #00000057;
  }
}
:root[data-theme="light"]{
  color-scheme:light;
  --shadow:0 24px 64px #20212a1f, 0 1px 4px #20212a0f;
}
:root[data-theme="dark"]{
  color-scheme:dark;
  --shadow:0 32px 90px #00000094, 0 2px 14px #00000057;
}
*{box-sizing:border-box}
body{
  margin:0;
  min-height:100dvh;
  display:grid;
  place-items:center;
  padding:24px;
  background:radial-gradient(circle at 50% 0%,light-dark(#e2e5ed88,#ffffff07),transparent 54%), var(--canvas);
  color:var(--text);
  font:14px/1.55 var(--font-ui);
  -webkit-font-smoothing:antialiased;
}
main{
  width:min(100%,440px);
  padding:24px;
  border:1px solid var(--line-strong);
  border-radius:var(--radius-lg);
  background:var(--panel);
  box-shadow:var(--shadow);
  overflow-wrap:anywhere;
}
@supports (corner-shape:squircle){
  main{
    border-radius:calc(16px * 1.72);
    corner-shape:squircle;
  }
}
.topbar{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  padding-bottom:16px;
  margin-bottom:18px;
  border-bottom:1px solid var(--line);
}
.brand{
  display:inline-flex;
  align-items:center;
  gap:8px;
  color:var(--text-soft);
  font-size:12.5px;
  font-weight:600;
  letter-spacing:.01em;
}
.brand svg{
  flex:none;
  border:1px solid var(--line-strong);
  border-radius:5px;
}
.badge{
  display:inline-flex;
  align-items:center;
  padding:3px 9px;
  border-radius:999px;
  font-size:11px;
  font-weight:600;
  border:1px solid transparent;
}
.state-ok .badge{
  color:var(--success);
  background:color-mix(in srgb,var(--success) 12%,transparent);
  border-color:color-mix(in srgb,var(--success) 26%,transparent);
}
.state-err .badge{
  color:var(--danger);
  background:color-mix(in srgb,var(--danger) 12%,transparent);
  border-color:color-mix(in srgb,var(--danger) 26%,transparent);
}
.hero{
  display:flex;
  align-items:center;
  gap:14px;
  margin-bottom:16px;
}
.status-icon{
  flex:none;
  width:40px;
  height:40px;
  border-radius:999px;
  display:grid;
  place-items:center;
  border:1px solid transparent;
}
.state-ok .status-icon{
  color:var(--success);
  background:color-mix(in srgb,var(--success) 13%,transparent);
  border-color:color-mix(in srgb,var(--success) 28%,transparent);
}
.state-err .status-icon{
  color:var(--danger);
  background:color-mix(in srgb,var(--danger) 13%,transparent);
  border-color:color-mix(in srgb,var(--danger) 28%,transparent);
}
h1{
  margin:0;
  font-size:18px;
  font-weight:650;
  line-height:1.3;
  letter-spacing:-.015em;
  color:var(--text);
}
.meta{
  margin:0 0 14px;
  padding:11px 14px;
  border-radius:var(--radius-sm);
  border:1px solid var(--line);
  background:var(--panel-muted);
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  justify-content:space-between;
  gap:4px 12px;
}
.meta dt{
  font-size:12px;
  color:var(--text-faint);
}
.meta dd{
  margin:0;
  font-size:13px;
  font-weight:500;
  color:var(--text);
}
.detail-box{
  margin:0 0 14px;
  padding:12px 14px;
  border-radius:var(--radius-sm);
  border:1px solid color-mix(in srgb,var(--danger) 24%,var(--line));
  background:color-mix(in srgb,var(--danger) 7%,var(--panel-muted));
}
.detail-friendly{
  margin:0 0 6px;
  font-size:13px;
  font-weight:500;
  color:var(--text);
}
.detail-raw{
  margin:0;
  font-family:var(--font-mono);
  font-size:11.5px;
  line-height:1.5;
  color:var(--text-soft);
}
.message{
  margin:0;
  font-size:13px;
  line-height:1.6;
  color:var(--text-soft);
}
</style>
</head>
<body>
<main class="${options.ok ? "state-ok" : "state-err"}">
  <div class="topbar">
    <span class="brand">${BRAND_MARK_SVG}<span>Nami Mail</span></span>
    <span class="badge">${escapeHtml(badgeText)}</span>
  </div>
  <div class="hero">
    <div class="status-icon">${options.ok ? SUCCESS_ICON_SVG : FAILURE_ICON_SVG}</div>
    <h1>${title}</h1>
  </div>
  ${detailHtml}
  <p class="message">${message}</p>
</main>
${autoCloseScript}
</body>
</html>`;
}
