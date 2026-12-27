"use strict";

const { SYNC_SKIP_FLAG, SYNCED_HASH_KEY } = require("./constants");

function sanitizeFilename(name) {
  return (name || "Untitled")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

function sanitizeFolderName(name) {
  return (name || "Untitled")
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

function formatDate(dateStr) {
  if (!dateStr) return "";
  return dateStr.split("T")[0];
}

function isTruthyFrontmatterValue(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value !== "string") return false;
  return ["true", "1", "yes", "si", "on"].includes(value.trim().toLowerCase());
}

function isSyncSkipped(frontmatter = {}) {
  return isTruthyFrontmatterValue(frontmatter[SYNC_SKIP_FLAG]);
}

function getArenaFrontmatter(block, channelSlug = "", existingFrontmatter = {}) {
  // Keep the note's existing channel when the caller has none, so a plain
  // "get block by ID" never wipes the channel link from an imported note.
  const channel = String(channelSlug || existingFrontmatter.channel || "").trim();
  const frontmatter = {
    blockid: block.id,
    class: block.class || block.type || "",
    title: block.title || "",
    user: block.user?.slug || "",
    created_at: formatDate(block.created_at),
    // Full timestamp (not date-only): this is what conflict detection compares
    // against the remote block's updated_at on push.
    updated_at: String(block.updated_at || ""),
  };
  if (channel) frontmatter.channel = channel;
  if (block.source?.title) frontmatter.source_title = block.source.title;
  if (block.source?.url) frontmatter.source_url = block.source.url;
  if (isSyncSkipped(existingFrontmatter)) frontmatter[SYNC_SKIP_FLAG] = true;
  return frontmatter;
}

// True when the remote block changed after the last local sync. Legacy notes
// recorded a date-only updated_at — compare those at day granularity.
function remoteChangedSinceSync(localUpdatedAt, remoteUpdatedAt) {
  const local = String(localUpdatedAt || "").trim();
  const remote = String(remoteUpdatedAt || "").trim();
  if (!local || !remote) return false;
  if (local.length === 10) return remote.slice(0, 10) !== local;
  return remote !== local;
}

// FNV-1a over the trimmed body. It only tells "same text" from "edited text",
// so a small synchronous hash is enough and works on mobile (no Node crypto).
// The "h" prefix keeps YAML from reading an all-digit hash as a number.
function hashBody(body) {
  const text = String(body || "").replace(/\r\n/g, "\n").trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return `h${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

// True when the note already holds what Are.na would write, so replacing its
// body loses nothing.
function noteBodyMatchesBlock(body, block) {
  const text = String(body || "").trim();
  if (hashBody(text) === hashBody(blockToContent(block))) return true;

  // A downloaded image/attachment is linked by its local path instead of its
  // remote URL. Rebuild the remote body with that same path before comparing.
  const asset = text.split(/\r?\n/, 1)[0].trim().match(/^!?\[\[(.+)\]\]$/);
  if (!asset || !asset[1].includes(`-${block.id}.`)) return false;
  return hashBody(text) === hashBody(blockToContent(block, {
    imageSrc: asset[1],
    attachmentUrl: asset[1],
    useObsidianLinks: true,
  }));
}

// True when replacing the note body would lose edits that were never sent.
// Notes synced before the hash existed cannot prove they are untouched, so any
// difference with the remote block counts as a local change.
function hasUnsentLocalChanges(frontmatter, body, block) {
  const syncedHash = String(frontmatter?.[SYNCED_HASH_KEY] || "");
  if (syncedHash && syncedHash === hashBody(body)) return false;
  return !noteBodyMatchesBlock(body, block);
}

// True when pushing the note would overwrite remote edits. The timestamp alone
// is not enough: updated_at has been seen moving without an edit, apparently
// when the block is connected to another channel. If the title and text are
// still the ones from the last sync, there is nothing to lose.
function hasUnseenRemoteChanges(frontmatter, block) {
  if (!remoteChangedSinceSync(frontmatter?.updated_at, block?.updated_at)) return false;
  const sameTitle = String(block.title || "") === String(frontmatter.title || "");
  const sameBody = frontmatter[SYNCED_HASH_KEY] === hashBody(blockToContent(block));
  return !(sameTitle && sameBody);
}

function stringifyFrontmatterValue(value) {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (value == null) return "\"\"";
  return JSON.stringify(String(value));
}

function frontmatterObjectToYaml(frontmatter = {}) {
  const lines = ["---"];
  for (const [key, value] of Object.entries(frontmatter)) {
    lines.push(`${key}: ${stringifyFrontmatterValue(value)}`);
  }
  lines.push("---");
  return lines.join("\n");
}

function extractText(value, { preferMarkdown = false } = {}) {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => extractText(item, { preferMarkdown }))
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof value === "object") {
    if (preferMarkdown && typeof value.markdown === "string" && value.markdown.trim()) return value.markdown;
    if (typeof value.plain === "string" && value.plain.trim()) return value.plain;
    if (typeof value.markdown === "string" && value.markdown.trim()) return value.markdown;
    if (typeof value.html === "string" && value.html.trim()) return value.html;
    if (typeof value.content === "string" && value.content.trim()) return value.content;
    if (typeof value.value === "string" && value.value.trim()) return value.value;
  }
  return "";
}

function blockToContent(block, options = {}) {
  const parts = [];
  const type = block.class || block.type || "";
  if (type === "Text" || type === "Media") {
    const text = extractText(block.content, { preferMarkdown: true });
    if (text) parts.push(text);
  } else if (type === "Link") {
    const sourceUrl = options.sourceUrl || block.source?.url;
    if (sourceUrl) parts.push(`[${block.source?.title || block.title || sourceUrl}](${sourceUrl})`);
    const description = extractText(block.description, { preferMarkdown: true });
    if (description) parts.push("\n" + description);
  } else if (type === "Image") {
    const imageSrc = options.imageSrc || block.image?.src;
    if (imageSrc) {
      if (options.useObsidianLinks) parts.push(`![[${imageSrc}]]`);
      else parts.push(`![${block.title || ""}](${imageSrc})`);
    }
    const description = extractText(block.description, { preferMarkdown: true });
    if (description) parts.push("\n" + description);
  } else if (type === "Attachment") {
    const attachmentUrl = options.attachmentUrl || block.attachment?.url;
    if (attachmentUrl) {
      if (options.useObsidianLinks) parts.push(`[[${attachmentUrl}]]`);
      else parts.push(`[${block.title || "Attachment"}](${attachmentUrl})`);
    }
    const description = extractText(block.description, { preferMarkdown: true });
    if (description) parts.push("\n" + description);
  } else {
    const content = extractText(block.content);
    const description = extractText(block.description);
    if (content) parts.push(content);
    if (description) parts.push(description);
  }
  return parts.filter(Boolean).join("\n\n");
}

function splitNoteContent(noteContent) {
  // Accept CRLF line endings: a vault synced from Windows would otherwise hide
  // its frontmatter, pushing it to Are.na as content and losing it on pull.
  const match = noteContent.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatterRaw: "", body: noteContent, hasFrontmatter: false };
  return {
    frontmatterRaw: match[1].replace(/\r\n/g, "\n"),
    body: match[2].trim(),
    hasFrontmatter: true,
  };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractFrontmatterScalar(noteContent, key) {
  const { frontmatterRaw, hasFrontmatter } = splitNoteContent(noteContent);
  if (!hasFrontmatter) return null;

  const pattern = new RegExp(`^${escapeRegex(key)}:\\s*(.+)$`, "m");
  const match = frontmatterRaw.match(pattern);
  if (!match) return null;

  const value = match[1].trim();
  if (!value) return "";
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function replaceBodyPreservingFrontmatter(noteContent, body) {
  const { frontmatterRaw, hasFrontmatter } = splitNoteContent(noteContent);
  const trimmedBody = (body || "").trim();
  if (!hasFrontmatter) return trimmedBody;
  return trimmedBody
    ? `---\n${frontmatterRaw}\n---\n\n${trimmedBody}`
    : `---\n${frontmatterRaw}\n---\n`;
}

function normalizeCodeFenceLanguage(infoString = "") {
  const normalized = String(infoString || "").trim().toLowerCase();
  if (!normalized) return "";

  const token = normalized.split(/\s+/)[0] || "";
  return token.replace(/^\{+/, "").replace(/\}+$/, "");
}

function isCodeFenceClose(line, marker, size) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return false;
  return new RegExp(`^\\${marker}{${size},}\\s*$`).test(trimmed);
}

function filterMarkdownCodeBlocks(noteContent, excludedLanguages = []) {
  const source = String(noteContent || "");
  if (!source.trim()) return { content: source, removedBlocks: 0 };

  const excluded = new Set(
    (Array.isArray(excludedLanguages) ? excludedLanguages : [])
      .map((language) => normalizeCodeFenceLanguage(language))
      .filter(Boolean)
  );
  if (excluded.size === 0) return { content: source, removedBlocks: 0 };

  const lines = source.split(/\r?\n/);
  const result = [];
  let removedBlocks = 0;
  let activeFence = null;

  for (const line of lines) {
    if (!activeFence) {
      const match = String(line).match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (!match) {
        result.push(line);
        continue;
      }

      const fence = match[1];
      const language = normalizeCodeFenceLanguage(match[2]);
      const excludedFence = language && excluded.has(language);
      activeFence = {
        marker: fence[0],
        size: fence.length,
        excluded: excludedFence,
      };
      if (excludedFence) {
        removedBlocks++;
        continue;
      }
      result.push(line);
      continue;
    }

    if (isCodeFenceClose(line, activeFence.marker, activeFence.size)) {
      const shouldKeepCloseFence = !activeFence.excluded;
      activeFence = null;
      if (shouldKeepCloseFence) result.push(line);
      continue;
    }

    if (!activeFence.excluded) result.push(line);
  }

  return { content: result.join("\n"), removedBlocks };
}

function isMarkdownCalloutStart(line) {
  return /^\s*>\s*\[![^\]]+\][+-]?\s*/i.test(String(line || ""));
}

function isMarkdownBlockquoteLine(line) {
  return /^\s*>/.test(String(line || ""));
}

function filterMarkdownCallouts(noteContent, { stripCallouts = false } = {}) {
  const source = String(noteContent || "");
  if (!source.trim() || !stripCallouts) return { content: source, removedCallouts: 0 };

  const lines = source.split(/\r?\n/);
  const result = [];
  let removedCallouts = 0;
  let insideCallout = false;

  for (const line of lines) {
    if (!insideCallout) {
      if (isMarkdownCalloutStart(line)) {
        insideCallout = true;
        removedCallouts++;
        continue;
      }
      result.push(line);
      continue;
    }

    if (isMarkdownBlockquoteLine(line)) continue;

    insideCallout = false;
    result.push(line);
  }

  return { content: result.join("\n"), removedCallouts };
}

module.exports = {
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
};
