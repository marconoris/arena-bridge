"use strict";

const { AbstractInputSuggest, Modal, Setting } = require("obsidian");
const { MAX_AUTO_SEARCH_BATCHES } = require("./constants");

const MODAL_FALLBACKS = {
  "common.accept": "OK",
  "common.cancel": "Cancel",
  "common.continue": "Continue",
  "common.blocks": "blocks",
  "common.unnamedChannel": "Untitled channel",
  "modals.confirm.title": "Confirm action",
  "modals.channelSelect.title": "Select an Are.na channel",
  "modals.channelSelect.emptyMessage": "No results.",
  "modals.channelSelect.manualButton": "Use manual slug",
  "modals.channelSelect.refreshButton": "Refresh",
  "modals.channelSelect.filterPlaceholder": "Filter channels…",
  "modals.channelSelect.updating": "Refreshing channels…",
  "modals.channelSelect.updated": "List updated.",
  "modals.channelSelect.refreshFailed": "Could not refresh: {{error}}",
  "modals.channelSelect.loadMoreRemote": "Load {{count}} more",
  "modals.channelSelect.loadMoreVisible": "Show {{count}} more",
  "modals.channelSelect.loadingMore": "Loading more channels…",
  "modals.channelSelect.loadMoreFailed": "Could not load more: {{error}}",
  "modals.channelSelect.loadedSummary": "Showing {{visible}}/{{filtered}} · {{loaded}}",
  "modals.channelSelect.loadedCount": "{{count}} loaded",
  "modals.channelSelect.loadedCountWithTotal": "{{count}}/{{total}} loaded",
  "modals.channelSelect.emptyWithMore": "{{message}} Load more channels to keep searching.",
  "modals.channelSelect.searching": "Searching your channels…",
  "modals.channelSelect.searchingProgress": "Searching your channels… {{count}}",
  "modals.channelSelect.searchPaused": "Search paused to respect Are.na rate limits.",
  "modals.channelSelect.continueSearch": "Keep searching",
  "modals.createChannel.title": "Create Are.na channel",
  "modals.createChannel.nameLabel": "Channel name",
  "modals.createChannel.namePlaceholder": "My channel",
  "modals.createChannel.visibilityLabel": "Visibility",
  "modals.createChannel.visibilityPublic": "Public - anyone can view and add",
  "modals.createChannel.visibilityClosed": "Closed - anyone can view, only you can add",
  "modals.createChannel.visibilityPrivate": "Private - only you can view and add",
  "modals.createChannel.submit": "Create channel",
};

function interpolate(template, variables = {}) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (_, key) => {
    const value = variables[key];
    return value == null ? "" : String(value);
  });
}

function fallbackT(key, variables = {}) {
  const template = MODAL_FALLBACKS[key] || key;
  return interpolate(template, variables);
}

class InputModal extends Modal {
  constructor(app, title, placeholder, onSubmit, options = {}) {
    super(app);
    this.title = title;
    this.placeholder = placeholder;
    this.onSubmit = onSubmit;
    this.submitText = options.submitText || fallbackT("common.accept");
    this.cancelText = options.cancelText || fallbackT("common.cancel");
    this.defaultValue = options.defaultValue || "";
    this.description = options.description || "";
    this.onCancel = typeof options.onCancel === "function" ? options.onCancel : null;
    this.showCancel = Boolean(options.showCancel || this.onCancel);
    this.submitted = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("arena-bridge-modal");
    contentEl.createEl("h2", { text: this.title });
    if (this.description) {
      contentEl.createEl("p", {
        text: this.description,
        cls: "arena-bridge-modal__message",
      });
    }
    const input = contentEl.createEl("input", {
      type: "text",
      placeholder: this.placeholder,
      cls: "arena-bridge-modal__input",
    });
    if (this.defaultValue) {
      input.value = this.defaultValue;
    }
    input.focus();
    input.select();
    const actionsEl = contentEl.createDiv({ cls: "arena-bridge-modal__actions" });
    let cancelButton = null;
    if (this.showCancel) {
      cancelButton = actionsEl.createEl("button", { text: this.cancelText });
      cancelButton.onclick = () => this.close();
    }
    const button = actionsEl.createEl("button", { text: this.submitText, cls: "mod-cta" });
    button.onclick = () => {
      const value = input.value.trim();
      if (value) {
        this.submitted = true;
        this.close();
        this.onSubmit(value);
      }
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") button.click();
    });
  }

  onClose() {
    this.contentEl.empty();
    if (!this.submitted && this.onCancel) {
      this.onCancel();
    }
  }
}

function foldText(text) {
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

// Folders whose path contains the query, ignoring case and accents. Folders
// whose own name starts with it come first, then the shortest paths.
function filterFolders(paths, query, limit = 20) {
  const needle = foldText(query).trim();
  return paths
    .map((path) => ({ path, text: foldText(path) }))
    .filter(({ text }) => text.includes(needle))
    .map((entry) => ({ ...entry, byName: entry.text.split("/").pop().startsWith(needle) ? 0 : 1 }))
    .sort((a, b) => a.byName - b.byName || a.path.length - b.path.length || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map(({ path }) => path);
}

class FolderSuggest extends AbstractInputSuggest {
  constructor(app, inputEl, folders) {
    super(app, inputEl);
    this.folders = folders;
  }

  getSuggestions(query) {
    return filterFolders(this.folders, query);
  }

  renderSuggestion(path, el) {
    el.setText(path);
  }

  selectSuggestion(path) {
    this.setValue(path);
    this.close();
  }
}

// Asks where to save a channel. Each known folder is one tap away, so on a
// phone the keyboard only opens to look for another one.
class FolderModal extends Modal {
  constructor(app, { title, choices, folders, onDecision, t }) {
    super(app);
    this.title = title;
    this.choices = choices;
    this.folders = folders;
    this.onDecision = onDecision;
    this.t = t;
    this.resolved = false;
  }

  resolve(path) {
    if (this.resolved) return;
    this.resolved = true;
    this.onDecision(path);
  }

  choose(path) {
    const folder = String(path || "").trim();
    if (!folder) return;
    this.resolve(folder);
    this.close();
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("arena-bridge-modal");
    contentEl.createEl("h2", { text: this.title });

    this.choices.forEach((choice, index) => {
      new Setting(contentEl)
        .setName(choice.name)
        .setDesc(choice.path)
        .addButton((button) => {
          button.setButtonText(this.t("prompts.saveHere")).onClick(() => this.choose(choice.path));
          if (index > 0) return;
          button.setCta();
          button.buttonEl.focus();
        });
    });

    let input = null;
    new Setting(contentEl)
      .setName(this.t("prompts.otherFolder"))
      .setDesc(this.t("prompts.otherFolderDesc"))
      .setClass("arena-bridge-modal__folder-search")
      .addText((text) => {
        input = text.inputEl;
        text.setPlaceholder(this.t("prompts.chooseFolderPlaceholder"));
        new FolderSuggest(this.app, input, this.folders);
        input.addEventListener("keydown", (event) => {
          // Enter on an open suggestion only fills in the field.
          if (event.key === "Enter" && !event.isComposing && !event.defaultPrevented) this.choose(input.value);
        });
      })
      .addButton((button) => {
        button.setButtonText(this.t("prompts.saveHere")).onClick(() => this.choose(input.value));
      });
  }

  onClose() {
    this.resolve(null);
    this.contentEl.empty();
  }
}

class ConfirmModal extends Modal {
  constructor(app, message, onDecision, options = {}) {
    super(app);
    this.message = message;
    this.onDecision = onDecision;
    this.t = typeof options.t === "function" ? options.t : fallbackT;
    this.title = options.title || this.t("modals.confirm.title");
    this.confirmText = options.confirmText || this.t("common.continue");
    this.cancelText = options.cancelText || this.t("common.cancel");
    this.resolved = false;
  }

  resolve(decision) {
    if (this.resolved) return;
    this.resolved = true;
    this.onDecision(Boolean(decision));
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("arena-bridge-modal");
    contentEl.createEl("h2", { text: this.title });
    contentEl.createEl("p", {
      text: this.message,
      cls: "arena-bridge-modal__message",
    });

    const actionsEl = contentEl.createDiv({ cls: "arena-bridge-modal__actions" });
    const cancelButton = actionsEl.createEl("button", { text: this.cancelText });
    const confirmButton = actionsEl.createEl("button", {
      text: this.confirmText,
      cls: "mod-cta",
    });

    cancelButton.onclick = () => this.close();
    confirmButton.onclick = () => {
      this.resolve(true);
      this.close();
    };

    this.scope.register([], "Enter", () => {
      confirmButton.click();
      return false;
    });
  }

  onClose() {
    this.resolve(false);
    this.contentEl.empty();
  }
}

class ChannelSelectModal extends Modal {
  constructor(app, channels, onSelect, options = {}) {
    super(app);
    this.channels = Array.isArray(channels) ? channels : [];
    this.onSelect = onSelect;
    this.t = typeof options.t === "function" ? options.t : fallbackT;
    this.title = options.title || this.t("modals.channelSelect.title");
    this.emptyMessage = options.emptyMessage || this.t("modals.channelSelect.emptyMessage");
    this.onManualInput = options.onManualInput || null;
    this.manualButtonText = options.manualButtonText || this.t("modals.channelSelect.manualButton");
    this.onRefresh = options.onRefresh || null;
    this.refreshButtonText = options.refreshButtonText || this.t("modals.channelSelect.refreshButton");
    this.onLoadMore = options.onLoadMore || null;
    this.hasMore = Boolean(options.hasMore);
    this.totalChannels = Number.isFinite(options.totalChannels) ? options.totalChannels : null;
    this.pageSize = Number.isInteger(options.pageSize) && options.pageSize > 0 ? options.pageSize : 12;
  }

  onOpen() {
    const { contentEl } = this;
    this.closed = false;
    contentEl.addClass("arena-bridge-modal");
    contentEl.createEl("h2", { text: this.title });
    const actionsEl = contentEl.createDiv({ cls: "arena-bridge-channel-select__actions" });
    const searchInput = contentEl.createEl("input", {
      type: "text",
      placeholder: this.t("modals.channelSelect.filterPlaceholder"),
      cls: "arena-bridge-modal__input",
    });
    let visibleCount = this.pageSize;
    let messageEl = null;
    let summaryEl = null;
    let observeSentinel = () => {};
    let maybeAutoLoadForSearch = () => {};
    let autoSearchBatches = 0;
    let continueButton = null;

    const hideContinueButton = () => {
      if (!continueButton) return;
      continueButton.remove();
      continueButton = null;
    };

    const showContinueButton = () => {
      setMessage(this.t("modals.channelSelect.searchPaused"));
      if (continueButton) return;
      continueButton = contentEl.createEl("button", {
        text: this.t("modals.channelSelect.continueSearch"),
        cls: "arena-bridge-channel-select__continue",
      });
      continueButton.onclick = () => {
        autoSearchBatches = 0;
        hideContinueButton();
        setMessage("");
        maybeAutoLoadForSearch();
      };
    };

    const setMessage = (message = "") => {
      if (!messageEl) {
        messageEl = contentEl.createDiv({ cls: "arena-bridge-channel-select__message" });
      }
      messageEl.setText(message);
    };

    const setSummary = (message = "") => {
      if (!summaryEl) {
        summaryEl = contentEl.createDiv({ cls: "arena-bridge-channel-select__summary" });
      }
      summaryEl.setText(message);
    };

    const applyChannelState = (result = {}) => {
      if (Array.isArray(result.channels)) this.channels = result.channels;
      if (typeof result.hasMore === "boolean") this.hasMore = result.hasMore;
      if (Number.isFinite(result.total)) this.totalChannels = result.total;
    };

    const getFilteredChannels = (filter = "") => {
      const normalizedFilter = filter.toLowerCase();
      return this.channels.filter((channel) =>
        (channel.title || "").toLowerCase().includes(normalizedFilter) ||
        (channel.slug || "").toLowerCase().includes(normalizedFilter)
      );
    };

    if (this.onRefresh) {
      const refreshButton = actionsEl.createEl("button", { text: this.refreshButtonText });
      refreshButton.onclick = async () => {
        refreshButton.disabled = true;
        setMessage(this.t("modals.channelSelect.updating"));
        try {
          applyChannelState(await this.onRefresh());
          visibleCount = this.pageSize;
          setMessage(this.t("modals.channelSelect.updated"));
          renderList(searchInput.value);
        } catch (error) {
          setMessage(this.t("modals.channelSelect.refreshFailed", { error: error.message }));
        } finally {
          refreshButton.disabled = false;
        }
      };
    }

    if (this.onManualInput) {
      const manualButton = actionsEl.createEl("button", { text: this.manualButtonText });
      manualButton.onclick = () => {
        this.close();
        this.onManualInput();
      };
    }
    const list = contentEl.createDiv({ cls: "arena-bridge-channel-select__list" });

    const renderList = (filter = "") => {
      list.empty();
      const isFiltering = filter.trim().length > 0;
      const filtered = getFilteredChannels(filter);
      // When searching, show every match at once. When browsing, page locally
      // and let scroll reveal more.
      const visible = isFiltering ? filtered : filtered.slice(0, visibleCount);
      const loadedLabel = Number.isFinite(this.totalChannels)
        ? this.t("modals.channelSelect.loadedCountWithTotal", { count: this.channels.length, total: this.totalChannels })
        : this.t("modals.channelSelect.loadedCount", { count: this.channels.length });
      setSummary(this.t("modals.channelSelect.loadedSummary", {
        visible: visible.length,
        filtered: filtered.length,
        loaded: loadedLabel,
      }));

      if (visible.length === 0) {
        // While more channels can still be fetched the search is not done yet.
        const stillFetching = this.hasMore && Boolean(this.onLoadMore);
        const emptyText = stillFetching
          ? this.t("modals.channelSelect.searching")
          : this.emptyMessage;
        list.createEl("p", { text: emptyText });
      }

      for (const channel of visible) {
        const item = list.createDiv({ cls: "arena-bridge-channel-select__item" });
        item.createEl("strong", { text: channel.title || channel.slug || this.t("common.unnamedChannel") });
        const count = channel.counts?.contents ?? channel.length ?? 0;
        const visibility = channel.visibility || "";
        const meta = item.createEl("span", {
          cls: "arena-bridge-channel-select__meta",
          text: visibility
            ? ` · ${count} ${this.t("common.blocks")} · ${visibility}`
            : ` · ${count} ${this.t("common.blocks")}`,
        });
        item.onclick = () => {
          this.close();
          this.onSelect(channel);
        };
      }

      observeSentinel();
    };

    let isLoading = false;
    const loadNextRemoteBatch = async () => {
      if (isLoading || this.closed || !this.onLoadMore || !this.hasMore) return;
      // The request layer enforces pacing and 429 back-off, so auto-loading
      // never bypasses rate limits.
      isLoading = true;
      const filter = searchInput.value;
      const progressLabel = Number.isFinite(this.totalChannels)
        ? `${this.channels.length}/${this.totalChannels}`
        : `${this.channels.length}`;
      setMessage(
        filter.trim()
          ? this.t("modals.channelSelect.searchingProgress", { count: progressLabel })
          : this.t("modals.channelSelect.loadingMore")
      );
      try {
        applyChannelState(await this.onLoadMore());
        // The modal may have closed while the request was in flight. Stop here
        // so we neither touch detached DOM nor chain another request.
        if (this.closed) return;
        visibleCount += this.pageSize;
        setMessage("");
        renderList(filter);
      } catch (error) {
        if (!this.closed) setMessage(this.t("modals.channelSelect.loadMoreFailed", { error: error.message }));
      } finally {
        isLoading = false;
      }
      // Continue the search chain: if the query still has no match and more
      // channels remain, fetch the next batch (no debounce — already searching).
      if (!this.closed) maybeAutoLoadForSearch();
    };

    const triggerLoadMore = async () => {
      if (isLoading || this.closed) return;
      const filter = searchInput.value;
      const isFiltering = filter.trim().length > 0;
      const filtered = getFilteredChannels(filter);
      // When browsing (no filter), reveal more already-loaded rows first.
      if (!isFiltering && filtered.length > visibleCount) {
        visibleCount += this.pageSize;
        renderList(filter);
        return;
      }
      await loadNextRemoteBatch();
    };

    // While searching, pull remote batches only until the query finds a match,
    // then stop. We fully paginate only when nothing matches yet (the sole way
    // to prove a channel is not there). This keeps requests minimal and honors
    // Are.na's "incremental, not bulk" guidance — pacing/back-off still apply.
    maybeAutoLoadForSearch = () => {
      if (isLoading || this.closed) return;
      const filter = searchInput.value.trim();
      if (filter.length < 2) return;
      if (!this.hasMore || !this.onLoadMore) return;
      if (getFilteredChannels(filter).length > 0) return; // a match is loaded → stop
      // Cap how many remote batches a single query may chain automatically —
      // Are.na asks not to paginate in a loop. The user can keep going manually.
      if (autoSearchBatches >= MAX_AUTO_SEARCH_BATCHES) {
        showContinueButton();
        return;
      }
      autoSearchBatches++;
      loadNextRemoteBatch();
    };

    // When browsing without a filter, auto-load on scroll: a sentinel at the
    // bottom of the (scrollable) list triggers the next batch as it enters view.
    this.observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        // Only auto-load when the list actually overflows — i.e. the sentinel
        // came into view because the user scrolled, not because the list is
        // short. Prevents eager loading on a non-scrolling list.
        if (list.scrollHeight <= list.clientHeight) return;
        triggerLoadMore();
      },
      { root: list, rootMargin: "120px", threshold: 0 }
    );
    observeSentinel = () => {
      this.observer.disconnect();
      const isFiltering = searchInput.value.trim().length > 0;
      const hasMoreVisible = !isFiltering && getFilteredChannels(searchInput.value).length > visibleCount;
      const canLoadRemote = this.hasMore && Boolean(this.onLoadMore);
      if (hasMoreVisible || canLoadRemote) {
        const sentinel = list.createDiv({ cls: "arena-bridge-channel-select__sentinel" });
        this.observer.observe(sentinel);
      }
    };

    renderList();
    searchInput.addEventListener("input", () => {
      visibleCount = this.pageSize;
      autoSearchBatches = 0; // new query → fresh auto-load budget
      hideContinueButton();
      renderList(searchInput.value); // instant local filter
      // Debounce the remote search so we don't fire a request per keystroke.
      if (this.searchLoadTimer) clearTimeout(this.searchLoadTimer);
      this.searchLoadTimer = setTimeout(() => maybeAutoLoadForSearch(), 350);
    });
    searchInput.focus();
  }

  onClose() {
    // Stop any in-flight/queued auto-load chain (the current HTTP request can
    // finish but will not render or trigger further requests).
    this.closed = true;
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.searchLoadTimer) {
      clearTimeout(this.searchLoadTimer);
      this.searchLoadTimer = null;
    }
    this.contentEl.empty();
  }
}

class CreateChannelModal extends Modal {
  constructor(app, onSubmit, defaultTitle = "", options = {}) {
    super(app);
    this.onSubmit = onSubmit;
    this.defaultTitle = defaultTitle;
    this.t = typeof options.t === "function" ? options.t : fallbackT;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.addClass("arena-bridge-modal");
    contentEl.createEl("h2", { text: this.t("modals.createChannel.title") });

    contentEl.createEl("label", { text: this.t("modals.createChannel.nameLabel") });
    const titleInput = contentEl.createEl("input", {
      type: "text",
      placeholder: this.t("modals.createChannel.namePlaceholder"),
      cls: "arena-bridge-modal__input",
    });
    if (this.defaultTitle) titleInput.value = this.defaultTitle;

    contentEl.createEl("label", { text: this.t("modals.createChannel.visibilityLabel") });
    const select = contentEl.createEl("select", { cls: "arena-bridge-modal__input" });
    [
      ["public", this.t("modals.createChannel.visibilityPublic")],
      ["closed", this.t("modals.createChannel.visibilityClosed")],
      ["private", this.t("modals.createChannel.visibilityPrivate")],
    ].forEach(([value, label]) => {
      const option = select.createEl("option", { text: label });
      option.value = value;
    });

    const actionsEl = contentEl.createDiv({ cls: "arena-bridge-modal__actions" });
    const button = actionsEl.createEl("button", { text: this.t("modals.createChannel.submit"), cls: "mod-cta" });
    button.onclick = () => {
      const title = titleInput.value.trim();
      if (!title) {
        titleInput.focus();
        return;
      }
      this.close();
      this.onSubmit(title, select.value);
    };
    titleInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") button.click();
    });
    titleInput.focus();
  }

  onClose() {
    this.contentEl.empty();
  }
}

module.exports = {
  filterFolders,
  FolderModal,
  InputModal,
  ConfirmModal,
  ChannelSelectModal,
  CreateChannelModal,
};
