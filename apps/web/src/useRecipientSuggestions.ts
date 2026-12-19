import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api } from "./api";
import { usePopupExitTransition } from "./hooks/usePopupExitTransition";
import type { Contact } from "./types";

export function getTrailingRecipientQuery(value: string): string {
  return value.split(/[,;\s]+/).pop() ?? "";
}

export function applyRecipientToField(value: string, email: string): string {
  const match = value.match(/([\s,;]+)([^\s,;]*)$/);
  return match ? `${value.slice(0, value.length - match[0].length)}${match[1]}${email}` : email;
}

export interface UseRecipientSuggestionsOptions {
  isDemo?: boolean;
  limit?: number;
  onApplyRecipient: (updatedValue: string) => void;
  controlsId: string;
}

export function useRecipientSuggestions({
  isDemo = false,
  limit = 8,
  onApplyRecipient,
  controlsId,
}: UseRecipientSuggestionsOptions) {
  const [suggestions, setSuggestions] = useState<Contact[]>([]);
  const [open, setOpen] = useState(false);
  const [suggestionIndex, setSuggestionIndex] = useState(0);
  const { mounted, closing, beginClose } = usePopupExitTransition(open, () => setOpen(false));
  const searchRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);

  const cancelPending = useCallback(() => {
    searchRef.current += 1;
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPending, [cancelPending]);

  const fetchContacts = useCallback((needle: string) => {
    cancelPending();
    const requestId = searchRef.current;
    if (isDemo) {
      setSuggestions([]);
      setOpen(false);
      return;
    }
    void api.contacts(needle, limit).then((result) => {
      if (searchRef.current !== requestId) return;
      setSuggestions(result.items);
      setOpen(result.items.length > 0);
      setSuggestionIndex(0);
    }).catch(() => {
      if (searchRef.current !== requestId) return;
      setSuggestions([]);
      setOpen(false);
    });
  }, [isDemo, limit, cancelPending]);

  const search = useCallback((value: string) => {
    // Invalidate pending lookups immediately, including during the debounce
    // window, so results for a previous token cannot reopen this listbox.
    cancelPending();
    setSuggestions([]);
    setOpen(false);
    const needle = getTrailingRecipientQuery(value);
    if (isDemo || !needle) {
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      fetchContacts(needle);
    }, 180);
  }, [fetchContacts, isDemo, cancelPending]);

  const toggle = useCallback((currentValue: string) => {
    if (open) {
      cancelPending();
      beginClose();
      return;
    }
    const needle = getTrailingRecipientQuery(currentValue);
    fetchContacts(needle);
  }, [open, beginClose, fetchContacts, cancelPending]);

  const applyContact = useCallback((contact: Contact, currentValue: string) => {
    if (closing) return;
    cancelPending();
    const updated = applyRecipientToField(currentValue, contact.email);
    onApplyRecipient(updated);
    setSuggestions([]);
    setOpen(false);
  }, [onApplyRecipient, cancelPending, closing]);

  const dismiss = useCallback(() => {
    cancelPending();
    setSuggestions([]);
    setOpen(false);
  }, [cancelPending]);

  const suggestedIndex = suggestions.length > 0 ? Math.min(suggestionIndex, suggestions.length - 1) : 0;

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>, currentValue: string) => {
    // Enter is also used by IMEs to commit the currently composed text.
    // Don't consume that key as a contact selection (229 covers older engines).
    if (event.nativeEvent?.isComposing || event.keyCode === 229 || closing) return;
    if (event.key === "Escape") {
      cancelPending();
      if (open) {
        event.stopPropagation();
        beginClose();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!open || suggestions.length === 0) {
        if (!open && event.key === "ArrowDown") {
          event.preventDefault();
          fetchContacts(getTrailingRecipientQuery(currentValue));
        }
        return;
      }
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setSuggestionIndex((index) => (index + delta + suggestions.length) % suggestions.length);
      return;
    }
    if (event.key === "Enter" && open && suggestions.length > 0) {
      const active = suggestions[suggestedIndex];
      if (active) {
        event.preventDefault();
        applyContact(active, currentValue);
      }
    }
  }, [open, closing, suggestions, suggestedIndex, beginClose, fetchContacts, applyContact, cancelPending]);

  const activeDescendantId = open && !closing && suggestions.length > 0
    ? controlsId === "compose-contact-suggestions"
      ? `compose-contact-suggestion-${suggestedIndex}`
      : `${controlsId}-suggestion-${suggestedIndex}`
    : undefined;

  return {
    suggestions,
    open: open && !closing,
    mounted,
    closing,
    suggestedIndex,
    activeDescendantId,
    search,
    toggle,
    applyContact,
    onKeyDown,
    setSuggestionIndex,
    dismiss,
  };
}
