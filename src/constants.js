"use strict";

const ARENA_API = "https://api.are.na/v3";
const DEFAULT_FOLDER = "arena";
const SYNC_SKIP_FLAG = "arena_skip_sync";
// Hash of the note body as it was at the last pull or push. A note whose body no
// longer matches it has local changes that were never sent.
const SYNCED_HASH_KEY = "arena_synced_hash";
const ARENA_PAGE_SIZE = 50;
const CHANNEL_SELECT_BATCH_SIZE = 12;
// Conservative default (Free tier is 120 req/min → 500ms with zero headroom).
// ArenaClient adapts this from X-RateLimit-Limit after the first response.
const ARENA_REQUEST_DELAY_MS = 600;
// Automatic remote batches a channel search may chain before pausing and
// asking the user to continue (Are.na asks not to paginate in a loop).
const MAX_AUTO_SEARCH_BATCHES = 3;
const ARENA_MAX_PAGES_PER_RUN = 10;
const ARENA_MAX_ASSET_DOWNLOADS_PER_RUN = 20;
const ARENA_RESPONSE_CACHE_LIMIT = 25;
const ALLOWED_ATTACHMENT_MIME_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/pdf",
  "application/epub+zip",
  "text/plain",
  "text/markdown",
  "audio/mpeg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
  "audio/ogg",
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/ogg",
];
const ALLOWED_ATTACHMENT_EXTENSIONS = [
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".pdf",
  ".epub",
  ".txt",
  ".md",
  ".mp3",
  ".m4a",
  ".wav",
  ".webm",
  ".ogg",
  ".mp4",
  ".mov",
];
const ARENA_FRONTMATTER_KEYS = [
  "blockid",
  "class",
  "title",
  "user",
  "channel",
  "source_title",
  "source_url",
  "created_at",
  "updated_at",
  SYNCED_HASH_KEY,
];

const DEFAULT_SETTINGS = {
  language: "auto",
  token: "",
  username: "",
  folder: DEFAULT_FOLDER,
  excludedFolders: [],
  channelFolders: {},
  askFolderOnDownload: true,
  downloadAttachments: false,
  attachmentsFolderName: "_assets",
  publishCodeBlockFilter: "",
  publishStripCallouts: false,
  channelsCache: [],
  channelBrowser: {
    nextPage: 1,
    totalChannels: null,
    exhausted: false,
  },
  channelBrowserPer: null,
  responseCache: {},
};

module.exports = {
  ARENA_API,
  DEFAULT_FOLDER,
  SYNC_SKIP_FLAG,
  SYNCED_HASH_KEY,
  ARENA_PAGE_SIZE,
  CHANNEL_SELECT_BATCH_SIZE,
  ARENA_REQUEST_DELAY_MS,
  MAX_AUTO_SEARCH_BATCHES,
  ARENA_MAX_PAGES_PER_RUN,
  ARENA_MAX_ASSET_DOWNLOADS_PER_RUN,
  ARENA_RESPONSE_CACHE_LIMIT,
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ALLOWED_ATTACHMENT_EXTENSIONS,
  ARENA_FRONTMATTER_KEYS,
  DEFAULT_SETTINGS,
};
