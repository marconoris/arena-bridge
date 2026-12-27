"use strict";

const { Plugin, PluginSettingTab, Setting, Notice, TFile, TFolder, normalizePath, requestUrl } = require("obsidian");
const {
  DEFAULT_FOLDER,
  SYNC_SKIP_FLAG,
  SYNCED_HASH_KEY,
  ARENA_FRONTMATTER_KEYS,
  DEFAULT_SETTINGS,
  CHANNEL_SELECT_BATCH_SIZE,
  ARENA_PAGE_SIZE,
  ARENA_MAX_PAGES_PER_RUN,
  ARENA_MAX_ASSET_DOWNLOADS_PER_RUN,
  ARENA_RESPONSE_CACHE_LIMIT,
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ALLOWED_ATTACHMENT_EXTENSIONS,
} = require("./constants");
const { ArenaClient } = require("./arena-client");
const { FolderModal, InputModal, ConfirmModal, ChannelSelectModal, CreateChannelModal } = require("./modals");
const { SUPPORTED_LANGUAGES, LANGUAGE_PREFERENCE_AUTO, createTranslator } = require("./i18n");
const {
  sanitizeFilename,
  sanitizeFolderName,
  isSyncSkipped,
  getArenaFrontmatter,
  hashBody,
  noteBodyMatchesBlock,
  hasUnsentLocalChanges,
  hasUnseenRemoteChanges,
  frontmatterObjectToYaml,
  blockToContent,
  splitNoteContent,
  extractFrontmatterScalar,
  replaceBodyPreservingFrontmatter,
  normalizeCodeFenceLanguage,
  filterMarkdownCodeBlocks,
  filterMarkdownCallouts,
} = require("./note-utils");

function createChannelBrowserState() {
  return {
    nextPage: 1,
    totalChannels: null,
    exhausted: false,
  };
}

function getHeaderValue(headers = {}, name) {
  const target = String(name || "").toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) return String(value);
  }
  return "";
}

class ArenaManagerPlugin extends Plugin {
  async onload() {
    this.cacheDirty = false;
    this.responseCacheDirty = false;
    this.cacheTouches = {};
    this.saveSettingsTimer = null;
    await this.loadSettings();
    if (this.pendingCacheMigration) {
      // First load after the cache moved out of data.json: rewrite data.json
      // without the responseCache payload and seed the dedicated cache file.
      this.pendingCacheMigration = false;
      this.responseCacheDirty = true;
      await this.persistData();
    }
    this.arena = new ArenaClient(this.settings.token);
    this.addSettingTab(new ArenaSettingsTab(this.app, this));
    this.registerCommands();
    this.registerFolderMenu();
  }

  onunload() {
    if (this.saveSettingsTimer) {
      clearTimeout(this.saveSettingsTimer);
      this.saveSettingsTimer = null;
      this.saveSettings().catch((error) => console.error("Are.na Bridge: could not flush settings on unload:", error));
    }
  }

  applyI18n() {
    this.i18n = createTranslator(this.settings.language || LANGUAGE_PREFERENCE_AUTO);
    this.t = (key, variables = {}) => this.i18n.t(key, variables);
  }

  async loadSettings() {
    const stored = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, stored);
    // The response cache lives in its own file so data.json stays small (it is
    // rewritten on every settings change and synced by vault sync services).
    const fileCache = await this.readResponseCacheFile();
    if (fileCache) {
      this.settings.responseCache = fileCache;
    }
    this.pendingCacheMigration = !fileCache
      && stored.responseCache
      && typeof stored.responseCache === "object"
      && Object.keys(stored.responseCache).length > 0;
    // Pagination now always sends an explicit `per`. A browser state saved
    // with a different page size would skip or repeat items — restart it once.
    if (this.settings.channelBrowserPer !== ARENA_PAGE_SIZE) {
      this.settings.channelBrowserPer = ARENA_PAGE_SIZE;
      this.settings.channelBrowser = createChannelBrowserState();
    }
    if (!SUPPORTED_LANGUAGES.includes(this.settings.language) && this.settings.language !== LANGUAGE_PREFERENCE_AUTO) {
      this.settings.language = LANGUAGE_PREFERENCE_AUTO;
    }
    if (!this.settings.channelFolders || typeof this.settings.channelFolders !== "object" || Array.isArray(this.settings.channelFolders)) {
      this.settings.channelFolders = {};
    }
    if (!Array.isArray(this.settings.channelsCache)) {
      this.settings.channelsCache = [];
    }
    this.setExcludedFolders(this.settings.excludedFolders);
    this.settings.channelBrowser = Object.assign(
      createChannelBrowserState(),
      this.settings.channelBrowser || {}
    );
    if (!Number.isInteger(this.settings.channelBrowser.nextPage) || this.settings.channelBrowser.nextPage < 1) {
      this.settings.channelBrowser.nextPage = 1;
    }
    if (!Number.isFinite(this.settings.channelBrowser.totalChannels)) {
      this.settings.channelBrowser.totalChannels = null;
    }
    this.settings.channelBrowser.exhausted = Boolean(this.settings.channelBrowser.exhausted);
    if (!this.settings.responseCache || typeof this.settings.responseCache !== "object") {
      this.settings.responseCache = {};
    }
    if (typeof this.settings.publishCodeBlockFilter !== "string") {
      this.settings.publishCodeBlockFilter = "";
    }
    this.settings.publishStripCallouts = Boolean(this.settings.publishStripCallouts);
    this.applyI18n();
  }

  async saveSettings() {
    if (this.saveSettingsTimer) {
      clearTimeout(this.saveSettingsTimer);
      this.saveSettingsTimer = null;
    }
    await this.persistData();
    // Keep the existing client (and its rate-limit pacing clock) unless the
    // token actually changed.
    if (!this.arena || this.arena.token !== this.settings.token) {
      this.arena = new ArenaClient(this.settings.token);
    }
    this.applyI18n();
  }

  queueSaveSettings(delayMs = 600) {
    if (this.saveSettingsTimer) clearTimeout(this.saveSettingsTimer);
    this.saveSettingsTimer = setTimeout(() => {
      this.saveSettingsTimer = null;
      this.saveSettings().catch((error) => console.error("Are.na Bridge: could not save settings:", error));
    }, delayMs);
  }

  async persistData() {
    const { responseCache, ...persistable } = this.settings;
    await this.saveData(persistable);
    if (this.responseCacheDirty) {
      await this.writeResponseCacheFile();
      this.responseCacheDirty = false;
    }
    this.cacheDirty = false;
  }

  getResponseCacheFilePath() {
    return `${this.manifest.dir}/arena-cache.json`;
  }

  async readResponseCacheFile() {
    try {
      const adapter = this.app.vault.adapter;
      const path = this.getResponseCacheFilePath();
      if (!(await adapter.exists(path))) return null;
      const parsed = JSON.parse(await adapter.read(path));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch (error) {
      console.error("Are.na Bridge: could not read response cache file:", error);
      return null;
    }
  }

  async writeResponseCacheFile() {
    try {
      await this.app.vault.adapter.write(
        this.getResponseCacheFilePath(),
        JSON.stringify(this.getResponseCache())
      );
    } catch (error) {
      console.error("Are.na Bridge: could not write response cache file:", error);
    }
  }

  setExcludedFolders(paths) {
    const folders = (Array.isArray(paths) ? paths : [])
      .map((path) => String(path || "").trim())
      .filter(Boolean)
      .map((path) => normalizePath(path));
    this.settings.excludedFolders = [...new Set(folders)];
  }

  // Case-insensitive on purpose: "libellus" must protect "Libellus", and most
  // vaults live on case-insensitive file systems anyway.
  isPathExcluded(path) {
    if (!path) return false;
    const target = `${normalizePath(path)}/`.toLowerCase();
    return this.settings.excludedFolders.some((folder) => (
      folder === "/" || target.startsWith(`${folder}/`.toLowerCase())
    ));
  }

  // Shows the reason and returns true when the plugin must not touch this path.
  blockExcludedPath(path) {
    if (!this.isPathExcluded(path)) return false;
    new Notice(this.t("notices.excludedFolder", { path }), 8000);
    return true;
  }

  // Excluded paths that match no folder in the vault: most likely a typo, which
  // would leave the folder unprotected without any other sign.
  getMissingExcludedFolders() {
    const existing = new Set(
      this.app.vault.getAllLoadedFiles()
        .filter((file) => file instanceof TFolder)
        .map((folder) => normalizePath(folder.path).toLowerCase())
    );
    return this.settings.excludedFolders.filter((folder) => !existing.has(folder.toLowerCase()));
  }

  // Returns the path as it is already written in the vault, ignoring case.
  // Phones tell `Are.na` from `are.na` and computers usually do not: creating a
  // second folder that only differs in case makes both collide during a sync.
  resolveVaultPath(path) {
    const normalized = normalizePath(path || "");
    if (this.app.vault.getAbstractFileByPath(normalized)) return normalized;

    const fold = (name) => name.normalize("NFC").toLowerCase();
    let folder = this.app.vault.getRoot();
    const resolved = normalized.split("/").map((part) => {
      const folders = (folder?.children || []).filter((child) => child instanceof TFolder);
      folder = folders.find((child) => child.name === part)
        || folders.find((child) => fold(child.name) === fold(part));
      return folder ? folder.name : part;
    });
    return resolved.join("/");
  }

  getChannelFolderMappings() {
    if (!this.settings.channelFolders || typeof this.settings.channelFolders !== "object" || Array.isArray(this.settings.channelFolders)) {
      this.settings.channelFolders = {};
    }
    return this.settings.channelFolders;
  }

  recordChannelFolder(channelSlug, folderPath) {
    const slug = String(channelSlug || "").trim();
    const folder = folderPath ? normalizePath(folderPath) : "";
    if (!slug || !folder) return;

    const channelFolders = this.getChannelFolderMappings();
    if (channelFolders[slug] === folder) return;
    channelFolders[slug] = folder;
    this.cacheDirty = true;
  }

  forgetChannelFolder(channelSlug, folderPath = "") {
    const slug = String(channelSlug || "").trim();
    if (!slug) return;

    const channelFolders = this.getChannelFolderMappings();
    const current = channelFolders[slug];
    if (!current) return;

    const folder = folderPath ? normalizePath(folderPath) : "";
    if (folder && this.resolveVaultPath(current) !== folder) return;

    delete channelFolders[slug];
    this.cacheDirty = true;
  }

  getDefaultChannelFolder(channelSlug, channelTitle = "") {
    const folderName = sanitizeFolderName(channelTitle) || channelSlug;
    return this.resolveVaultPath(`${this.settings.folder}/${folderName}`);
  }

  trackChannelFolderCandidate(channelFolders, channelSlug, folderPath) {
    const slug = String(channelSlug || "").trim();
    const folder = folderPath ? normalizePath(folderPath) : "";
    if (!slug || !folder) return;

    let counts = channelFolders.get(slug);
    if (!counts) {
      counts = new Map();
      channelFolders.set(slug, counts);
    }
    counts.set(folder, (counts.get(folder) || 0) + 1);
  }

  // A block can be in several channels, so a few notes of a channel may live in
  // the folder of another one. A folder is the channel's own only when most of
  // its notes are.
  isMostlyFromChannel(folderPath, channelNotes) {
    const folder = this.app.vault.getAbstractFileByPath(folderPath);
    if (!(folder instanceof TFolder)) return false;
    const notes = folder.children.filter((file) => file instanceof TFile && file.extension === "md");
    return channelNotes * 2 > notes.length;
  }

  getPreferredChannelFolder(channelSlug, channelFolders) {
    const slug = String(channelSlug || "").trim();
    if (!slug || !(channelFolders instanceof Map)) return null;

    const counts = channelFolders.get(slug);
    if (!(counts instanceof Map) || counts.size === 0) return null;

    let folder = "";
    let count = 0;
    for (const [candidate, hits] of counts.entries()) {
      if (hits <= count || !this.isMostlyFromChannel(candidate, hits)) continue;
      folder = candidate;
      count = hits;
    }

    return folder ? { folder, count, counts } : null;
  }

  resolveChannelFolder(channelSlug, channelTitle = "", channelFolders = null, options = {}) {
    const slug = String(channelSlug || "").trim();
    if (!slug) return this.resolveVaultPath(this.settings.folder);

    // A mapping recorded before its folder was excluded must not be reused.
    const recorded = this.getChannelFolderMappings()[slug] || "";
    const stored = !recorded || this.isPathExcluded(recorded) ? "" : this.resolveVaultPath(recorded);
    const preferred = this.getPreferredChannelFolder(slug, channelFolders);
    const storedCount = stored && preferred?.counts ? (preferred.counts.get(stored) || 0) : 0;

    let resolved = stored || this.getDefaultChannelFolder(slug, channelTitle);
    if (preferred?.folder && (!stored || preferred.count > storedCount)) {
      resolved = preferred.folder;
    }

    if (options.record !== false) {
      this.recordChannelFolder(slug, resolved);
    }
    return resolved;
  }

  // Folders offered before importing a channel, the recommended one first: the
  // one used last time or, for a new channel, the default. A folder that only
  // happens to hold notes of the channel is offered, not recommended.
  getFolderChoices(channelSlug, channelTitle, channelFolders) {
    const defaultFolder = this.getDefaultChannelFolder(channelSlug, channelTitle);
    const suggested = this.resolveChannelFolder(channelSlug, channelTitle, channelFolders, { record: false });
    const recorded = this.getChannelFolderMappings()[channelSlug] || "";
    const usedBefore = Boolean(recorded) && this.resolveVaultPath(recorded) === suggested;

    const choices = [{ name: this.t("prompts.defaultFolder"), path: defaultFolder }];
    if (suggested !== defaultFolder && usedBefore) {
      choices.unshift({ name: this.t("prompts.lastUsedFolder"), path: suggested });
    } else if (suggested !== defaultFolder) {
      choices.push({ name: this.t("prompts.folderWithNotes"), path: suggested });
    }
    return choices.filter((choice) => !this.isPathExcluded(choice.path));
  }

  promptForFolder(choices, channelTitle) {
    const folders = this.app.vault.getAllLoadedFiles()
      .filter((file) => file instanceof TFolder && file.path !== "/" && !this.isPathExcluded(file.path))
      .map((folder) => folder.path);
    return new Promise((resolve) => {
      new FolderModal(this.app, {
        title: this.t("prompts.chooseFolderTitle", { title: channelTitle }),
        choices,
        folders,
        onDecision: resolve,
        t: this.t,
      }).open();
    });
  }

  getChannelIdentifier(channel, fallback = "") {
    const identifier = channel?.slug || channel?.id || fallback;
    return String(identifier || "").trim();
  }

  isNumericChannelIdentifier(identifier) {
    return /^\d+$/.test(String(identifier || "").trim());
  }

  findSelectableChannelByIdentifier(identifier, channels = null) {
    const target = String(identifier || "").trim();
    if (!target) return null;

    const list = Array.isArray(channels) ? channels : (Array.isArray(this.settings.channelsCache) ? this.settings.channelsCache : []);
    return list.find((channel) => this.getChannelIdentifier(channel) === target) || null;
  }

  async resolveChannelReference(identifier) {
    const target = String(identifier || "").trim();
    if (!target) return null;

    const cached = this.findSelectableChannelByIdentifier(target);
    if (cached) return cached;

    if (this.settings.username) {
      let state = await this.getSelectableChannels();
      let found = this.findSelectableChannelByIdentifier(target, state.channels);
      while (!found && state.hasMore) {
        state = await this.loadMoreSelectableChannels();
        found = this.findSelectableChannelByIdentifier(target, state.channels);
      }
      if (found) return found;
    }

    if (!this.isNumericChannelIdentifier(target)) {
      return this.getArenaJson(`/channels/${target}`);
    }

    return null;
  }

  async getSelectableChannels() {
    if (!this.settings.username) return { channels: [], total: 0, hasMore: false };
    const current = Array.isArray(this.settings.channelsCache) ? this.settings.channelsCache : [];
    const state = this.getChannelBrowserState();
    if (current.length > 0 || state.exhausted) {
      return this.buildSelectableChannelsResult(current);
    }
    return this.loadMoreSelectableChannels();
  }

  getChannelBrowserState() {
    if (!this.settings.channelBrowser || typeof this.settings.channelBrowser !== "object") {
      this.settings.channelBrowser = createChannelBrowserState();
    }

    if (!Number.isInteger(this.settings.channelBrowser.nextPage) || this.settings.channelBrowser.nextPage < 1) {
      this.settings.channelBrowser.nextPage = 1;
    }
    if (!Number.isFinite(this.settings.channelBrowser.totalChannels)) {
      this.settings.channelBrowser.totalChannels = null;
    }
    this.settings.channelBrowser.exhausted = Boolean(this.settings.channelBrowser.exhausted);
    return this.settings.channelBrowser;
  }

  buildSelectableChannelsResult(channels = null) {
    const list = Array.isArray(channels) ? channels : (Array.isArray(this.settings.channelsCache) ? this.settings.channelsCache : []);
    const state = this.getChannelBrowserState();
    const total = Number.isFinite(state.totalChannels) ? state.totalChannels : list.length;
    const hasMore = !state.exhausted && (!Number.isFinite(state.totalChannels) || list.length < state.totalChannels);
    return {
      channels: list,
      total,
      hasMore,
    };
  }

  resetChannelBrowserState(clearLocalList = true) {
    this.settings.channelBrowser = createChannelBrowserState();
    if (clearLocalList) this.settings.channelsCache = [];
    this.cacheDirty = true;
  }

  getResponseCache() {
    if (!this.settings.responseCache || typeof this.settings.responseCache !== "object") {
      this.settings.responseCache = {};
    }
    return this.settings.responseCache;
  }

  getCacheTouches() {
    if (!this.cacheTouches || typeof this.cacheTouches !== "object") {
      this.cacheTouches = {};
    }
    return this.cacheTouches;
  }

  touchCacheKey(cacheKey, timestamp = Date.now()) {
    this.getCacheTouches()[cacheKey] = timestamp;
  }

  getCacheRecency(cacheKey, entry) {
    const runtimeTouch = this.getCacheTouches()[cacheKey] || 0;
    return Math.max(entry?.updatedAt || 0, runtimeTouch);
  }

  buildCacheKey(path, params = {}) {
    const entries = Object.entries(params).filter(([, value]) => value != null);
    if (entries.length === 0) return path;
    const query = entries
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join("&");
    return `${path}?${query}`;
  }

  pruneResponseCache() {
    const cache = this.getResponseCache();
    const touches = this.getCacheTouches();
    const entries = Object.entries(cache);
    if (entries.length <= ARENA_RESPONSE_CACHE_LIMIT) return;

    entries
      .sort((left, right) => this.getCacheRecency(right[0], right[1]) - this.getCacheRecency(left[0], left[1]))
      .slice(ARENA_RESPONSE_CACHE_LIMIT)
      .forEach(([key]) => {
        delete cache[key];
        delete touches[key];
      });
  }

  async getArenaJson(path, params = {}) {
    const cache = this.getResponseCache();
    const cacheKey = this.buildCacheKey(path, params);
    const entry = cache[cacheKey];
    const response = await this.arena.getRevalidated(path, params, entry?.etag || null);

    if (response.status === 304) {
      if (!entry) {
        throw new Error(this.t("notices.missingLocalCache", { path }));
      }
      this.touchCacheKey(cacheKey);
      return entry.data;
    }

    this.touchCacheKey(cacheKey);
    cache[cacheKey] = {
      etag: response.etag,
      data: response.data,
      updatedAt: Date.now(),
    };
    this.pruneResponseCache();
    this.cacheDirty = true;
    this.responseCacheDirty = true;
    return response.data;
  }

  setArenaJsonCache(path, params = {}, data, etag = null) {
    if (data == null) return;
    const cache = this.getResponseCache();
    const cacheKey = this.buildCacheKey(path, params);
    const timestamp = Date.now();
    this.touchCacheKey(cacheKey, timestamp);
    cache[cacheKey] = {
      etag,
      data,
      updatedAt: timestamp,
    };
    this.pruneResponseCache();
    this.cacheDirty = true;
    this.responseCacheDirty = true;
  }

  invalidateArenaCache(prefixes = []) {
    if (!Array.isArray(prefixes) || prefixes.length === 0) return;
    const cache = this.getResponseCache();
    const touches = this.getCacheTouches();
    let changed = false;

    Object.keys(cache).forEach((key) => {
      if (!prefixes.some((prefix) => key.startsWith(prefix))) return;
      delete cache[key];
      delete touches[key];
      changed = true;
    });

    if (changed) {
      this.cacheDirty = true;
      this.responseCacheDirty = true;
    }
  }

  updateChannelsCacheEntry(channel) {
    if (!channel) return;
    const channelKey = this.getChannelIdentifier(channel);
    const current = Array.isArray(this.settings.channelsCache) ? this.settings.channelsCache : [];
    const next = current.filter((item) => this.getChannelIdentifier(item) !== channelKey);
    next.unshift(channel);
    this.settings.channelsCache = next;
    const state = this.getChannelBrowserState();
    if (Number.isFinite(state.totalChannels)) {
      state.totalChannels = Math.max(state.totalChannels, next.length);
    }
    state.exhausted = false;
    this.cacheDirty = true;
  }

  invalidateUserChannelCaches(clearLocalList = true) {
    if (this.settings.username) {
      this.invalidateArenaCache([
        `/users/${this.settings.username}`,
        `/users/${this.settings.username}/contents`,
      ]);
    }
    this.resetChannelBrowserState(clearLocalList);
    this.cacheDirty = true;
  }

  trackChannelMutation(channel) {
    const channelIdentifier = this.getChannelIdentifier(channel);
    if (channel?.slug) {
      this.setArenaJsonCache(`/channels/${channel.slug}`, {}, channel);
    }
    if (channelIdentifier) {
      this.invalidateArenaCache([`/channels/${channelIdentifier}/contents`]);
    }
    this.invalidateUserChannelCaches(false);
    this.updateChannelsCacheEntry(channel);
  }

  forgetDeletedChannel(channelIdentifier, folderPath = "") {
    const identifier = String(channelIdentifier || "").trim();
    if (!identifier) return;

    this.forgetChannelFolder(identifier, folderPath);
    this.invalidateArenaCache([
      `/channels/${identifier}`,
      `/channels/${identifier}/contents`,
    ]);
    if (Array.isArray(this.settings.channelsCache)) {
      this.settings.channelsCache = this.settings.channelsCache.filter((channel) => this.getChannelIdentifier(channel) !== identifier);
    }
    this.resetChannelBrowserState(true);
    this.cacheDirty = true;
  }

  isArenaNotFoundError(error) {
    return Number(error?.status || error?.payload?.code || 0) === 404;
  }

  trackBlockMutation(block, channelIdentifier = "") {
    if (block?.id != null) {
      this.setArenaJsonCache(`/blocks/${block.id}`, {}, block);
    }
    if (channelIdentifier) {
      this.invalidateArenaCache([
        `/channels/${channelIdentifier}`,
        `/channels/${channelIdentifier}/contents`,
      ]);
    }
  }

  getCacheDiagnostics() {
    const cacheKeys = Object.keys(this.getResponseCache());
    const stats = {
      total: cacheKeys.length,
      users: 0,
      channels: 0,
      blocks: 0,
      other: 0,
      localChannels: Array.isArray(this.settings.channelsCache) ? this.settings.channelsCache.length : 0,
    };

    for (const key of cacheKeys) {
      if (key.startsWith("/blocks/")) stats.blocks++;
      else if (key.startsWith("/channels/")) stats.channels++;
      else if (key.startsWith("/users/")) stats.users++;
      else stats.other++;
    }

    return stats;
  }

  async clearChannelCaches() {
    this.invalidateUserChannelCaches();
    this.invalidateArenaCache(["/channels/"]);
    await this.persistData();
  }

  async clearBlockCaches() {
    this.invalidateArenaCache(["/blocks/"]);
    await this.persistData();
  }

  async clearAllCaches() {
    this.resetChannelBrowserState(true);
    this.settings.responseCache = {};
    this.cacheTouches = {};
    this.cacheDirty = true;
    this.responseCacheDirty = true;
    await this.persistData();
  }

  async refreshSelectableChannels() {
    return this.loadMoreSelectableChannels({ reset: true });
  }

  async loadMoreSelectableChannels(options = {}) {
    if (!this.settings.username) return { channels: [], total: 0, hasMore: false };
    const { reset = false, batchSize = CHANNEL_SELECT_BATCH_SIZE } = options;
    if (reset) this.resetChannelBrowserState(true);

    const state = this.getChannelBrowserState();
    const channels = Array.isArray(this.settings.channelsCache) ? [...this.settings.channelsCache] : [];
    if (state.exhausted) return this.buildSelectableChannelsResult(channels);

    const notice = new Notice(
      channels.length > 0 ? this.t("common.loadingMoreChannels") : this.t("notices.loadingYourChannels"),
      0
    );
    try {
      const user = await this.getArenaJson(`/users/${this.settings.username}`);
      state.totalChannels = Number.isFinite(user.counts?.channels) ? user.counts.channels : null;
      if (Number.isFinite(state.totalChannels) && channels.length >= state.totalChannels) {
        state.exhausted = true;
        return this.buildSelectableChannelsResult(channels);
      }

      const seen = new Set(channels.map((channel) => this.getChannelIdentifier(channel)));
      let added = 0;
      let scannedPages = 0;

      while (added < batchSize && scannedPages < ARENA_MAX_PAGES_PER_RUN) {
        const page = state.nextPage;
        const totalLabel = Number.isFinite(state.totalChannels) ? `${channels.length}/${state.totalChannels}` : `${channels.length}`;
        notice.setMessage(this.t("notices.loadingChannelsPage", { page, total: totalLabel }));
        const data = await this.getArenaJson(`/users/${this.settings.username}/contents`, { page, per: ARENA_PAGE_SIZE });
        state.nextPage = page + 1;
        scannedPages++;
        const items = (data.data || []).filter((item) => item.type === "Channel");
        for (const channel of items) {
          const key = this.getChannelIdentifier(channel);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          channels.push(channel);
          added++;
        }

        if (Number.isFinite(state.totalChannels) && channels.length >= state.totalChannels) {
          state.exhausted = true;
          break;
        }
        if (!data.meta?.has_more_pages) {
          state.exhausted = true;
          break;
        }
      }

      this.settings.channelsCache = channels;
      if (!state.exhausted && added < batchSize) {
        new Notice(this.t("notices.partialChannelsLoaded", { count: batchSize }));
      }
      await this.persistData();
      return this.buildSelectableChannelsResult(channels);
    } finally {
      if (this.cacheDirty) await this.persistData();
      notice.hide();
    }
  }

  async buildVaultIndexes() {
    const index = new Map();
    const channelFolders = new Map();
    const uncachedFiles = [];
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (this.isPathExcluded(file.path)) continue;
      const cache = this.app.metadataCache.getFileCache(file);
      const frontmatter = cache?.frontmatter;
      if (frontmatter?.blockid != null) {
        index.set(String(frontmatter.blockid), file);
      }
      if (frontmatter?.channel && file.parent?.path) {
        this.trackChannelFolderCandidate(channelFolders, frontmatter.channel, file.parent.path);
      }
      // Only fall back to reading the raw file when the metadata cache has not
      // indexed it yet. An indexed file without arena keys is just a normal
      // note — re-reading every one of those scanned the whole vault.
      if (!cache) {
        uncachedFiles.push(file);
      }
    }

    for (const file of uncachedFiles) {
      const raw = await this.app.vault.cachedRead(file);
      const frontmatter = this.getFileFrontmatter(file, raw);
      const blockId = frontmatter.blockid;
      if (blockId != null) {
        index.set(String(blockId), file);
      }
      if (frontmatter.channel && file.parent?.path) {
        this.trackChannelFolderCandidate(channelFolders, frontmatter.channel, file.parent.path);
      }
    }

    return { blockIndex: index, channelFolders };
  }

  async buildBlockFileIndex() {
    const { blockIndex } = await this.buildVaultIndexes();
    return blockIndex;
  }

  getFileFrontmatter(file, rawContent = null) {
    const cached = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (cached) return cached;
    if (rawContent == null) return {};

    const fallback = {};
    for (const key of [...ARENA_FRONTMATTER_KEYS, SYNC_SKIP_FLAG]) {
      const value = extractFrontmatterScalar(rawContent, key);
      if (value != null) fallback[key] = value;
    }
    return fallback;
  }

  async readNoteState(file) {
    const content = await this.app.vault.read(file);
    const { body } = splitNoteContent(content);
    const frontmatter = { ...this.getFileFrontmatter(file, content) };
    // The metadata cache lags behind the file right after a sync. Change
    // detection needs these two to match the body that was just read.
    for (const key of ["updated_at", SYNCED_HASH_KEY]) {
      const value = extractFrontmatterScalar(content, key);
      if (value != null) frontmatter[key] = value;
    }
    return { content, body, frontmatter };
  }

  getPublishCodeBlockFilterLanguages() {
    return String(this.settings.publishCodeBlockFilter || "")
      .split(",")
      .map((value) => normalizeCodeFenceLanguage(value))
      .filter(Boolean);
  }

  prepareBodyForArena(body) {
    const codeBlockResult = filterMarkdownCodeBlocks(body, this.getPublishCodeBlockFilterLanguages());
    return filterMarkdownCallouts(codeBlockResult.content, {
      stripCallouts: this.settings.publishStripCallouts,
    });
  }

  noteHasPublishOnlyContent(body) {
    return this.prepareBodyForArena(body).content !== String(body || "");
  }

  // Image/Attachment/Link blocks store their editable text in `description`,
  // not `content`. Are.na silently ignores `content` for these classes.
  isDescriptionBlockClass(frontmatter) {
    const cls = String(frontmatter?.class || "").trim().toLowerCase();
    return cls === "image" || cls === "attachment" || cls === "link";
  }

  // True for URLs that point at the imported asset itself: a local/relative
  // path (no scheme) or an Are.na/CDN asset host. User-authored links to other
  // sites return false so they survive as annotation text.
  isAssetUrl(url) {
    const u = String(url || "").trim();
    if (!u) return false;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return true; // local/relative path
    try {
      const host = new URL(u).hostname.toLowerCase();
      return host.endsWith("are.na") || host.endsWith("cloudfront.net") || host.endsWith("amazonaws.com");
    } catch {
      return false;
    }
  }

  // The first line of an imported Link block: [title](source_url). Compared by
  // its ending, so brackets in the title or parentheses in the URL do not hide it.
  isBlockSourceLink(line, frontmatter) {
    const sourceUrl = String(frontmatter?.source_url || "").trim();
    if (!sourceUrl || String(frontmatter.class).trim().toLowerCase() !== "link") return false;
    const ending = `](${sourceUrl})`;
    const t = line.trim();
    return t.startsWith("[") && t.endsWith(ending) && !t.slice(0, -ending.length).includes("](");
  }

  // The imported body of a media block embeds the asset (link/embed) alongside
  // the user's annotation. Strip the asset reference wherever it sits so only
  // the annotation is pushed to `description` — and so the auto-generated link
  // is not re-interpreted by Are.na as a real link in the description.
  extractBlockAnnotation(body, frontmatter) {
    const isAssetReference = (line) => {
      const t = line.trim();
      if (!t) return false;
      if (/^!?\[\[[^\]]*\]\]$/.test(t)) return true;        // [[path]] or ![[path]]
      const img = t.match(/^!\[[^\]]*\]\(([^)]*)\)$/);       // ![alt](url) image
      if (img) return true;
      if (this.isBlockSourceLink(t, frontmatter)) return true;
      const link = t.match(/^\[[^\]]*\]\(([^)]*)\)$/);       // [text](url) link
      if (link) return this.isAssetUrl(link[1]);
      return false;
    };
    return String(body || "")
      .split(/\r?\n/)
      .filter((line) => !isAssetReference(line))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // Build the PUT payload for an existing block, routing text to `content` and
  // media annotations to `description`.
  buildBlockUpdateFields(frontmatter, body, title) {
    if (this.isDescriptionBlockClass(frontmatter)) {
      const description = this.extractBlockAnnotation(body, frontmatter);
      const fields = { title };
      // Only send a description when there is actual annotation text, so an
      // un-annotated media note never blanks an existing remote description.
      if (description) fields.description = description;
      return fields;
    }
    return { title, content: body };
  }

  // First line of an Image/Attachment note when it links to a file in the vault
  // instead of Are.na: a copy downloaded by this plugin or saved some other way.
  // Imports keep that line. A link to a missing file does not count.
  getLocalAssetLine(file, body, block) {
    const type = block?.class || block?.type || "";
    if (type !== "Image" && type !== "Attachment") return "";
    const line = String(body || "").trim().split(/\r?\n/, 1)[0].trim();
    const link = line.match(/^!?\[\[([^\]|#]+)[^\]]*\]\]$/);
    if (!link) return "";
    return this.app.metadataCache.getFirstLinkpathDest(link[1].trim(), file.path) ? line : "";
  }

  // Hash to record after a push. Whatever was left out of the push must keep
  // counting as a local change. Code blocks and callouts are already missing
  // from publishBody. In a media note only the annotation is sent, so an edited
  // link or an extra embed leaves the note without a hash.
  getPushedBodyHash(file, frontmatter, publishBody, block) {
    if (this.isDescriptionBlockClass(frontmatter)) {
      const assetLine = this.getLocalAssetLine(file, publishBody, block);
      if (!noteBodyMatchesBlock(publishBody, block, assetLine)) return "";
    }
    return hashBody(publishBody);
  }

  // Replaces a note body unless the file changed after `raw` was read, which
  // downloads and confirmation dialogs leave time for. Returns whether it wrote.
  async overwriteNoteBody(file, raw, body) {
    if (await this.app.vault.read(file) !== raw) return false;
    await this.app.vault.modify(file, replaceBodyPreservingFrontmatter(raw, body));
    return true;
  }

  formatNoteNames(files) {
    const names = files.slice(0, 5).map((file) => file.basename).join(", ");
    return files.length > 5 ? `${names}…` : names;
  }

  async getFolderLinkedChannelSlug(folder, files = null) {
    const folderPath = normalizePath(folder?.path || "");
    if (!folderPath) return "";

    const mappedSlugs = Object.entries(this.getChannelFolderMappings())
      .filter(([, path]) => path && this.resolveVaultPath(path) === folderPath)
      .map(([slug]) => String(slug || "").trim())
      .filter(Boolean);
    if (mappedSlugs.length === 1) return mappedSlugs[0];

    const noteFiles = Array.isArray(files)
      ? files
      : folder.children.filter((file) => file instanceof TFile && file.extension === "md");
    const noteSlugs = new Set();

    for (const file of noteFiles) {
      const cached = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (cached?.channel) {
        noteSlugs.add(String(cached.channel).trim());
        continue;
      }
      const raw = await this.app.vault.cachedRead(file);
      const frontmatter = this.getFileFrontmatter(file, raw);
      if (frontmatter.channel) noteSlugs.add(String(frontmatter.channel).trim());
    }

    return noteSlugs.size === 1 ? [...noteSlugs][0] : "";
  }

  getFolderLinkedChannelSlugFromCache(folder, files = null) {
    const folderPath = normalizePath(folder?.path || "");
    if (!folderPath) return "";

    const mappedSlugs = Object.entries(this.getChannelFolderMappings())
      .filter(([, path]) => path && this.resolveVaultPath(path) === folderPath)
      .map(([slug]) => String(slug || "").trim())
      .filter(Boolean);
    if (mappedSlugs.length === 1) return mappedSlugs[0];

    const noteFiles = Array.isArray(files)
      ? files
      : folder.children.filter((file) => file instanceof TFile && file.extension === "md");
    const noteSlugs = new Set();

    for (const file of noteFiles) {
      const cached = this.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!cached?.channel) continue;
      noteSlugs.add(String(cached.channel).trim());
    }

    return noteSlugs.size === 1 ? [...noteSlugs][0] : "";
  }

  createTransferState() {
    return {
      downloadedAssets: 0,
      assetLimitNoticeShown: false,
      blockedAssets: 0,
      blockedAssetTypes: [],
    };
  }

  trackBlockedAsset(transferState, contentType = "", extension = "") {
    if (!transferState) return;
    transferState.blockedAssets++;

    const typeLabel = contentType || this.t("common.noContentType");
    const extensionLabel = extension || this.t("common.noExtension");
    const label = `${typeLabel} / ${extensionLabel}`;
    if (!transferState.blockedAssetTypes.includes(label) && transferState.blockedAssetTypes.length < 5) {
      transferState.blockedAssetTypes.push(label);
    }
  }

  showBlockedAssetsNotice(transferState) {
    if (!transferState?.blockedAssets) return;

    const count = transferState.blockedAssets;
    const suffix = count === 1 ? "" : "s";
    const sample = transferState.blockedAssetTypes.length > 0
      ? this.t("notices.blockedAssetsSample", { types: transferState.blockedAssetTypes.join(", ") })
      : "";
    new Notice(
      this.t("notices.blockedAssets", { count, suffix, sample }),
      8000
    );
  }

  async confirmNextPageLoad(label, page, processed, total = Infinity) {
    if (page >= ARENA_MAX_PAGES_PER_RUN) {
      new Notice(this.t("notices.importStopped", { count: ARENA_MAX_PAGES_PER_RUN }));
      return false;
    }

    const totalLabel = Number.isFinite(total) ? `${processed}/${total}` : `${processed}`;
    return new Promise((resolve) => {
      new ConfirmModal(
        this.app,
        this.t("notices.confirmNextPage", { page, label, total: totalLabel }),
        resolve,
        {
          t: this.t,
        }
      ).open();
    });
  }

  canDownloadMoreAssets(transferState) {
    if (!transferState) return true;
    if (transferState.downloadedAssets < ARENA_MAX_ASSET_DOWNLOADS_PER_RUN) return true;

    if (!transferState.assetLimitNoticeShown) {
      transferState.assetLimitNoticeShown = true;
      new Notice(this.t("notices.assetLimitReached", { count: ARENA_MAX_ASSET_DOWNLOADS_PER_RUN }));
    }

    return false;
  }

  getAssetsFolder(targetFolder) {
    const folderName = sanitizeFolderName(this.settings.attachmentsFolderName || "_assets") || "_assets";
    return this.resolveVaultPath(`${targetFolder}/${folderName}`);
  }

  getFileExtensionFromUrl(url) {
    try {
      const parsed = new URL(url);
      const pathname = parsed.pathname || "";
      const match = pathname.match(/\.([a-zA-Z0-9]{1,10})$/);
      return match ? `.${match[1].toLowerCase()}` : "";
    } catch {
      return "";
    }
  }

  getFileExtensionFromContentType(contentType) {
    if (!contentType) return "";
    const normalized = contentType.split(";")[0].trim().toLowerCase();
    const known = {
      "image/jpeg": ".jpg",
      "image/jpg": ".jpg",
      "image/png": ".png",
      "image/gif": ".gif",
      "image/webp": ".webp",
      "application/pdf": ".pdf",
      "application/epub+zip": ".epub",
      "text/plain": ".txt",
      "text/markdown": ".md",
      "audio/mpeg": ".mp3",
      "audio/mp4": ".m4a",
      "audio/x-m4a": ".m4a",
      "audio/wav": ".wav",
      "audio/x-wav": ".wav",
      "audio/webm": ".webm",
      "audio/ogg": ".ogg",
      "video/mp4": ".mp4",
      "video/quicktime": ".mov",
      "video/webm": ".webm",
      "video/ogg": ".ogg",
    };
    return known[normalized] || "";
  }

  normalizeContentType(contentType) {
    return (contentType || "").split(";")[0].trim().toLowerCase();
  }

  isGenericBinaryContentType(contentType) {
    return contentType === "application/octet-stream" || contentType === "binary/octet-stream";
  }

  validateAssetDownload(contentType, url, extension) {
    const normalizedContentType = this.normalizeContentType(contentType);
    const normalizedExtension = (extension || "").trim().toLowerCase();
    const hasAllowedMime = normalizedContentType && ALLOWED_ATTACHMENT_MIME_TYPES.includes(normalizedContentType);
    const hasAllowedExtension = normalizedExtension && ALLOWED_ATTACHMENT_EXTENSIONS.includes(normalizedExtension);

    if (hasAllowedMime && hasAllowedExtension) {
      return;
    }

    if (!normalizedContentType || this.isGenericBinaryContentType(normalizedContentType)) {
      if (hasAllowedExtension) return;
      const error = new Error(this.t("notices.attachmentBlocked", {
        contentType: normalizedContentType || this.t("common.noContentType"),
        url,
      }));
      error.assetBlockedByPolicy = true;
      error.assetBlockedContentType = normalizedContentType || "";
      error.assetBlockedExtension = normalizedExtension;
      throw error;
    }

    const error = new Error(this.t("notices.attachmentBlockedByPolicy", { contentType: normalizedContentType, url }));
    error.assetBlockedByPolicy = true;
    error.assetBlockedContentType = normalizedContentType;
    error.assetBlockedExtension = normalizedExtension;
    throw error;
  }

  async saveBinaryAsset(path, arrayBuffer) {
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modifyBinary(existing, arrayBuffer);
      return existing;
    }
    return this.app.vault.createBinary(path, arrayBuffer);
  }

  async downloadAsset(url, targetFolder, baseName, transferState = null) {
    if (!url) return null;

    await this.arena.paceRequest();
    const response = await requestUrl({
      url,
      method: "GET",
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(this.t("notices.attachmentDownloadFailed", { status: response.status }));
    }

    const contentType = getHeaderValue(response.headers, "content-type");
    const extension =
      this.getFileExtensionFromContentType(contentType) ||
      this.getFileExtensionFromUrl(url);
    this.validateAssetDownload(contentType, url, extension);
    const filename = sanitizeFilename(baseName) + extension;
    const assetPath = normalizePath(`${targetFolder}/${filename}`);
    await this.saveBinaryAsset(assetPath, response.arrayBuffer);
    if (transferState) transferState.downloadedAssets++;
    return assetPath;
  }

  getRelativeAssetPath(notePath, assetPath) {
    const noteParts = notePath.split("/");
    const assetParts = assetPath.split("/");

    noteParts.pop();

    while (noteParts.length > 0 && assetParts.length > 0 && noteParts[0] === assetParts[0]) {
      noteParts.shift();
      assetParts.shift();
    }

    const up = noteParts.map(() => "..");
    const relativeParts = up.concat(assetParts);
    return relativeParts.length > 0 ? relativeParts.join("/") : ".";
  }

  async buildImportedBlockContent(block, targetFolder, notePath, transferState = null, assetLine = "") {
    if (assetLine || !this.settings.downloadAttachments) {
      return blockToContent(block, { assetLine });
    }

    const type = block.class || block.type || "";
    const assetsFolder = this.getAssetsFolder(targetFolder);

    try {
      if (type === "Image" && block.image?.src) {
        if (!this.canDownloadMoreAssets(transferState)) return blockToContent(block);
        await this.ensureFolder(assetsFolder);
        const assetPath = await this.downloadAsset(
          block.image.src,
          assetsFolder,
          `${block.title || this.t("common.image")}-${block.id}`,
          transferState
        );
        const imageSrc = this.getRelativeAssetPath(notePath, assetPath);
        return blockToContent(block, { imageSrc, useObsidianLinks: true });
      }

      if (type === "Attachment" && block.attachment?.url) {
        if (!this.canDownloadMoreAssets(transferState)) return blockToContent(block);
        await this.ensureFolder(assetsFolder);
        const assetPath = await this.downloadAsset(
          block.attachment.url,
          assetsFolder,
          `${block.title || this.t("common.attachment")}-${block.id}`,
          transferState
        );
        const attachmentUrl = this.getRelativeAssetPath(notePath, assetPath);
        return blockToContent(block, { attachmentUrl, useObsidianLinks: true });
      }
    } catch (error) {
      if (error?.assetBlockedByPolicy) {
        this.trackBlockedAsset(transferState, error.assetBlockedContentType, error.assetBlockedExtension);
      }
      console.error("asset download error:", error);
    }

    return blockToContent(block);
  }

  getUniqueNotePath(folder, noteTitle) {
    let attempt = 1;
    let candidate = normalizePath(`${folder}/${noteTitle}.md`);
    while (this.app.vault.getAbstractFileByPath(candidate)) {
      attempt++;
      candidate = normalizePath(`${folder}/${noteTitle} ${attempt}.md`);
    }
    return candidate;
  }

  // Renames a note whose block has a new title, but only if the file still has a
  // name taken from the block: its previous title or the generic "Block {id}".
  // A name chosen by the user is kept.
  async renameToBlockTitle(file, block, previousTitle = "") {
    const toName = (title) => sanitizeFilename(String(title)).normalize("NFC");
    // Duplicated titles get a short number at the end: "Title 2".
    const isNamedAfter = (name) => file.basename === name
      || (file.basename.startsWith(`${name} `) && /^\d{1,2}$/.test(file.basename.slice(name.length + 1)));

    if (!block?.title || isNamedAfter(toName(block.title))) return;
    const blockNames = SUPPORTED_LANGUAGES.map((language) => `${createTranslator(language).t("common.block")} ${block.id}`);
    if (previousTitle) blockNames.push(toName(previousTitle));
    if (!blockNames.some(isNamedAfter)) return;

    // Obsidian rewrites the links to a renamed note, so a rename would edit any
    // note in an excluded folder that links to this one.
    const isLinkedFromExcluded = Object.entries(this.app.metadataCache.resolvedLinks || {})
      .some(([source, targets]) => targets[file.path] && this.isPathExcluded(source));
    if (isLinkedFromExcluded) return;

    try {
      await this.app.fileManager.renameFile(file, this.getUniqueNotePath(file.parent?.path || "", toName(block.title)));
    } catch (error) {
      // The note itself is already in sync: keep the old name and carry on.
      console.error(`Are.na Bridge: could not rename ${file.path}:`, error);
    }
  }

  async mergeArenaFrontmatter(file, block, channelSlug = "", existingFrontmatter = {}, bodyHash = "") {
    const arenaFrontmatter = getArenaFrontmatter(block, channelSlug, existingFrontmatter);
    if (bodyHash) arenaFrontmatter[SYNCED_HASH_KEY] = bodyHash;
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      for (const key of ARENA_FRONTMATTER_KEYS) {
        if (Object.prototype.hasOwnProperty.call(arenaFrontmatter, key)) {
          frontmatter[key] = arenaFrontmatter[key];
        } else {
          delete frontmatter[key];
        }
      }
      if (arenaFrontmatter[SYNC_SKIP_FLAG]) frontmatter[SYNC_SKIP_FLAG] = true;
    });
  }

  async syncFolderToChannel(folder, files, channel, options = {}) {
    const { forceRepublishAll = false, notice = null } = options;
    const progressNotice = notice || new Notice(this.t("notices.uploadingNotesProgress", { uploaded: 0, total: files.length }), 0);
    const shouldHideNotice = !notice;

    try {
      const channelIdentifier = this.getChannelIdentifier(channel);
      if (folder.path && channelIdentifier) this.recordChannelFolder(channelIdentifier, folder.path);
      const channelRef = channel.id || channel.slug;
      let uploaded = 0;
      let skipped = 0;
      const remoteChanged = [];

      for (const file of files) {
        progressNotice.setMessage(this.t("notices.uploadingNotesProgress", { uploaded, total: files.length }));
        const { frontmatter, body } = await this.readNoteState(file);
        if (isSyncSkipped(frontmatter)) {
          skipped++;
          continue;
        }
        const { content: publishBody } = this.prepareBodyForArena(body);

        let block = null;
        let previousTitle = "";
        const currentChannelIdentifier = String(channelIdentifier || channelRef || "").trim();
        const noteChannelSlug = String(frontmatter.channel || "").trim();
        const canReuseRemoteBlock = !forceRepublishAll && frontmatter.blockid && (!noteChannelSlug || noteChannelSlug === currentChannelIdentifier);

        if (canReuseRemoteBlock) {
          try {
            // Same conflict guard as a single push, but a dialog per note would
            // be unusable here: leave the note out and report it at the end.
            const remote = await this.arena.getBlock(frontmatter.blockid);
            if (hasUnseenRemoteChanges(frontmatter, remote, this.getLocalAssetLine(file, body, remote))) {
              remoteChanged.push(file);
              continue;
            }
            previousTitle = remote?.title || "";
            block = await this.arena.updateBlock(
              frontmatter.blockid,
              this.buildBlockUpdateFields(frontmatter, publishBody, frontmatter.title || file.basename)
            );
          } catch (error) {
            if (!this.isArenaNotFoundError(error)) throw error;
          }
        }

        if (!block) {
          // A media block (Image/Attachment/Link) cannot be recreated from text
          // alone — the original file/URL is not re-uploaded. Skip instead of
          // creating a junk Text block on Are.na.
          if (this.isDescriptionBlockClass(frontmatter)) {
            skipped++;
            continue;
          }
          block = await this.arena.pushBlock(channelRef, publishBody, file.basename);
        }

        this.trackBlockMutation(block, channelIdentifier);
        await this.mergeArenaFrontmatter(
          file,
          block,
          channelIdentifier,
          frontmatter,
          this.getPushedBodyHash(file, frontmatter, publishBody, block)
        );
        await this.renameToBlockTitle(file, block, previousTitle);
        uploaded++;
      }

      const summary = skipped > 0
        ? this.t("notices.folderUploadSummarySkipped", {
          uploaded,
          title: channel.title,
          skipped,
          flag: SYNC_SKIP_FLAG,
        })
        : this.t("notices.folderUploadSummary", { uploaded, title: channel.title });
      new Notice(summary);
      if (remoteChanged.length > 0) {
        new Notice(this.t("notices.folderUploadRemoteChanged", {
          count: remoteChanged.length,
          notes: this.formatNoteNames(remoteChanged),
        }), 10000);
      }
    } finally {
      if (shouldHideNotice) progressNotice.hide();
    }
  }

  registerCommands() {
    this.addCommand({
      id: "get-blocks-from-channel",
      name: this.t("commands.getBlocksFromChannel"),
      callback: () => this.cmdGetBlocksFromChannel(),
    });
    this.addCommand({
      id: "browse-my-channels",
      name: this.t("commands.browseMyChannels"),
      callback: () => this.cmdBrowseMyChannels(),
    });
    this.addCommand({
      id: "create-channel",
      name: this.t("commands.createChannel"),
      callback: () => this.cmdCreateChannel(),
    });
    this.addCommand({
      id: "refresh-channels-cache",
      name: this.t("commands.refreshChannelsCache"),
      callback: () => this.cmdRefreshChannelsCache(),
    });
    this.addCommand({
      id: "sync-current-note-folder-with-channel",
      name: this.t("commands.syncCurrentNoteFolderWithChannel"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file?.parent instanceof TFolder) {
          if (!checking) this.cmdUploadFolderAsChannel(file.parent);
          return true;
        }
      },
    });
    this.addCommand({
      id: "update-current-note-folder-from-channel",
      name: this.t("commands.updateCurrentNoteFolderFromChannel"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file?.parent instanceof TFolder) {
          if (!checking) this.cmdPullFolderFromChannel(file.parent);
          return true;
        }
      },
    });
    this.addCommand({
      id: "pull-block",
      name: this.t("commands.pullBlock"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file) {
          if (!checking) this.cmdPullBlock();
          return true;
        }
      },
    });
    this.addCommand({
      id: "push-note",
      name: this.t("commands.pushNote"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file) {
          if (!checking) this.cmdPushNote();
          return true;
        }
      },
    });
    this.addCommand({
      id: "get-block-by-id",
      name: this.t("commands.getBlockById"),
      callback: () => this.cmdGetBlockById(),
    });
    this.addCommand({
      id: "open-block-in-arena",
      name: this.t("commands.openBlockInArena"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (file) {
          if (!checking) this.cmdOpenInArena();
          return true;
        }
      },
    });
  }

  registerFolderMenu() {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFolder) {
          const markdownFiles = file.children.filter((child) => child instanceof TFile && child.extension === "md");
          const linkedChannelSlug = this.getFolderLinkedChannelSlugFromCache(file, markdownFiles);

          menu.addItem((item) => {
            item
              .setTitle(this.t("commands.syncFolderWithChannel"))
              .setIcon("upload")
              .onClick(() => this.cmdUploadFolderAsChannel(file));
          });

          if (linkedChannelSlug) {
            menu.addItem((item) => {
              item
                .setTitle(this.t("commands.updateFolderFromChannel"))
                .setIcon("download")
                .onClick(() => this.cmdPullFolderFromChannel(file));
            });
          }
          return;
        }

        if (!(file instanceof TFile) || file.extension !== "md") return;

        menu.addItem((item) => {
          item
            .setTitle(this.t("commands.pullBlock"))
            .setIcon("download")
            .onClick(() => this.cmdPullBlock(file));
        });
        menu.addItem((item) => {
          item
            .setTitle(this.t("commands.pushNote"))
            .setIcon("upload")
            .onClick(() => this.cmdPushNote(file));
        });
        menu.addItem((item) => {
          item
            .setTitle(this.t("commands.openBlockInArena"))
            .setIcon("external-link")
            .onClick(() => this.cmdOpenInArena(file));
        });
      })
    );
  }

  async cmdGetBlocksFromChannel() {
    if (!this.checkSettings()) return;
    new InputModal(
      this.app,
      this.t("prompts.getBlocksFromChannelTitle"),
      this.t("prompts.getBlocksFromChannelPlaceholder"),
      async (input) => {
        const slug = this.extractSlug(input);
        await this.fetchAndSaveChannel(slug);
      },
      { submitText: this.t("common.accept") }
    ).open();
  }

  async cmdBrowseMyChannels() {
    if (!this.checkSettings()) return;
    if (!this.settings.username) {
      new Notice(this.t("notices.usernameMissing"));
      return;
    }
    try {
      const channelState = await this.getSelectableChannels();
      if (channelState.channels.length === 0) {
        new Notice(this.t("notices.noChannelsFound"));
        return;
      }
      new ChannelSelectModal(this.app, channelState.channels, async (channel) => {
        await this.fetchAndSaveChannel(this.getChannelIdentifier(channel), { channel });
      }, {
        t: this.t,
        hasMore: channelState.hasMore,
        totalChannels: channelState.total,
        onLoadMore: async () => this.loadMoreSelectableChannels(),
        onRefresh: async () => {
          this.invalidateUserChannelCaches();
          await this.persistData();
          return this.refreshSelectableChannels();
        },
      }).open();
    } catch (error) {
      console.error("getUserChannels error:", error);
      new Notice(this.t("notices.errorLoadingChannels", { error: error.message }));
    }
  }

  async cmdCreateChannel() {
    if (!this.checkSettings()) return;
    new CreateChannelModal(this.app, async (title, visibility) => {
      try {
        const channel = await this.arena.createChannel(title, visibility);
        this.trackChannelMutation(channel);
        await this.persistData();
        new Notice(this.t("notices.channelCreated", { title: channel.title }));
      } catch (error) {
        new Notice(this.t("notices.errorCreatingChannel", { error: error.message }));
      }
    }, "", { t: this.t }).open();
  }

  async cmdRefreshChannelsCache() {
    if (!this.checkSettings()) return;
    this.invalidateUserChannelCaches();
    await this.persistData();
    new Notice(this.t("notices.channelsCacheCleared"));
  }

  async cmdUploadFolderAsChannel(folder) {
    if (!this.checkSettings()) return;
    if (this.blockExcludedPath(folder.path)) return;
    const files = folder.children.filter((file) => file instanceof TFile && file.extension === "md");
    if (files.length === 0) {
      new Notice(this.t("notices.folderHasNoNotes"));
      return;
    }
    const linkedChannelIdentifier = await this.getFolderLinkedChannelSlug(folder, files);
    if (linkedChannelIdentifier) {
      try {
        let existingChannel = await this.resolveChannelReference(linkedChannelIdentifier);
        if (!existingChannel && this.isNumericChannelIdentifier(linkedChannelIdentifier)) {
          existingChannel = { id: Number(linkedChannelIdentifier), title: linkedChannelIdentifier };
        }
        if (!existingChannel) {
          throw Object.assign(new Error(`Channel ${linkedChannelIdentifier} not found`), { status: 404 });
        }
        new Notice(this.t("notices.folderAlreadyLinkedChannel", { channel: linkedChannelIdentifier }));
        await this.syncFolderToChannel(folder, files, existingChannel);
        await this.persistData();
        return;
      } catch (error) {
        if (!this.isArenaNotFoundError(error)) {
          new Notice(this.t("notices.genericError", { error: error.message }));
          return;
        }
        this.forgetDeletedChannel(linkedChannelIdentifier, folder.path);
        await this.persistData();
        new Notice(this.t("notices.folderLinkedChannelDeleted", { channel: linkedChannelIdentifier }));
      }
    }

    await this.promptChannelForFolder(folder, files, Boolean(linkedChannelIdentifier));
  }

  openCreateChannelForFolder(folder, files, forceRepublishAll = false) {
    new CreateChannelModal(this.app, async (title, visibility) => {
      const notice = new Notice(this.t("notices.creatingChannel", { title }), 0);
      try {
        const channel = await this.arena.createChannel(title, visibility);
        this.trackChannelMutation(channel);
        await this.syncFolderToChannel(folder, files, channel, {
          forceRepublishAll,
          notice,
        });
        notice.hide();
        await this.persistData();
      } catch (error) {
        notice.hide();
        new Notice(this.t("notices.genericError", { error: error.message }));
      }
    }, folder.name, { t: this.t }).open();
  }

  async promptChannelForFolder(folder, files, forceRepublishAll = false) {
    const createNew = () => this.openCreateChannelForFolder(folder, files, forceRepublishAll);

    // Without a username we cannot list the user's channels — fall back to create.
    if (!this.settings.username) {
      createNew();
      return;
    }

    let channelState;
    try {
      channelState = await this.getSelectableChannels();
    } catch (error) {
      console.error("getUserChannels error:", error);
      createNew();
      return;
    }

    if (!channelState.channels.length) {
      createNew();
      return;
    }

    new ChannelSelectModal(this.app, channelState.channels, async (channel) => {
      try {
        await this.syncFolderToChannel(folder, files, channel);
        await this.persistData();
      } catch (error) {
        new Notice(this.t("notices.genericError", { error: error.message }));
      }
    }, {
      t: this.t,
      title: this.t("modals.channelSelect.selectForFolderTitle"),
      manualButtonText: this.t("modals.channelSelect.createNewButton"),
      onManualInput: createNew,
      hasMore: channelState.hasMore,
      totalChannels: channelState.total,
      onLoadMore: async () => this.loadMoreSelectableChannels(),
      onRefresh: async () => {
        this.invalidateUserChannelCaches();
        await this.persistData();
        return this.refreshSelectableChannels();
      },
    }).open();
  }

  async cmdPullFolderFromChannel(folder) {
    if (!this.checkSettings()) return;
    if (this.blockExcludedPath(folder.path)) return;
    const files = folder.children.filter((file) => file instanceof TFile && file.extension === "md");
    const linkedChannelIdentifier = await this.getFolderLinkedChannelSlug(folder, files);
    if (!linkedChannelIdentifier) {
      new Notice(this.t("notices.folderMissingLinkedChannel"));
      return;
    }

    this.recordChannelFolder(linkedChannelIdentifier, folder.path);
    const channel = await this.resolveChannelReference(linkedChannelIdentifier);
    await this.fetchAndSaveChannel(linkedChannelIdentifier, channel ? { channel } : {});
  }

  async cmdPullBlock(file = null) {
    if (!this.checkSettings()) return;
    file = file || this.app.workspace.getActiveFile();
    if (!file) return;
    if (this.blockExcludedPath(file.path)) return;
    const { content, body, frontmatter } = await this.readNoteState(file);
    if (isSyncSkipped(frontmatter)) {
      new Notice(this.t("notices.noteMarkedSkipped", { flag: SYNC_SKIP_FLAG }));
      return;
    }
    const blockId = frontmatter.blockid;
    if (!blockId) {
      new Notice(this.t("notices.noteMissingBlockIdFrontmatter"));
      return;
    }
    if (this.noteHasPublishOnlyContent(body)) {
      new Notice(this.t("notices.pullSkippedToProtectLocalOnlyMarkdown"), 8000);
      return;
    }
    try {
      const transferState = this.createTransferState();
      const block = await this.arena.getBlock(blockId);
      const assetLine = this.getLocalAssetLine(file, body, block);
      if (hasUnsentLocalChanges(frontmatter, body, block, assetLine)) {
        const proceed = await new Promise((resolve) => {
          new ConfirmModal(
            this.app,
            this.t("notices.localNoteChanged", { id: blockId }),
            resolve,
            { t: this.t }
          ).open();
        });
        if (!proceed) {
          new Notice(this.t("notices.pullCancelled"));
          return;
        }
      }
      const newBody = await this.buildImportedBlockContent(
        block,
        file.parent?.path || this.settings.folder,
        file.path,
        transferState,
        assetLine
      );
      if (!await this.overwriteNoteBody(file, content, newBody)) {
        new Notice(this.t("notices.noteChangedDuringPull"), 8000);
        return;
      }
      await this.mergeArenaFrontmatter(file, block, frontmatter.channel || "", frontmatter, hashBody(newBody));
      await this.renameToBlockTitle(file, block, frontmatter.title);
      new Notice(this.t("notices.noteUpdatedFromBlock", { id: blockId }));
      this.showBlockedAssetsNotice(transferState);
    } catch (error) {
      new Notice(this.t("notices.genericError", { error: error.message }));
    }
  }

  async cmdPushNote(file = null) {
    if (!this.checkSettings()) return;
    file = file || this.app.workspace.getActiveFile();
    if (!file) return;
    if (this.blockExcludedPath(file.path)) return;
    const { body, frontmatter } = await this.readNoteState(file);
    if (isSyncSkipped(frontmatter)) {
      new Notice(this.t("notices.noteMarkedSkipped", { flag: SYNC_SKIP_FLAG }));
      return;
    }
    const blockId = frontmatter.blockid;
    const title = frontmatter.title || file.basename;
    const { content: publishBody } = this.prepareBodyForArena(body);
    const isMediaBlock = this.isDescriptionBlockClass(frontmatter);
    if (blockId) {
      let previousTitle = "";
      // Conflict guard: warn before overwriting a block that changed on Are.na
      // after this note's last sync. One extra GET (ETag-cached); a 404 here is
      // ignored so the update below keeps handling the recreate flow.
      try {
        const remote = await this.getArenaJson(`/blocks/${blockId}`);
        previousTitle = remote?.title || "";
        if (hasUnseenRemoteChanges(frontmatter, remote, this.getLocalAssetLine(file, body, remote))) {
          const proceed = await new Promise((resolve) => {
            new ConfirmModal(
              this.app,
              this.t("notices.remoteBlockChanged", {
                id: blockId,
                date: String(remote?.updated_at || "").slice(0, 10),
              }),
              resolve,
              { t: this.t }
            ).open();
          });
          if (!proceed) {
            new Notice(this.t("notices.pushCancelled"));
            return;
          }
        }
      } catch (error) {
        if (!this.isArenaNotFoundError(error)) {
          console.warn("Are.na Bridge: conflict pre-check failed, pushing anyway:", error);
        }
      }
      try {
        const block = await this.arena.updateBlock(blockId, this.buildBlockUpdateFields(frontmatter, publishBody, title));
        this.trackBlockMutation(block, frontmatter.channel || "");
        await this.mergeArenaFrontmatter(
          file,
          block,
          frontmatter.channel || "",
          frontmatter,
          this.getPushedBodyHash(file, frontmatter, publishBody, block)
        );
        await this.renameToBlockTitle(file, block, previousTitle);
        await this.persistData();
        new Notice(this.t("notices.blockUpdated", { id: blockId }));
      } catch (error) {
        if (this.isArenaNotFoundError(error)) {
          // The remote block is gone. Media blocks cannot be recreated from a
          // note (the original file/URL is not re-uploaded), so stop here.
          if (isMediaBlock) {
            new Notice(this.t("notices.mediaBlockCannotPush"), 8000);
            return;
          }
          if (frontmatter.channel) {
            await this.publishNoteToArena(file, frontmatter, publishBody, title, frontmatter.channel, frontmatter.channel);
            return;
          }
          await this.promptPushNoteChannel(file, { ...frontmatter, blockid: null }, publishBody, title);
          return;
        }
        new Notice(this.t("notices.genericError", { error: error.message }));
      }
    } else if (isMediaBlock) {
      new Notice(this.t("notices.mediaBlockCannotPush"), 8000);
    } else {
      await this.promptPushNoteChannel(file, frontmatter, publishBody, title);
    }
  }

  async promptPushNoteChannel(file, frontmatter, body, title) {
    const openManualInput = () => {
      new InputModal(
        this.app,
        this.t("prompts.pushToArenaTitle"),
        this.t("prompts.pushToArenaPlaceholder"),
        async (slug) => {
          await this.publishNoteToArena(file, frontmatter, body, title, slug, slug);
        },
        { submitText: this.t("common.accept") }
      ).open();
    };

    if (!this.settings.username) {
      openManualInput();
      return;
    }

    try {
      const channelState = await this.getSelectableChannels();
      if (channelState.channels.length === 0) {
        openManualInput();
        return;
      }
      new ChannelSelectModal(this.app, channelState.channels, async (channel) => {
        const channelRef = channel.id || channel.slug;
        const channelSlug = channel.slug || String(channelRef);
        await this.publishNoteToArena(file, frontmatter, body, title, channelRef, channelSlug);
      }, {
        t: this.t,
        title: this.t("prompts.selectDestinationChannel"),
        hasMore: channelState.hasMore,
        totalChannels: channelState.total,
        onLoadMore: async () => this.loadMoreSelectableChannels(),
        onManualInput: openManualInput,
        manualButtonText: this.t("prompts.manualSlugInput"),
        onRefresh: async () => {
          this.invalidateUserChannelCaches();
          await this.persistData();
          return this.refreshSelectableChannels();
        },
      }).open();
    } catch (error) {
      console.error("push-note channels error:", error);
      new Notice(this.t("notices.warningLoadingChannelList", { error: error.message }));
      openManualInput();
    }
  }

  async publishNoteToArena(file, frontmatter, body, title, channelRef, channelSlug) {
    try {
      const block = await this.arena.pushBlock(channelRef, body, title);
      this.trackBlockMutation(block, channelSlug);
      await this.mergeArenaFrontmatter(file, block, channelSlug, frontmatter, hashBody(body));
      await this.persistData();
      new Notice(this.t("notices.notePublished", { channel: channelSlug, id: block.id }));
    } catch (error) {
      new Notice(this.t("notices.genericError", { error: error.message }));
    }
  }

  async cmdGetBlockById() {
    if (!this.checkSettings()) return;
    new InputModal(
      this.app,
      this.t("prompts.getBlockByIdTitle"),
      this.t("prompts.getBlockByIdPlaceholder"),
      async (input) => {
        const id = this.extractBlockId(input);
        if (!id) {
          new Notice(this.t("notices.couldNotExtractBlockId"));
          return;
        }
        if (this.blockExcludedPath(this.settings.folder)) return;
        try {
          const block = await this.arena.getBlock(id);
          const transferState = this.createTransferState();
          const result = await this.saveBlock(block, "", null, null, transferState);
          if (!result.written && result.reason === "local_publish_only") {
            new Notice(this.t("notices.blockImportSkippedToProtectLocalOnlyMarkdown"), 8000);
            return;
          }
          if (!result.written && result.reason === "local_changes") {
            new Notice(this.t("notices.blockImportSkippedLocalChanges", { note: result.file.basename }), 8000);
            return;
          }
          new Notice(this.t("notices.blockImported", { id }));
          this.showBlockedAssetsNotice(transferState);
        } catch (error) {
          new Notice(this.t("notices.genericError", { error: error.message }));
        }
      },
      { submitText: this.t("common.accept") }
    ).open();
  }

  async cmdOpenInArena(file = null) {
    file = file || this.app.workspace.getActiveFile();
    if (!file) return;
    const { frontmatter } = await this.readNoteState(file);
    const blockId = frontmatter.blockid;
    if (!blockId) {
      new Notice(this.t("notices.noteMissingBlockId"));
      return;
    }
    // Canonical URL — building /{username}/{channel}/blocks/{id} 404s when the
    // channel belongs to someone else.
    window.open(`https://www.are.na/block/${blockId}`, "_blank");
  }

  async fetchAndSaveChannel(identifier, options = {}) {
    let channel = options.channel || null;
    let channelIdentifier = this.getChannelIdentifier(channel, identifier);
    new Notice(this.t("notices.downloadingChannel", { slug: channel?.title || channelIdentifier }));
    try {
      const transferState = this.createTransferState();
      if (!channel && !this.isNumericChannelIdentifier(channelIdentifier)) {
        channel = await this.resolveChannelReference(channelIdentifier);
      }
      channelIdentifier = this.getChannelIdentifier(channel, channelIdentifier);
      const channelTitle = channel?.title || channelIdentifier;
      const { blockIndex, channelFolders } = await this.buildVaultIndexes();
      let folder = this.resolveChannelFolder(channelIdentifier, channelTitle, channelFolders, { record: false });
      if (this.settings.askFolderOnDownload) {
        const choices = this.getFolderChoices(channelIdentifier, channelTitle, channelFolders);
        const chosen = await this.promptForFolder(choices, channelTitle);
        if (!chosen) {
          new Notice(this.t("notices.downloadCancelled", { title: channelTitle }));
          return;
        }
        folder = this.resolveVaultPath(chosen);
      }
      if (this.blockExcludedPath(folder)) return;
      await this.ensureFolder(folder);
      let saved = 0;
      let skippedByFlag = 0;
      let skippedToProtectLocalOnly = 0;
      const locallyChanged = [];
      let failed = 0;
      let page = 1;

      while (true) {
        const data = await this.getArenaJson(`/channels/${channelIdentifier}/contents`, { page, per: ARENA_PAGE_SIZE });
        const blocks = data.data || [];

        for (const block of blocks) {
          if (block.type === "Channel") continue;
          try {
            const result = await this.saveBlock(block, channelIdentifier, folder, blockIndex, transferState);
            if (result.written) saved++;
            else if (result.reason === "sync_skip") skippedByFlag++;
            else if (result.reason === "local_publish_only") skippedToProtectLocalOnly++;
            else if (result.reason === "local_changes") locallyChanged.push(result.file);
          } catch (error) {
            // A single broken block must not abort the whole channel import.
            failed++;
            console.error(`Are.na Bridge: could not import block ${block?.id}:`, error);
          }
        }

        if (!data.meta?.has_more_pages) break;
        const processed = saved + skippedByFlag + skippedToProtectLocalOnly + locallyChanged.length + failed;
        if (!await this.confirmNextPageLoad(`"${channelTitle}"`, page, processed, data.meta?.total_count)) break;
        page++;
      }

      // Record the channel→folder mapping only after the channel was fetched
      // without throwing. Recording before the loop persisted a bad mapping on
      // network/token failure (the finally block flushes cacheDirty).
      this.recordChannelFolder(channelIdentifier, folder);

      const summary = skippedByFlag > 0
        ? this.t("notices.channelImportSummarySkipped", {
          title: channelTitle,
          saved,
          skipped: skippedByFlag,
          flag: SYNC_SKIP_FLAG,
        })
        : this.t("notices.channelImportSummary", { title: channelTitle, saved });
      new Notice(summary);
      if (skippedToProtectLocalOnly > 0) {
        new Notice(this.t("notices.channelImportProtectedLocalOnlyMarkdown", { count: skippedToProtectLocalOnly }), 8000);
      }
      if (locallyChanged.length > 0) {
        new Notice(this.t("notices.channelImportProtectedLocalChanges", {
          count: locallyChanged.length,
          notes: this.formatNoteNames(locallyChanged),
        }), 10000);
      }
      if (failed > 0) {
        new Notice(this.t("notices.channelImportFailedBlocks", { count: failed }), 8000);
      }
      this.showBlockedAssetsNotice(transferState);
    } catch (error) {
      new Notice(this.t("notices.genericError", { error: error.message }));
    } finally {
      if (this.cacheDirty) await this.persistData();
    }
  }

  async saveBlock(block, channelSlug, folder = null, blockIndex = null, transferState = null) {
    const targetFolder = folder || this.resolveVaultPath(this.settings.folder);
    await this.ensureFolder(targetFolder);
    const noteTitle = sanitizeFilename(block.title || `${this.t("common.block")} ${block.id}`);
    const index = blockIndex || await this.buildBlockFileIndex();
    const blockKey = String(block.id);
    const preferredPath = normalizePath(`${targetFolder}/${noteTitle}.md`);
    let existing = index.get(blockKey) || null;

    if (!existing) {
      const preferredFile = this.app.vault.getAbstractFileByPath(preferredPath);
      if (preferredFile instanceof TFile) {
        const { frontmatter } = await this.readNoteState(preferredFile);
        if (frontmatter.blockid != null && String(frontmatter.blockid) === blockKey) {
          existing = preferredFile;
          index.set(blockKey, preferredFile);
        }
      }
    }

    if (existing instanceof TFile) {
      const { content: raw, body: localBody, frontmatter } = await this.readNoteState(existing);
      if (isSyncSkipped(frontmatter)) return { written: false, reason: "sync_skip" };
      if (this.noteHasPublishOnlyContent(localBody)) {
        return { written: false, reason: "local_publish_only" };
      }
      const assetLine = this.getLocalAssetLine(existing, localBody, block);
      if (hasUnsentLocalChanges(frontmatter, localBody, block, assetLine)) {
        return { written: false, reason: "local_changes", file: existing };
      }
      const body = await this.buildImportedBlockContent(block, targetFolder, existing.path, transferState, assetLine);
      if (!await this.overwriteNoteBody(existing, raw, body)) {
        return { written: false, reason: "local_changes", file: existing };
      }
      // A block can be in several channels. Outside the folder being imported, a
      // note belongs to another channel and keeps it.
      const noteChannel = existing.parent?.path === targetFolder
        ? channelSlug
        : frontmatter.channel || channelSlug;
      await this.mergeArenaFrontmatter(existing, block, noteChannel, frontmatter, hashBody(body));
      await this.renameToBlockTitle(existing, block, frontmatter.title);
      index.set(blockKey, existing);
      return { written: true, reason: "" };
    }

    const filename = this.app.vault.getAbstractFileByPath(preferredPath)
      ? this.getUniqueNotePath(targetFolder, noteTitle)
      : preferredPath;
    const body = await this.buildImportedBlockContent(block, targetFolder, filename, transferState);
    const frontmatterYaml = frontmatterObjectToYaml({
      ...getArenaFrontmatter(block, channelSlug),
      [SYNCED_HASH_KEY]: hashBody(body),
    });
    const noteContent = `${frontmatterYaml}\n\n${body}`;
    let createdFile;
    try {
      createdFile = await this.app.vault.create(filename, noteContent);
    } catch (error) {
      // A file may have appeared at this path between the existence check above
      // and create() (race during concurrent syncs). Retry once with a
      // guaranteed-unique path instead of aborting the whole import.
      const fallbackPath = this.getUniqueNotePath(targetFolder, noteTitle);
      if (fallbackPath === filename) throw error;
      createdFile = await this.app.vault.create(fallbackPath, noteContent);
    }
    if (channelSlug) this.recordChannelFolder(channelSlug, targetFolder);
    index.set(blockKey, createdFile);
    return { written: true, reason: "" };
  }

  async ensureFolder(path) {
    const normalized = normalizePath(path);
    if (!this.app.vault.getAbstractFileByPath(normalized)) {
      await this.app.vault.createFolder(normalized);
    }
  }

  extractSlug(input) {
    try {
      const url = new URL(input);
      const parts = url.pathname.split("/").filter(Boolean);
      return parts[parts.length - 1];
    } catch {
      return input.trim();
    }
  }

  extractBlockId(input) {
    const numMatch = input.match(/\d+/);
    return numMatch ? numMatch[0] : null;
  }

  checkSettings() {
    if (!this.settings.token) {
      new Notice(this.t("notices.configureToken"));
      return false;
    }
    return true;
  }
}

class ArenaSettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName(this.plugin.t("settings.tokenName"))
      .setDesc(this.plugin.t("settings.tokenDesc"))
      .addText((text) =>
        text
          .then(() => {
            text.inputEl.type = "password";
            text.inputEl.autocomplete = "off";
            text.inputEl.spellcheck = false;
          })
          .setPlaceholder(this.plugin.t("settings.tokenPlaceholder"))
          .setValue(this.plugin.settings.token)
          .onChange((value) => {
            this.plugin.settings.token = value.trim();
            this.plugin.queueSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.usernameName"))
      .setDesc(this.plugin.t("settings.usernameDesc"))
      .addText((text) =>
        text
          .setPlaceholder(this.plugin.t("settings.usernamePlaceholder"))
          .setValue(this.plugin.settings.username)
          .onChange((value) => {
            this.plugin.settings.username = value.trim();
            this.plugin.queueSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.testConnectionName"))
      .setDesc(this.plugin.t("settings.testConnectionDesc"))
      .addButton((button) =>
        button
          .setButtonText(this.plugin.t("settings.testConnectionButton"))
          .onClick(async () => {
            if (!this.plugin.settings.token) {
              new Notice(this.plugin.t("notices.configureToken"));
              return;
            }
            if (!this.plugin.settings.username) {
              new Notice(this.plugin.t("notices.usernameMissing"));
              return;
            }
            button.setDisabled(true);
            try {
              // Flush any debounced edit so the test uses the token on screen.
              await this.plugin.saveSettings();
              const result = await this.plugin.arena.testConnection(this.plugin.settings.username);
              new Notice(this.plugin.t("notices.connectionOk", {
                user: result.user?.slug || result.user?.username || this.plugin.settings.username,
                tier: result.tier || "?",
                limit: result.limit || "?",
              }), 8000);
            } catch (error) {
              new Notice(this.plugin.t("notices.connectionFailed", { error: error.message }), 8000);
            } finally {
              button.setDisabled(false);
            }
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.languageName"))
      .setDesc(this.plugin.t("settings.languageDesc"))
      .addDropdown((dropdown) =>
        dropdown
          .addOption(LANGUAGE_PREFERENCE_AUTO, this.plugin.t("settings.languageAuto"))
          .addOption("en", this.plugin.t("settings.languageEnglish"))
          .addOption("es", this.plugin.t("settings.languageSpanish"))
          .setValue(this.plugin.settings.language || LANGUAGE_PREFERENCE_AUTO)
          .onChange(async (value) => {
            this.plugin.settings.language = value;
            await this.plugin.saveSettings();
            this.display();
            new Notice(this.plugin.t("notices.languageChanged"));
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.folderName"))
      .setDesc(this.plugin.t("settings.folderDesc"))
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_FOLDER)
          .setValue(this.plugin.settings.folder)
          .onChange((value) => {
            this.plugin.settings.folder = value.trim() || DEFAULT_FOLDER;
            this.plugin.queueSaveSettings();
          })
      );

    const describeExcludedFolders = () => {
      const missing = this.plugin.getMissingExcludedFolders();
      const description = this.plugin.t("settings.excludedFoldersDesc");
      return missing.length > 0
        ? `${description} ${this.plugin.t("settings.excludedFoldersMissing", { folders: missing.join(", ") })}`
        : description;
    };
    const excludedFoldersSetting = new Setting(containerEl)
      .setName(this.plugin.t("settings.excludedFoldersName"))
      .setDesc(describeExcludedFolders())
      .addTextArea((text) =>
        text
          .setPlaceholder(this.plugin.t("settings.excludedFoldersPlaceholder"))
          .setValue(this.plugin.settings.excludedFolders.join("\n"))
          .onChange((value) => {
            this.plugin.setExcludedFolders(value.split("\n"));
            excludedFoldersSetting.setDesc(describeExcludedFolders());
            this.plugin.queueSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.askFolderOnDownloadName"))
      .setDesc(this.plugin.t("settings.askFolderOnDownloadDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.askFolderOnDownload !== false)
          .onChange(async (value) => {
            this.plugin.settings.askFolderOnDownload = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.downloadAttachmentsName"))
      .setDesc(this.plugin.t("settings.downloadAttachmentsDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.downloadAttachments)
          .onChange(async (value) => {
            this.plugin.settings.downloadAttachments = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.attachmentsFolderName"))
      .setDesc(this.plugin.t("settings.attachmentsFolderDesc"))
      .addText((text) =>
        text
          .setPlaceholder("_assets")
          .setValue(this.plugin.settings.attachmentsFolderName || "_assets")
          .onChange((value) => {
            this.plugin.settings.attachmentsFolderName = sanitizeFolderName(value.trim()) || "_assets";
            this.plugin.queueSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.publishCodeBlockFilterName"))
      .setDesc(this.plugin.t("settings.publishCodeBlockFilterDesc"))
      .addText((text) =>
        text
          .setPlaceholder("dataview, mermaid")
          .setValue(this.plugin.settings.publishCodeBlockFilter || "")
          .onChange((value) => {
            this.plugin.settings.publishCodeBlockFilter = value
              .split(",")
              .map((part) => normalizeCodeFenceLanguage(part))
              .filter(Boolean)
              .join(", ");
            this.plugin.queueSaveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settings.publishStripCalloutsName"))
      .setDesc(this.plugin.t("settings.publishStripCalloutsDesc"))
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.publishStripCallouts)
          .onChange(async (value) => {
            this.plugin.settings.publishStripCallouts = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName(this.plugin.t("settings.cacheDiagnosticsTitle")).setHeading();
    const diagnostics = this.plugin.getCacheDiagnostics();
    const summary = this.plugin.t("settings.cacheStatusSummary", diagnostics);

    new Setting(containerEl)
      .setName(this.plugin.t("settings.cacheStatusName"))
      .setDesc(summary)
      .addButton((button) =>
        button
          .setButtonText(this.plugin.t("settings.clearChannelsButton"))
          .onClick(async () => {
            await this.plugin.clearChannelCaches();
            new Notice(this.plugin.t("notices.channelCacheCleared"));
            this.display();
          })
      )
      .addButton((button) =>
        button
          .setButtonText(this.plugin.t("settings.clearBlocksButton"))
          .onClick(async () => {
            await this.plugin.clearBlockCaches();
            new Notice(this.plugin.t("notices.blockCacheCleared"));
            this.display();
          })
      )
      .addButton((button) =>
        button
          .setWarning()
          .setButtonText(this.plugin.t("settings.clearAllButton"))
          .onClick(async () => {
            await this.plugin.clearAllCaches();
            new Notice(this.plugin.t("notices.allCacheCleared"));
            this.display();
          })
      );
  }
}

module.exports = ArenaManagerPlugin;
