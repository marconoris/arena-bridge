"use strict";

// In-memory stand-ins for the Obsidian API and the Are.na API. Nothing here
// touches the network, data.json or real vault notes. Paths are case-sensitive,
// as on a phone.

const Module = require("module");
const path = require("path");

class TFolder {
  constructor(folderPath) {
    this.path = folderPath;
    this.name = folderPath.split("/").pop();
    this.children = [];
  }
}

class TFile {
  constructor(filePath, parent) {
    this.parent = parent;
    this.setPath(filePath);
  }
  setPath(filePath) {
    this.path = filePath;
    this.name = filePath.split("/").pop();
    this.extension = this.name.split(".").pop();
    this.basename = this.name.slice(0, -(this.extension.length + 1));
  }
}

const notices = [];
const modals = [];
const state = { requestUrl: null, onModal: null };

class Notice {
  constructor(message) {
    this.message = message;
    notices.push(this);
  }
  setMessage(message) { this.message = message; }
  hide() { this.hidden = true; }
}

class Modal {
  constructor(app) { this.app = app; }
  open() {
    modals.push(this);
    if (!state.onModal) throw new Error(`Unexpected modal: ${this.message || this.title}`);
    state.onModal(this);
  }
  close() {}
}

// Records each setting so tests can read its description and type into it.
class Setting {
  constructor(containerEl) { containerEl.settings.push(this); }
  setName(name) { this.name = name; return this; }
  setDesc(description) { this.description = description; return this; }
  setHeading() { this.isHeading = true; return this; }
  addControl(build) {
    const control = new Proxy({ inputEl: {} }, {
      get: (target, key) => target[key] || ((value) => {
        if (key === "then") value(control);
        else target[`_${key}`] = value;
        return control;
      }),
    });
    build(control);
    this.control = control;
    return this;
  }
  addText(build) { return this.addControl(build); }
  addTextArea(build) { return this.addControl(build); }
  addToggle(build) { return this.addControl(build); }
  addDropdown(build) { return this.addControl(build); }
  addButton(build) { return this.addControl(build); }
}

// Same behaviour as Obsidian's normalizePath.
function normalizePath(value) {
  const clean = String(value)
    .replace(/([\\/])+/g, "/")
    .replace(/(^\/+|\/+$)/g, "")
    .replace(/\u00A0|\u202F/g, " ")
    .normalize("NFC");
  return clean || "/";
}

const obsidianStub = {
  Plugin: class {},
  PluginSettingTab: class {
    constructor() {
      this.containerEl = { settings: [], empty() { this.settings.length = 0; }, createEl() {} };
    }
  },
  AbstractInputSuggest: class {},
  Setting,
  Modal,
  Notice,
  TFile,
  TFolder,
  normalizePath,
  requestUrl: (options) => state.requestUrl(options),
};

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request === "obsidian" ? obsidianStub : originalLoad.call(this, request, ...rest);
};

const entry = process.env.ARENA_BRIDGE_ENTRY || "src/main.js";
const ArenaManagerPlugin = require(path.resolve(__dirname, "..", entry));

function parseScalar(raw) {
  const value = raw.trim();
  if (value.startsWith("\"")) return JSON.parse(value);
  if (value === "true" || value === "false") return value === "true";
  if (/^-?\d+(\.\d+)?(e\d+)?$/i.test(value)) return Number(value);
  return value;
}

function parseNote(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { frontmatter: null, body: content };
  const frontmatter = {};
  for (const line of match[1].split("\n")) {
    const separator = line.indexOf(":");
    if (separator > 0) frontmatter[line.slice(0, separator)] = parseScalar(line.slice(separator + 1));
  }
  return { frontmatter, body: match[2] };
}

class FakeVault {
  constructor(notes) {
    this.items = new Map([["/", new TFolder("/")]]);
    this.contents = new Map();
    this.adapter = { exists: async () => false, read: async () => "", write: async () => {} };
    for (const [notePath, content] of Object.entries(notes)) this.add(notePath, content);
  }
  folder(folderPath) {
    if (!this.items.has(folderPath)) {
      const folder = new TFolder(folderPath);
      this.items.set(folderPath, folder);
      const cut = folderPath.lastIndexOf("/");
      this.folder(cut > 0 ? folderPath.slice(0, cut) : "/").children.push(folder);
    }
    return this.items.get(folderPath);
  }
  add(notePath, content) {
    const cut = notePath.lastIndexOf("/");
    const parent = this.folder(cut > 0 ? notePath.slice(0, cut) : "/");
    const file = new TFile(notePath, parent);
    parent.children.push(file);
    this.items.set(notePath, file);
    this.contents.set(notePath, content);
    return file;
  }
  getRoot() { return this.items.get("/"); }
  getAllLoadedFiles() { return [...this.items.values()]; }
  getMarkdownFiles() { return this.getAllLoadedFiles().filter((item) => item instanceof TFile && item.extension === "md"); }
  getAbstractFileByPath(itemPath) { return this.items.get(itemPath) || null; }
  async read(file) { return this.contents.get(file.path); }
  async cachedRead(file) { return this.contents.get(file.path); }
  async modify(file, content) { this.contents.set(file.path, content); }
  async create(notePath, content) { return this.add(notePath, content); }
  async modifyBinary() {}
  async createBinary(filePath) { return this.add(filePath, "(binary)"); }
  remove(filePath) { this.items.delete(filePath); this.contents.delete(filePath); }
  async createFolder(folderPath) { return this.folder(folderPath); }
}

class FakeArena {
  constructor(blocks) {
    this.blocks = new Map(blocks.map((block) => [String(block.id), block]));
    this.requests = [];
  }
  writes() { return this.requests.filter((request) => !request.startsWith("GET")); }
  async handle({ url, method, body }) {
    const { pathname, hostname } = new URL(url);
    if (hostname !== "api.are.na") {
      this.requests.push(`GET ${url}`);
      return { status: 200, headers: { "content-type": "image/jpeg" }, arrayBuffer: new ArrayBuffer(1) };
    }
    const route = pathname.replace("/v3", "");
    this.requests.push(`${method} ${route}`);
    const reply = (status, data) => ({ status, headers: {}, text: JSON.stringify(data) });
    if (/^\/channels\/[^/]+\/contents$/.test(route)) {
      return reply(200, { data: [...this.blocks.values()], meta: { has_more_pages: false } });
    }
    if (route.startsWith("/channels/")) return reply(200, { id: 1, slug: route.split("/")[2], title: "Canal" });
    if (method === "POST" && route === "/blocks") {
      const { value, title } = JSON.parse(body);
      const block = textBlock(900 + this.blocks.size, value, { title });
      this.blocks.set(String(block.id), block);
      return reply(201, block);
    }
    const block = this.blocks.get(route.split("/")[2]);
    if (!block) return reply(404, { error: "Not found" });
    if (method === "PUT") {
      const { title, content, description } = JSON.parse(body);
      block.title = title;
      if (content !== undefined) block.content = { markdown: content };
      if (description !== undefined) block.description = { markdown: description };
      block.updated_at = "2026-12-27T12:00:00Z";
    }
    return reply(200, block);
  }
}

function textBlock(id, content, extra = {}) {
  return {
    id,
    type: "Text",
    title: `Bloque ${id}`,
    content: { markdown: content },
    user: { slug: "test" },
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...extra,
  };
}

async function createPlugin({ notes = {}, blocks = [], settings = {}, onModal = null } = {}) {
  notices.length = 0;
  modals.length = 0;
  const vault = new FakeVault(notes);
  const arena = new FakeArena(blocks);
  state.requestUrl = (options) => arena.handle(options);
  state.onModal = onModal;

  const plugin = new ArenaManagerPlugin();
  plugin.manifest = { dir: "plugin" };
  plugin.addCommand = () => {};
  plugin.addSettingTab = (tab) => { plugin.settingTab = tab; };
  plugin.registerEvent = () => {};
  plugin.saved = null;
  plugin.loadData = async () => ({
    token: "fake",
    language: "es",
    askFolderOnDownload: false,
    // DEFAULT_SETTINGS is shared by every instance: give each one its own objects.
    channelFolders: {},
    channelBrowser: {},
    responseCache: {},
    ...settings,
  });
  plugin.saveData = async (data) => { plugin.saved = JSON.parse(JSON.stringify(data)); };
  plugin.app = {
    vault,
    workspace: { on: () => ({}), getActiveFile: () => null },
    metadataCache: {
      // `uncached` simulates notes Obsidian has not indexed yet.
      uncached: new Set(),
      getFileCache(file) {
        if (this.uncached.has(file.path)) return null;
        const { frontmatter } = parseNote(vault.contents.get(file.path));
        return frontmatter ? { frontmatter } : {};
      },
      resolvedLinks: {},
      // Obsidian resolves a link by the end of the path.
      getFirstLinkpathDest(linkPath) {
        return vault.getAllLoadedFiles().find((item) => `/${item.path}`.endsWith(`/${linkPath}`)) || null;
      },
    },
    fileManager: {
      async renameFile(file, newPath) {
        if (vault.items.has(newPath)) throw new Error("Destination file already exists!");
        const content = vault.contents.get(file.path);
        vault.remove(file.path);
        file.setPath(newPath);
        vault.items.set(newPath, file);
        vault.contents.set(newPath, content);
      },
      async processFrontMatter(file, update) {
        const { frontmatter, body } = parseNote(vault.contents.get(file.path));
        const next = frontmatter || {};
        update(next);
        const yaml = Object.entries(next).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
        vault.contents.set(file.path, `---\n${yaml}\n---\n${body}`);
      },
    },
  };

  const log = console.log;
  console.log = () => {};
  await plugin.onload();
  console.log = log;
  plugin.arena.minRequestGapMs = 0;

  return {
    plugin,
    vault,
    arena,
    file: (notePath) => vault.getAbstractFileByPath(notePath),
    body: (notePath) => parseNote(vault.contents.get(notePath)).body.trim(),
    frontmatter: (notePath) => parseNote(vault.contents.get(notePath)).frontmatter,
    edit: (notePath, from, to) => vault.contents.set(notePath, vault.contents.get(notePath).replace(from, to)),
    notices: () => notices.map((notice) => notice.message),
    modals: () => modals.map((modal) => modal.message),
  };
}

function note(frontmatter, body) {
  const yaml = Object.entries(frontmatter).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n");
  return `---\n${yaml}\n---\n\n${body}`;
}

module.exports = { createPlugin, note, textBlock };
