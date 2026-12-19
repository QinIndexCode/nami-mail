import { describe, expect, it } from "vitest";
import { availableLocales, hasTranslation, translate } from "../i18n";
import { SETTINGS_CATEGORY_IDS, settingsCategoryLabelKeys } from "./settings-categories";
import { searchSettings, SETTINGS_SEARCH_INDEX } from "./settings-search";

describe("settings search", () => {
  it("indexes every category and uses real labels from all bundled locales", () => {
    expect(new Set(SETTINGS_SEARCH_INDEX.map((item) => item.categoryId))).toEqual(new Set(SETTINGS_CATEGORY_IDS));
    expect(SETTINGS_CATEGORY_IDS).toHaveLength(12);
    expect(availableLocales.map(({ locale }) => locale)).toEqual(expect.arrayContaining(["en-US", "zh-CN"]));

    for (const { locale } of availableLocales) {
      for (const categoryId of SETTINGS_CATEGORY_IDS) {
        const labelKey = settingsCategoryLabelKeys[categoryId];
        expect(hasTranslation(locale, labelKey), `${locale}: ${labelKey}`).toBe(true);
        expect(searchSettings(translate(locale, labelKey), locale, true)?.[0]?.categoryId).toBe(categoryId);
      }
      for (const item of SETTINGS_SEARCH_INDEX) {
        expect(hasTranslation(locale, item.titleKey), `${locale}: ${item.titleKey}`).toBe(true);
        for (const aliasKey of item.aliasKeys ?? []) {
          expect(hasTranslation(locale, aliasKey), `${locale}: ${aliasKey}`).toBe(true);
        }
        const label = translate(locale, item.titleKey);
        const result = searchSettings(label, locale, true)?.find(({ categoryId }) => categoryId === item.categoryId);
        expect(result?.matchedItems, `${locale}: ${label}`).toContainEqual({
          id: item.id,
          title: label,
          targetId: item.targetId,
          tab: item.tab,
        });
      }
    }
  });

  it.each([
    ["dark", "appearance", "settings-theme"],
    ["暗色模式", "appearance", "settings-theme"],
    ["壁纸", "appearance", "settings-wallpaper"],
    ["BIMI", "appearance", "settings-sender-avatars"],
    ["列表密度", "appearance", "list-density"],
    ["中文", "language", "interface-language"],
    ["铃声", "notifications", "settings-notification-sound"],
    ["前台通知", "notifications", "settings-notification-focus"],
    ["测试通知", "notifications", "settings-notification-test"],
    ["开机自启", "desktop", "settings-desktop-startup"],
    ["托盘", "desktop", "settings-desktop-close"],
    ["最小化到托盘", "desktop", "settings-desktop-close"],
    ["关闭窗口时隐藏到托盘", "desktop", "settings-desktop-close"],
    ["hotkey", "desktop", "settings-desktop-shortcut"],
    ["检查更新", "desktop", "settings-desktop-updates"],
    ["轮询", "sync", "refresh-interval"],
    ["缓存", "sync", "sync-message-limit"],
    ["IMAP IDLE", "sync", "settings-sync-realtime"],
    ["黑名单", "filters", "filter-rules-settings"],
    ["邮件翻译", "translation", "translation-settings"],
    ["DeepL", "translation", "settings-translation-engine"],
    ["远程图片", "data", "image-policy-default"],
    ["信任发件人", "data", "data-trusted-senders"],
    ["加密备份", "data", "data-backup-export"],
    ["恢复备份", "data", "data-backup-restore"],
    ["日志", "data", "data-diagnostics-logs"],
    ["DeepSeek", "models", "models-providers-title"],
    ["SIWC", "models", "models-chatgpt-plan-title"],
    ["ChatGPT订阅", "models", "models-chatgpt-plan-title"],
    ["Sign in with ChatGPT", "models", "models-chatgpt-plan-title"],
    ["连接 ChatGPT 账户", "models", "models-chatgpt-plan-title"],
    ["manual chat", "models", "models-chatgpt-plan-title"],
    ["智能体权限", "agent", "agent-access-level"],
    ["助手", "agent", "agent-settings"],
    ["推理轮数", "agent", "settings-agent-tool-round-limit"],
    ["假期回复", "agent", "settings-agent-auto-reply"],
    ["记忆管理", "agent", "settings-agent-memory"],
  ])("routes %s to %s and its setting", (query, categoryId, targetId) => {
    const firstResult = searchSettings(query, "zh-CN", true)?.[0];
    expect(firstResult?.categoryId).toBe(categoryId);
    expect(firstResult?.matchedItems[0]?.targetId).toBe(targetId);
  });

  it.each([
    ["内置工具", "mcp", "tab-tools-builtin", "builtin"],
    ["stdio", "mcp", "tab-tools-mcp", "mcp"],
    ["Cursor", "connections", "connections-mcp-tab", "mcp"],
    ["MCP权限", "connections", "agent-mcp-access-level-conn", "mcp"],
    ["namimail pair", "connections", "connections-cli-tab", "cli"],
    ["CLI", "connections", "connections-cli-tab", "cli"],
    ["CLI Access Level", "connections", "agent-cli-access-level-conn", "cli"],
    ["撤销配对", "connections", "connections-pairings-tab", "pairings"],
  ])("routes %s to %s and activates the matching tab", (query, categoryId, targetId, tab) => {
    const firstResult = searchSettings(query, "en-US", true)?.[0];
    expect(firstResult?.categoryId).toBe(categoryId);
    expect(firstResult?.matchedItems[0]).toMatchObject({ targetId, tab });
  });

  it("uses the other locale's labels for matching and the current locale's text for display", () => {
    expect(searchSettings("桌面行为", "en-US", true)?.[0]?.categoryId).toBe("desktop");
    expect(searchSettings("Desktop behavior", "zh-CN", true)?.[0]?.categoryId).toBe("desktop");
    expect(searchSettings("每文件夹缓存", "en-US", true)?.[0]?.matchedItems[0]?.title).toBe("Mail per folder");
    expect(searchSettings("Mail per folder", "zh-CN", true)?.[0]?.matchedItems[0]?.title).toBe("每文件夹缓存");
  });

  it.each([
    ["  ＣＨＡＴＧＰＴ，订阅！ ", "models-chatgpt-plan-title"],
    ["ＭＣＰ：访问权限", "agent-mcp-access-level-conn"],
    ["  ＮＡＭＩＭＡＩＬ：ＰＡＩＲ ", "connections-cli-tab"],
    ["SHEN SE", "settings-theme"],
    ["shēn sè", "settings-theme"],
    ["shen1 se4", "settings-theme"],
    ["notificaiton", "settings-desktop-notifications"],
    ["dark 主题", "settings-theme"],
    ["theme dark", "settings-theme"],
    ["OpenAI endpoint", "models-providers-title"],
  ])("normalizes %s and selects the relevant setting", (query, targetId) => {
    expect(searchSettings(query, "en-US", true)?.[0]?.matchedItems[0]?.targetId).toBe(targetId);
  });

  it("ranks specific whole words above matching prefixes within the same results", () => {
    const cli = searchSettings("CLI", "en-US", true);
    expect(cli?.[0]?.categoryId).toBe("connections");
    expect(cli?.[0]?.matchedItems.slice(0, 2).map(({ id }) => id)).toEqual(["connections-cli", "connections-cli-permissions"]);
    expect(cli?.[0]?.score).toBeGreaterThan(cli?.find(({ categoryId }) => categoryId === "desktop")?.score ?? 0);

    const sounds = searchSettings("notification sound", "en-US", true);
    expect(sounds?.[0]?.matchedItems[0]?.targetId).toBe("settings-notification-sound");
    expect(sounds?.[0]?.matchedItems.every(({ id }) => id !== "desktop-notifications")).toBe(true);
  });

  it("respects web and demo availability while keeping general demo categories searchable", () => {
    expect(searchSettings("开机自启", "zh-CN", false)).toEqual([]);
    expect(searchSettings("Desktop behavior", "en-US", false)).toEqual([]);
    expect(searchSettings("桌面通知", "zh-CN", false)?.[0]?.categoryId).toBe("notifications");

    for (const query of ["SIWC", "ChatGPT subscription", "DeepSeek", "DeepL", "推理轮数", "假期回复", "记忆管理"]) {
      expect(searchSettings(query, "en-US", true, true), query).toEqual([]);
    }
    for (const categoryId of ["models", "mcp", "agent", "connections", "translation"] as const) {
      expect(searchSettings(translate("en-US", settingsCategoryLabelKeys[categoryId]), "en-US", false, true)?.[0]?.categoryId).toBe(categoryId);
    }
  });

  it("distinguishes empty input from queries with no matching setting", () => {
    expect(searchSettings("", "en-US", true)).toBeNull();
    expect(searchSettings("   ", "en-US", true)).toBeNull();
    for (const query of ["！", "xyznonexistentfoo123", "dark zqx", "notificaiton zqx", "darkness", "qondificaiton", "settings.sync.cache.label"]) {
      expect(searchSettings(query, "en-US", true), query).toEqual([]);
    }
  });
});
