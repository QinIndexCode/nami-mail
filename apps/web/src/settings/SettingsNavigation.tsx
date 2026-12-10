import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Bell, Bot, Cable, Cpu, Filter, KeyRound, Laptop, Languages, Palette, RefreshCw, Search, SearchX, Server, X } from "lucide-react";
import { useI18n } from "../i18n";
import { SETTINGS_NAV_GROUPS, settingsCategoryLabelKeys, settingsNavGroupLabelKeys, type SettingsCategoryId } from "./settings-categories";
import { searchSettings, type MatchedSearchItem } from "./settings-search";

const categoryIcons = {
  language: Languages,
  appearance: Palette,
  notifications: Bell,
  desktop: Laptop,
  sync: RefreshCw,
  data: KeyRound,
  filters: Filter,
  models: Cpu,
  mcp: Server,
  agent: Bot,
  connections: Cable,
  translation: Languages,
} satisfies Record<SettingsCategoryId, typeof Search>;

type SearchOption = MatchedSearchItem & { categoryId: SettingsCategoryId };

type SettingsNavigationProps = {
  activeCategory: SettingsCategoryId;
  isDesktopRuntime: boolean;
  demoMode: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  onSelectCategory: (category: SettingsCategoryId) => void;
  onSearchSelect: (category: SettingsCategoryId, item: MatchedSearchItem) => void;
};

export default function SettingsNavigation({
  activeCategory,
  isDesktopRuntime,
  demoMode,
  inputRef,
  onSelectCategory,
  onSearchSelect,
}: SettingsNavigationProps) {
  const { locale, t } = useI18n();
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const listId = useId();
  const categoryListRef = useRef<HTMLDivElement>(null);
  const results = useMemo(() => searchSettings(query, locale, isDesktopRuntime, demoMode), [query, locale, isDesktopRuntime, demoMode]);
  const groups = results?.map(({ categoryId, matchedItems }) => {
    const title = t(settingsCategoryLabelKeys[categoryId]);
    const items: SearchOption[] = matchedItems.length > 0
      ? matchedItems.map((item) => ({ ...item, categoryId }))
      : [{ id: `category-${categoryId}`, title, categoryId }];
    return { categoryId, title, items };
  });
  const options = groups?.flatMap((group) => group.items) ?? [];
  const activeIndex = options.findIndex((option) => option.id === highlightedId);
  const optionId = (id: string) => `${listId}-${id}`;
  const categoriesVisible = groups === undefined;

  useLayoutEffect(() => {
    categoryListRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [activeCategory, categoriesVisible]);

  useEffect(() => {
    const focusSearch = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [inputRef]);

  const clear = () => {
    setQuery("");
    setHighlightedId(null);
  };
  const choose = (option: SearchOption) => {
    clear();
    onSearchSelect(option.categoryId, option);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (composing) {
      // Keep the dialog's global shortcuts from treating IME confirmation as navigation.
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      clear();
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length) {
      event.preventDefault();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = activeIndex < 0 && direction < 0 ? options.length - 1
        : Math.max(0, Math.min(options.length - 1, activeIndex + direction));
      const option = options[nextIndex];
      setHighlightedId(option.id);
      document.getElementById(optionId(option.id))?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter" && options.length) {
      event.preventDefault();
      event.stopPropagation();
      choose(options[Math.max(0, activeIndex)]);
    }
  };

  return (
    <nav className="settings-nav" aria-label={t("settings.nav.title")}>
      <div className="settings-nav-search">
        <Search size={14} className="settings-nav-search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          className="settings-nav-search-input"
          placeholder={t("settings.search.placeholder")}
          aria-label={t("settings.search.placeholder")}
          aria-autocomplete="list"
          aria-expanded={options.length > 0}
          aria-controls={options.length ? listId : undefined}
          aria-activedescendant={activeIndex >= 0 ? optionId(options[activeIndex].id) : undefined}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlightedId(null);
          }}
          onKeyDown={handleKeyDown}
          spellCheck={false}
          autoComplete="off"
        />
        {query && (
          <button type="button" className="settings-nav-search-clear" aria-label={t("settings.search.clear")} onClick={() => { clear(); inputRef.current?.focus(); }}>
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {groups ? groups.length > 0 ? (
        <div className="settings-nav-list settings-search-results" id={listId} role="listbox" aria-label={t("settings.search.resultsTitle")}>
          {groups.map(({ categoryId, title, items }) => (
            <div key={categoryId} className="settings-search-result-group" role="group" aria-label={title}>
              {items[0].id !== `category-${categoryId}` && <p aria-hidden="true" className="settings-nav-group-label">{title}</p>}
              {items.map((item) => (
                <button
                  key={item.id}
                  id={optionId(item.id)}
                  data-settings-search-result={item.id}
                  className="settings-nav-item settings-search-option"
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={highlightedId === item.id}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(item)}
                >
                  {item.title}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : (
        <div className="settings-nav-search-empty" role="status">
          <SearchX size={16} aria-hidden="true" />
          {t("settings.search.noResults")}
        </div>
      ) : (
        <div className="settings-nav-list settings-category-list" ref={categoryListRef}>
          {SETTINGS_NAV_GROUPS.map(({ key, items }) => (
            <div className="settings-nav-group" key={key}>
              <p className="settings-nav-group-label">{t(settingsNavGroupLabelKeys[key])}</p>
              {items.filter((id) => isDesktopRuntime || id !== "desktop").map((id) => {
                const Icon = categoryIcons[id];
                const active = activeCategory === id;
                return (
                  <button
                    key={id}
                    id={`settings-nav-${id}`}
                    type="button"
                    className={`settings-nav-item${active ? " active" : ""}`}
                    aria-current={active ? "true" : undefined}
                    onClick={() => onSelectCategory(id)}
                  >
                    <Icon size={14} aria-hidden="true" />
                    {t(settingsCategoryLabelKeys[id])}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </nav>
  );
}
