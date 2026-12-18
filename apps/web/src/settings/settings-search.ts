import { availableLocales, resolveLocale, translate } from "../i18n";
import { SETTINGS_CATEGORY_IDS, settingsCategoryLabelKeys, type SettingsCategoryId, type SettingsPanelTab } from "./settings-categories";

type SettingsSearchItem = {
  id: string;
  categoryId: SettingsCategoryId;
  titleKey: string;
  targetId: string;
  tab?: SettingsPanelTab;
  keywords: readonly string[];
  aliasKeys?: readonly string[];
  pinyin?: readonly string[];
  hideInDemo?: boolean;
  desktopOnly?: boolean;
};

export type MatchedSearchItem = {
  id: string;
  title: string;
  targetId?: string;
  tab?: SettingsPanelTab;
};

export type SettingsCategorySearchResult = {
  categoryId: SettingsCategoryId;
  score: number;
  matchedItems: MatchedSearchItem[];
};

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchItem[] = [
  { id: "interface-language", categoryId: "language", titleKey: "language.label", targetId: "interface-language",
    keywords: ["中文", "简体中文", "英文", "英语", "国际化", "本地化", "多语言", "locale", "Chinese", "English", "i18n", "localization", "UI language"],
    pinyin: ["yuyan", "zhongwen", "yingwen", "bendi"] },
  { id: "theme", categoryId: "appearance", titleKey: "settings.theme.groupLabel", targetId: "settings-theme",
    keywords: ["暗色", "深色", "浅色", "亮色", "夜间", "白天", "黑夜", "暗黑", "跟随系统", "模式", "暗色模式", "深色模式", "夜间模式", "浅色模式", "皮肤", "配色", "颜色", "dark", "light", "system theme", "mode", "color scheme", "night mode", "dark mode", "light mode"],
    aliasKeys: ["settings.theme.system.label", "settings.theme.light.label", "settings.theme.dark.label"],
    pinyin: ["zhuti", "shense", "qianse", "yejian", "anhei"] },
  { id: "density", categoryId: "appearance", titleKey: "settings.density.title", targetId: "list-density",
    keywords: ["紧凑", "舒适", "标准", "行距", "行高", "间距", "宽松", "compact", "comfortable", "standard", "spacing", "row height", "layout"],
    pinyin: ["midu", "mizhi", "jincou", "shushi"] },
  { id: "wallpaper", categoryId: "appearance", titleKey: "settings.background.title", targetId: "settings-wallpaper",
    keywords: ["壁纸", "自定义背景", "上传图片", "背景图片", "透明度", "强度", "毛玻璃", "模糊", "不透明度", "海滨", "薄雾", "晨曦", "纸纹", "预设", "wallpaper", "custom background", "upload image", "blur", "opacity", "intensity", "presets", "mist", "coast", "paper", "dawn"],
    pinyin: ["bizhi", "beijing"] },
  { id: "avatars", categoryId: "appearance", titleKey: "settings.avatars.title", targetId: "settings-sender-avatars",
    keywords: ["发件人头像", "品牌标识", "品牌图标", "发件人图标", "BIMI", "Gravatar", "avatar", "sender avatars", "logo", "sender avatar"],
    pinyin: ["touxiang", "tubiao"] },
  { id: "desktop-notifications", categoryId: "notifications", titleKey: "settings.notifications.desktop.label", targetId: "settings-desktop-notifications",
    keywords: ["新邮件提醒", "弹窗", "横幅", "推送", "提醒", "消息通知", "notification", "alert", "banner", "toast", "push"],
    pinyin: ["tongzhi", "tixing"] },
  { id: "focus", categoryId: "notifications", titleKey: "settings.notifications.focused.label", targetId: "settings-notification-focus",
    keywords: ["前台通知", "专注", "窗口前台", "聚焦", "窗口激活", "notify when focused", "focus", "foreground", "window active", "active window"],
    pinyin: ["qiantai", "zhuanzhu"] },
  { id: "sound", categoryId: "notifications", titleKey: "settings.sound.title", targetId: "settings-notification-sound",
    keywords: ["声音", "铃声", "音效", "静音", "响铃", "测试声音", "水滴", "风铃", "经典", "audio", "ringtone", "chime", "bell", "alert sound", "mute", "volume"],
    pinyin: ["shengyin", "tishiyin", "lingsheng", "jingyin"] },
  { id: "notification-test", categoryId: "notifications", titleKey: "settings.notifications.test.label", targetId: "settings-notification-test",
    keywords: ["测试通知", "预览通知", "test notification", "preview notification"] },
  { id: "startup", categoryId: "desktop", titleKey: "settings.launchAtStartup.label", targetId: "settings-desktop-startup",
    keywords: ["开机自启", "自启动", "启动项", "开机运行", "后台自启", "开机启动", "登录启动", "startup", "launch on startup", "autostart", "boot", "auto run", "login"],
    pinyin: ["kaiji", "ziqidong", "qidong"] },
  { id: "close-behavior", categoryId: "desktop", titleKey: "settings.closeBehavior.groupLabel", targetId: "settings-desktop-close",
    keywords: ["窗口关闭", "最小化", "系统托盘", "关闭到托盘", "关闭窗口时隐藏到托盘", "退出程序", "后台运行", "关闭按钮", "隐藏窗口", "close to tray", "minimize", "system tray", "exit", "quit", "close behavior", "hide"],
    aliasKeys: ["settings.closeBehavior.ask.label", "settings.closeBehavior.tray.label", "settings.closeBehavior.quit.label"],
    pinyin: ["guanbi", "tuopan", "zuixiaohua", "tuichu"] },
  { id: "global-shortcut", categoryId: "desktop", titleKey: "settings.shortcut.label", targetId: "settings-desktop-shortcut",
    keywords: ["快捷键", "热键", "快捷方式", "keyboard shortcut", "global hotkey", "hotkey"], pinyin: ["kuaijiejian", "rejian"] },
  { id: "app-shortcuts", categoryId: "desktop", titleKey: "settings.shortcuts.summary", targetId: "settings-app-shortcuts",
    keywords: ["速查", "J/K", "Ctrl+K", "cheatsheet", "in-app shortcuts"], pinyin: ["sucha"] },
  { id: "updates", categoryId: "desktop", titleKey: "settings.update.title", targetId: "settings-desktop-updates",
    keywords: ["软件更新", "检查更新", "升级", "版本", "重启更新", "自动更新", "新版本", "版本号", "update", "check for updates", "version", "upgrade", "software update", "restart update"],
    pinyin: ["gengxin", "shengji", "banben"] },
  { id: "refresh-interval", categoryId: "sync", titleKey: "settings.sync.refresh.label", targetId: "refresh-interval",
    keywords: ["自动检查频率", "同步频率", "轮询", "定时检查", "刷新间隔", "自动拉取", "时间间隔", "检查新邮件", "收取", "interval", "frequency", "poll", "refresh interval", "fetch", "check mail", "sync interval", "auto-check interval"],
    pinyin: ["pinlv", "tongbu", "shuaxin", "jiange"] },
  { id: "cache", categoryId: "sync", titleKey: "settings.sync.limit.label", targetId: "sync-message-limit",
    keywords: ["邮件缓存", "本地缓存", "存储上限", "容量", "离线缓存", "每文件夹条数", "磁盘占用", "空间", "cache", "offline cache", "folder cache limit", "storage", "message cache", "cache size"],
    pinyin: ["huancun", "rongliang", "cunchu"] },
  { id: "realtime", categoryId: "sync", titleKey: "settings.sync.realtime.label", targetId: "settings-sync-realtime",
    keywords: ["实时推送", "即时同步", "长连接", "实时收取", "长轮询", "即时邮件", "realtime", "realtime push", "idle", "IMAP IDLE", "instant sync", "instant push"],
    pinyin: ["shishi", "tuisong"] },
  { id: "filter-rules", categoryId: "filters", titleKey: "settings.filterRules.title", targetId: "filter-rules-settings",
    keywords: ["邮件过滤", "黑名单", "白名单", "拦截", "自动归档", "自动分类", "标记已读", "移动到文件夹", "发件人包含", "主题包含", "条件", "动作", "垃圾邮件", "免打扰", "星标", "mail rules", "blacklist", "whitelist", "spam", "move", "archive", "mark read", "auto filter", "conditions", "actions"],
    pinyin: ["guolv", "guize", "heimingdan", "baimingdan"] },
  { id: "translation-service", categoryId: "translation", titleKey: "settings.translation.title", targetId: "translation-settings",
    keywords: ["translate", "翻译邮件", "划词翻译", "邮件翻译", "bilingual", "双语"], pinyin: ["fanyi", "shuangyu"] },
  { id: "translation-engine", categoryId: "translation", titleKey: "settings.translation.engines", targetId: "settings-translation-engine", hideInDemo: true,
    keywords: ["翻译引擎", "翻译服务商", "备用翻译", "Google翻译", "DeepL", "MyMemory", "Ollama翻译", "端点", "API密钥", "API Key", "测试连接", "engine", "backup translation", "Google", "endpoint"],
    pinyin: ["fanyiyinqing"] },
  { id: "image-policy", categoryId: "data", titleKey: "images.default", targetId: "image-policy-default",
    keywords: ["远程图片", "屏蔽图片", "加载图片", "跟踪", "remote images", "load remote images", "block images", "tracking pixels", "image privacy"] },
  { id: "trusted-senders", categoryId: "data", titleKey: "images.trustedTitle", targetId: "data-trusted-senders",
    keywords: ["白名单", "例外", "信任发件人", "远程图片例外", "allowlist", "whitelist", "trusted sender", "image exceptions"] },
  { id: "encrypted-backup", categoryId: "data", titleKey: "data.exportTitle", targetId: "data-backup-export",
    keywords: ["备份", "导出", "加密", "口令", "迁移", "backup", "encrypted backup", "password", "migration", "namibak"], pinyin: ["beifen"] },
  { id: "restore-backup", categoryId: "data", titleKey: "data.restoreRow", targetId: "data-backup-restore",
    keywords: ["恢复备份", "还原", "备份", "导入", "restore backup", "recover", "import", "backup", "namibak"], pinyin: ["huifu", "huanyuan"] },
  { id: "diagnostics-logs", categoryId: "data", titleKey: "data.diagnosticsLogsRow", targetId: "data-diagnostics-logs", desktopOnly: true,
    keywords: ["日志", "诊断", "排查", "排障", "runtime-log", "logs", "diagnostics", "troubleshooting"], pinyin: ["rizhi", "zhenduan", "paicha"] },
  { id: "providers", categoryId: "models", titleKey: "agent.providers.title", targetId: "models-providers-title", hideInDemo: true,
    keywords: ["大模型", "密钥", "服务地址", "端点", "默认模型", "超时时间", "云端发送授权", "自定义模型", "OpenAI", "DeepSeek", "Ollama", "Claude", "Anthropic", "Gemini", "LLM", "API Key", "APIKey", "token", "endpoint", "default model", "timeout"],
    pinyin: ["moxing", "miyao", "duandian", "damoxing"] },
  { id: "chatgpt-plan", categoryId: "models", titleKey: "agent.chatgptPlan.title", targetId: "models-chatgpt-plan-title", hideInDemo: true,
    aliasKeys: ["agent.chatgptPlan.connect", "agent.chatgptPlan.description", "agent.chatgptPlan.reopenAuthorization"],
    keywords: ["ChatGPT", "Chat GPT", "ChatGPT subscription", "ChatGPT plan", "ChatGPT Plus", "ChatGPT Pro", "ChatGPT OAuth", "Sign in with ChatGPT", "SIWC", "订阅", "ChatGPT订阅", "ChatGPT会员", "ChatGPT登录", "用ChatGPT登录", "订阅登录", "会员"], pinyin: ["dingyue", "huiyuan"] },
  { id: "builtin-tools", categoryId: "mcp", titleKey: "settings.tools.tabs.builtin", targetId: "tab-tools-builtin", tab: "builtin",
    keywords: ["内置工具", "原生工具", "工具集", "工具目录", "工具列表", "能力清单", "只读工具", "写入工具", "执行权限", "读写权限", "邮件工具", "日历工具", "通讯录工具", "系统工具", "builtin tools", "native tools", "tool catalog", "tool list", "capabilities", "read tool", "write tool", "tool permissions", "mail tools", "calendar tools", "contacts tools", "system tools"],
    pinyin: ["gongju", "neizhigongju", "yuanshenggongju"] },
  { id: "mcp-tools", categoryId: "mcp", titleKey: "settings.tools.tabs.mcp", targetId: "tab-tools-mcp", tab: "mcp",
    keywords: ["MCP", "MCP 扩展", "MCP extensions", "内置工具与 MCP 扩展", "插件", "stdio", "npx", "node", "filesystem", "模型上下文协议", "扩展", "环境变量", "命令行参数", "工作目录", "外部工具", "协议", "预设", "模板", "知识图谱", "数据库", "git", "command", "args", "env", "model context protocol", "environment", "cwd"],
    pinyin: ["chajian", "fuwuqi"] },
  { id: "connections-mcp", categoryId: "connections", titleKey: "settings.connections.tabs.mcp", targetId: "connections-mcp-tab", tab: "mcp",
    keywords: ["外露MCP", "本地MCP", "外部MCP", "Claude Desktop", "Cursor", "VS Code", "Windsurf", "IDE", "mcpServers", "namimail mcp start", "配置文件", "exposed mcp", "external MCP", "vscode", "ide config", "json config"],
    pinyin: ["wailu", "waibumcp"] },
  { id: "connections-mcp-permissions", categoryId: "connections", titleKey: "settings.connections.mcp.accessLevelTitle", targetId: "agent-mcp-access-level-conn", tab: "mcp",
    keywords: ["MCP权限", "MCP 读写权限", "外部 MCP 权限", "MCP permissions", "MCP access", "MCP read only", "MCP read write", "external MCP permissions"],
    pinyin: ["mcpquanxian"] },
  { id: "connections-cli", categoryId: "connections", titleKey: "settings.connections.tabs.cli", targetId: "connections-cli-tab", tab: "cli",
    keywords: ["CLI", "终端", "命令行", "外部终端", "namimail", "脚本", "PowerShell", "CMD", "Bash", "速查表", "namimail pair", "namimail status", "namimail accounts list", "namimail messages search", "服务管理", "namimail service start", "command line", "terminal commands", "cheatsheet"],
    pinyin: ["zhongduan", "mingling"] },
  { id: "connections-cli-permissions", categoryId: "connections", titleKey: "settings.connections.cli.accessLevelTitle", targetId: "agent-cli-access-level-conn", tab: "cli",
    keywords: ["CLI权限", "CLI 读写权限", "终端访问权限", "CLI permissions", "CLI access", "terminal permissions", "CLI read only", "CLI read write"],
    pinyin: ["cliquanxian"] },
  { id: "connections-pairings", categoryId: "connections", titleKey: "settings.connections.pairings.title", targetId: "connections-pairings-tab", tab: "pairings",
    keywords: ["客户端配对", "配对", "撤销授权", "撤销配对", "已授权客户端", "客户端列表", "Ed25519", "漂移", "drift", "pairing", "pairings", "authorized clients", "authorized client pairings", "revoke", "disconnect", "client id"],
    pinyin: ["peidui", "chexiao"] },
  { id: "agent-overview", categoryId: "agent", titleKey: "agent.launch", targetId: "agent-settings",
    keywords: ["助理", "助手", "AI助理", "邮件助理", "智能体", "agent", "assistant", "mail assistant"],
    pinyin: ["zhuli", "zhineng"] },
  { id: "agent-reasoning", categoryId: "agent", titleKey: "settings.agent.toolRoundLimit", targetId: "settings-agent-tool-round-limit", hideInDemo: true,
    keywords: ["推理", "推理轮数", "工具调用轮数", "最大轮数", "思考轮数", "reasoning", "rounds", "tool round limit", "reasoning rounds", "stepper"],
    pinyin: ["tuili"] },
  { id: "auto-reply", categoryId: "agent", titleKey: "settings.agent.autoReplyGroup", targetId: "settings-agent-auto-reply", hideInDemo: true,
    keywords: ["自动邮件", "回复规则", "匹配规则", "发件人匹配", "仅联系人", "生效时间", "假期回复", "模板回复", "免确认", "请假", "不在办公室", "外出", "决策模型", "决策筛选", "判断模型", "起草模型", "回复模型", "Jev", "System 1", "auto response", "out of office", "template", "responder", "vacation", "auto responder", "contacts only", "decision model", "draft model"],
    pinyin: ["zidonghuifu", "huifu", "jiaqi", "juece", "qicao"] },
  { id: "memory", categoryId: "agent", titleKey: "settings.agent.autoReplyToolsMemory", targetId: "settings-agent-memory", hideInDemo: true,
    keywords: ["记忆管理", "AI记忆", "偏好", "上下文记忆", "长期记忆", "用户偏好", "记忆建议", "清除记忆", "记住", "agent memory", "memory management", "preferences", "long term memory", "remember"],
    pinyin: ["jiyi", "pianhao"] },
  { id: "agent-access", categoryId: "agent", titleKey: "settings.agent.builtinAccessLevel", targetId: "agent-access-level",
    keywords: ["内置权限", "助理权限", "智能体权限", "内置访问权限", "agent permissions", "assistant permissions", "builtin access level", "assistant read only"] },
];

const categoryKeywords: Partial<Record<SettingsCategoryId, readonly string[]>> = {
  appearance: ["外观", "appearance"],
  desktop: ["桌面", "桌面客户端", "desktop", "desktop client"],
  models: ["模型", "大模型", "models", "LLM", "moxing"],
};

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().normalize("NFD")
    .replace(/(\p{Script=Latin})\p{Mark}+/gu, "$1")
    .normalize("NFC")
    .replace(/[^\p{Letter}\p{Number}\p{Mark}]+/gu, " ")
    .trim();
}

function tokenize(value: string): string[] {
  return value.match(/(?:\p{Script=Han}\p{Mark}*)+|(?:(?!\p{Script=Han})[\p{Letter}\p{Number}\p{Mark}])+/gu) ?? [];
}

function normalizePinyin(value: string): string {
  return value.replace(/([a-z])[1-5](?=\s|[a-z]|$)/g, "$1").replaceAll(" ", "");
}

type SearchTerms = {
  titles: { locale: string; value: string }[];
  aliases: string[];
  words: string[];
};

function normalizePhrase(value: string): string {
  return tokenize(normalize(value)).join(" ");
}

function indexTerms(titleKey: string, keywords: readonly string[], aliasKeys: readonly string[] = []): SearchTerms {
  const titles = availableLocales.map(({ locale }) => ({ locale, value: normalizePhrase(translate(locale, titleKey)) }));
  const localizedAliases = availableLocales.flatMap(({ locale }) => aliasKeys.map((key) => translate(locale, key)));
  const aliases = [...new Set([...keywords, ...localizedAliases].map(normalizePhrase))];
  const words = [...new Set([...titles.map(({ value }) => value), ...aliases].flatMap((phrase) => phrase.split(" ")))];
  return { titles, aliases, words };
}

const categories = SETTINGS_CATEGORY_IDS.map((categoryId) => ({
  categoryId,
  terms: indexTerms(settingsCategoryLabelKeys[categoryId], categoryKeywords[categoryId] ?? []),
}));
const items = SETTINGS_SEARCH_INDEX.map((item) => ({ item, terms: indexTerms(item.titleKey, item.keywords, item.aliasKeys) }));

function isSingleEdit(query: string, word: string): boolean {
  const lengthDifference = query.length - word.length;
  if (Math.abs(lengthDifference) > 1) return false;

  let index = 0;
  while (index < query.length && query[index] === word[index]) index++;
  if (lengthDifference === 1) return query.slice(index + 1) === word.slice(index);
  if (lengthDifference === -1) return query.slice(index) === word.slice(index + 1);
  if (index === query.length) return false;
  return query.slice(index + 1) === word.slice(index + 1)
    || (query[index] === word[index + 1] && query[index + 1] === word[index]
      && query.slice(index + 2) === word.slice(index + 2));
}

type Query = { text: string; tokens: string[]; pinyin: string };

function scoreTerms(terms: SearchTerms, query: Query, locale: string, pinyin: readonly string[] = []): number {
  const localizedExact = terms.titles.some((title) => title.locale === locale && title.value === query.text);
  if (localizedExact) return 100;
  if (terms.titles.some((title) => title.value === query.text)) return 96;
  if (terms.aliases.includes(query.text)) return 90;
  if (pinyin.includes(query.pinyin)) return 86;

  // A multiword query must match all its tokens within the same setting.
  // Latin words match from the start; Han words can match inside a compound.
  let weakestMatch = 75;
  let typoCount = 0;
  for (const token of query.tokens) {
    if (terms.words.includes(token)) continue;
    const isHan = /^\p{Script=Han}+$/u.test(token);
    const partial = isHan
      ? terms.words.some((word) => token.length > 1 ? word.includes(token) : word.startsWith(token))
      : terms.words.some((word) => token.length >= 2 && word.startsWith(token));
    if (partial) {
      weakestMatch = Math.min(weakestMatch, 62);
      continue;
    }

    if (typoCount === 0 && /^[a-z]{6,32}$/.test(token)
      && terms.words.some((word) => /^[a-z]{5,33}$/.test(word) && isSingleEdit(token, word))) {
      typoCount++;
      weakestMatch = 35;
      continue;
    }
    return 0;
  }
  return weakestMatch;
}

export function searchSettings(query: string, locale: string, isDesktopRuntime: boolean, demoMode = false): SettingsCategorySearchResult[] | null {
  if (!query.trim()) return null;
  const normalized = normalize(query);
  const tokens = tokenize(normalized);
  if (!tokens.length) return [];

  const parsedQuery: Query = { text: tokens.join(" "), tokens: [...new Set(tokens)], pinyin: normalizePinyin(normalized) };
  const activeLocale = resolveLocale(locale);
  const matches = items.flatMap(({ item, terms }) => {
    if ((!isDesktopRuntime && (item.categoryId === "desktop" || item.desktopOnly)) || (demoMode && item.hideInDemo)) return [];
    const score = scoreTerms(terms, parsedQuery, activeLocale, item.pinyin);
    return score > 0 ? [{ item, score }] : [];
  }).sort((left, right) => right.score - left.score);

  return categories.flatMap(({ categoryId, terms }) => {
    if (categoryId === "desktop" && !isDesktopRuntime) return [];
    const categoryScore = scoreTerms(terms, parsedQuery, activeLocale);
    const categoryMatches = matches.filter(({ item }) => item.categoryId === categoryId);
    const score = Math.max(categoryScore, categoryMatches[0]?.score ?? 0);
    if (!score) return [];
    const matchedItems = categoryMatches.map(({ item }) => ({
      id: item.id,
      title: translate(activeLocale, item.titleKey),
      targetId: item.targetId,
      tab: item.tab,
    }));
    return [{ categoryId, score, matchedItems }];
  }).sort((left, right) => right.score - left.score);
}
