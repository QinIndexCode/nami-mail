import { describe, expect, it } from "vitest";
import { translate, type Translate } from "../i18n";
import { emptyMailFilters, mailFilterQuery, mailFilterSummary } from "./mailListFilters";

const zh: Translate = (key, values) => translate("zh-CN", key, values);
const en: Translate = (key, values) => translate("en-US", key, values);

describe("mail list filter dates and labels", () => {
  it("includes the last local day without spilling over into the next one", () => {
    const filters = { ...emptyMailFilters, dateFrom: "2026-12-30", dateTo: "2026-12-31" };
    expect(mailFilterQuery(filters)).toMatchObject({
      after: new Date(2026, 11, 30).toISOString(),
      before: new Date(2027, 0, 1).toISOString(),
    });
    expect(mailFilterSummary(filters, zh)).toBe("2026-12-30 – 2026-12-31");
  });

  it("describes one-sided bounds and an inclusive single day", () => {
    const date = "2026-03-08";
    expect(mailFilterSummary({ ...emptyMailFilters, dateFrom: date }, en)).toBe("From 2026-03-08");
    expect(mailFilterSummary({ ...emptyMailFilters, dateTo: date }, en)).toBe("Through 2026-03-08");
    const filters = { attachmentsOnly: true, attachmentKind: "code", dateFrom: date, dateTo: date } as const;
    expect(mailFilterSummary(filters, zh)).toBe("代码 · 2026-03-08");
    expect(mailFilterQuery(filters).before).toBe(new Date(2026, 2, 9).toISOString());
  });

  it("removes every bound and the summary on reset", () => {
    expect(mailFilterSummary(emptyMailFilters, zh)).toBe("");
    expect(mailFilterQuery(emptyMailFilters)).toEqual({ attachmentsOnly: false, attachmentKind: undefined, after: undefined, before: undefined });
  });
});
