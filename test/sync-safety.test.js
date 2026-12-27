"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlugin, note, textBlock } = require("./obsidian-stub");

const accept = (modal) => modal.resolve(true);
const decline = (modal) => modal.resolve(false);
const has = (messages, pattern) => messages.some((message) => pattern.test(message));

// ---------------------------------------------------------------- 1. Excluded folders

test("import does not match or modify notes in an excluded folder", async () => {
  const post = note({ blockid: 1, channel: "canal" }, "Texto publicado en la web.");
  const env = await createPlugin({
    notes: { "Libellus/_posts/entrada.md": post },
    blocks: [textBlock(1, "Texto de Are.na")],
    settings: { excludedFolders: ["Libellus"] },
  });
  await env.plugin.fetchAndSaveChannel("canal");

  assert.equal(env.vault.contents.get("Libellus/_posts/entrada.md"), post);
  assert.equal(env.body("arena/Canal/Bloque 1.md"), "Texto de Are.na");
});

test("excluded notes are not candidates for the channel folder, indexed or not", async () => {
  const notes = {
    "Libellus/a.md": note({ blockid: 1, channel: "canal" }, "a"),
    "Libellus/b.md": note({ blockid: 2, channel: "canal" }, "b"),
    "Notas/c.md": note({ blockid: 3, channel: "canal" }, "c"),
  };
  const env = await createPlugin({ notes, settings: { excludedFolders: ["Libellus"] } });
  env.plugin.app.metadataCache.uncached.add("Libellus/b.md");

  const { blockIndex, channelFolders } = await env.plugin.buildVaultIndexes();
  assert.deepEqual([...blockIndex.keys()], ["3"]);
  assert.deepEqual([...channelFolders.get("canal").keys()], ["Notas"]);
});

test("a channel mapping recorded inside an excluded folder is not reused", async () => {
  const env = await createPlugin({
    notes: { "Libellus/_posts/x.md": "x" },
    blocks: [textBlock(1, "Hola")],
    settings: { excludedFolders: ["Libellus"], channelFolders: { canal: "Libellus/_posts" } },
  });
  await env.plugin.fetchAndSaveChannel("canal");
  assert.ok(env.file("arena/Canal/Bloque 1.md"));
  assert.equal(env.plugin.settings.channelFolders.canal, "arena/Canal");
});

test("pull, push, folder sync and folder update are refused in an excluded folder", async () => {
  const content = note({ blockid: 1, channel: "canal" }, "Local");
  const env = await createPlugin({
    notes: { "Libellus/_posts/a.md": content },
    blocks: [textBlock(1, "Remoto")],
    settings: { excludedFolders: ["Libellus"] },
  });
  const file = env.file("Libellus/_posts/a.md");
  for (const run of [
    () => env.plugin.cmdPullBlock(file),
    () => env.plugin.cmdPushNote(file),
    () => env.plugin.cmdUploadFolderAsChannel(file.parent),
    () => env.plugin.cmdPullFolderFromChannel(file.parent),
  ]) {
    const before = env.notices().length;
    await run();
    assert.match(env.notices().slice(before).join("\n"), /carpeta excluida/);
  }
  assert.equal(env.vault.contents.get(file.path), content);
  assert.deepEqual(env.arena.requests, []);
});

test("importing a channel into an excluded folder is refused", async () => {
  const env = await createPlugin({
    notes: { "Libellus/x.md": "x" },
    blocks: [textBlock(1, "Hola")],
    settings: { excludedFolders: ["Libellus"], folder: "Libellus/arena" },
  });
  await env.plugin.fetchAndSaveChannel("canal");
  assert.ok(has(env.notices(), /carpeta excluida/));
  assert.equal(env.vault.getMarkdownFiles().length, 1);
});

test("excluded paths match whole folder names, ignoring case, slashes and Unicode form", async () => {
  const env = await createPlugin({
    notes: { "Libellus/x.md": "x" },
    settings: { excludedFolders: [" /libellus/ ", "", "Difusio\u0301n", "Libelus"] },
  });
  assert.equal(env.plugin.isPathExcluded("Libellus/_posts/a.md"), true);
  assert.equal(env.plugin.isPathExcluded("Libellus"), true);
  assert.equal(env.plugin.isPathExcluded("Difusi\u00f3n/a.md"), true);
  assert.equal(env.plugin.isPathExcluded("Libellus 2/a.md"), false);
  assert.equal(env.plugin.isPathExcluded("Notas/Libellus.md"), false);
  assert.deepEqual(env.plugin.getMissingExcludedFolders(), ["Difusi\u00f3n", "Libelus"]);
});

test("the settings panel stores one excluded folder per line and flags unknown ones", async () => {
  const env = await createPlugin({ notes: { "Libellus/x.md": "x" } });
  env.plugin.settingTab.display();
  const setting = env.plugin.settingTab.containerEl.settings.find((item) => item.name === "Carpetas excluidas");
  assert.doesNotMatch(setting.description, /No existe/);

  setting.control._onChange("Libellus/\n\nLibelus\n");
  assert.deepEqual(env.plugin.settings.excludedFolders, ["Libellus", "Libelus"]);
  assert.match(setting.description, /No existe en el vault: Libelus\./);
  await env.plugin.saveSettings();
  assert.deepEqual(env.plugin.saved.excludedFolders, ["Libellus", "Libelus"]);
});

// ---------------------------------------------------------------- 2. Local changes

async function importedChannel(blocks, options = {}) {
  const env = await createPlugin({ blocks, ...options });
  await env.plugin.fetchAndSaveChannel("canal");
  return env;
}

test("re-import updates untouched notes and leaves edited ones alone", async () => {
  const env = await importedChannel([textBlock(1, "Uno"), textBlock(2, "Dos")]);
  env.edit("arena/Canal/Bloque 2.md", "Dos", "Dos, corregido en local");
  env.arena.blocks.get("1").content.markdown = "Uno remoto";
  env.arena.blocks.get("2").content.markdown = "Dos remoto";
  await env.plugin.fetchAndSaveChannel("canal");

  assert.equal(env.body("arena/Canal/Bloque 1.md"), "Uno remoto");
  assert.equal(env.body("arena/Canal/Bloque 2.md"), "Dos, corregido en local");
  assert.ok(has(env.notices(), /1 bloques importados/));
  assert.ok(has(env.notices(), /^1 nota\(s\) sin sobrescribir.*Bloque 2/));
});

test("editing other frontmatter keys is not a local change", async () => {
  const env = await importedChannel([textBlock(1, "Uno")]);
  env.edit("arena/Canal/Bloque 1.md", "---\n", "---\ntopics: \"arte\"\n");
  env.arena.blocks.get("1").content.markdown = "Uno remoto";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.body("arena/Canal/Bloque 1.md"), "Uno remoto");
  assert.equal(env.frontmatter("arena/Canal/Bloque 1.md").topics, "arte");
});

test("a note without hash is overwritten only when it already matches the block", async () => {
  const env = await createPlugin({
    notes: {
      "arena/igual.md": note({ blockid: 1, channel: "canal" }, "Mismo texto"),
      "arena/distinta.md": note({ blockid: 2, channel: "canal" }, "Texto propio"),
    },
    blocks: [textBlock(1, "Mismo texto"), textBlock(2, "Texto de Are.na")],
  });
  await env.plugin.fetchAndSaveChannel("canal");
  assert.match(env.frontmatter("arena/igual.md").arena_synced_hash, /^h[0-9a-f]{8}$/);
  assert.equal(env.body("arena/distinta.md"), "Texto propio");
  assert.equal(env.frontmatter("arena/distinta.md").arena_synced_hash, undefined);
});

test("a note without hash whose image was downloaded still matches its block", async () => {
  const image = {
    id: 7, type: "Image", title: "Foto", image: { src: "https://cdn.example/foto.jpg" },
    description: { markdown: "Pie" }, updated_at: "2026-01-01T00:00:00Z",
  };
  const env = await importedChannel([image], { settings: { downloadAttachments: true } });
  const path = "arena/Canal/Foto.md";
  assert.match(env.body(path), /^!\[\[_assets\/Foto-7\.jpg\]\]/);
  env.edit(path, /arena_synced_hash: .*\n/, "");
  await env.plugin.fetchAndSaveChannel("canal");
  assert.ok(env.frontmatter(path).arena_synced_hash);
  assert.ok(!has(env.notices(), /sin sobrescribir/));
});

test("a note edited while its attachment downloads is not overwritten", async () => {
  const image = {
    id: 7, type: "Image", title: "Foto", image: { src: "https://cdn.example/foto.jpg" },
    updated_at: "2026-01-01T00:00:00Z",
  };
  const env = await importedChannel([image]);
  env.plugin.settings.downloadAttachments = true;
  const path = "arena/Canal/Foto.md";
  env.plugin.downloadAsset = async () => {
    env.vault.contents.set(path, `${env.vault.contents.get(path)}\n\nEscrito durante la descarga`);
    return "arena/Canal/_assets/Foto-7.jpg";
  };
  await env.plugin.fetchAndSaveChannel("canal");
  assert.match(env.body(path), /Escrito durante la descarga/);
  assert.ok(has(env.notices(), /^1 nota\(s\) sin sobrescribir/));
});

test("pull asks before replacing local changes, and only then", async () => {
  const path = "arena/Canal/Bloque 1.md";
  const env = await importedChannel([textBlock(1, "Uno")], { onModal: decline });
  await env.plugin.cmdPullBlock(env.file(path));
  assert.equal(env.modals().length, 0);

  env.edit(path, "Uno", "Uno local");
  env.arena.blocks.get("1").content.markdown = "Uno remoto";
  await env.plugin.cmdPullBlock(env.file(path));
  assert.match(env.modals()[0], /cambios no enviados/);
  assert.equal(env.body(path), "Uno local");
  assert.ok(has(env.notices(), /Pull cancelado/));
});

test("an accepted pull replaces the note and leaves it in sync", async () => {
  const path = "arena/Canal/Bloque 1.md";
  const env = await importedChannel([textBlock(1, "Uno")], { onModal: accept });
  env.edit(path, "Uno", "Uno local");
  env.arena.blocks.get("1").content.markdown = "Uno remoto";
  await env.plugin.cmdPullBlock(env.file(path));
  assert.equal(env.body(path), "Uno remoto");
  await env.plugin.cmdPullBlock(env.file(path));
  assert.equal(env.modals().length, 1);
});

test("get block by ID does not overwrite a locally edited note", async () => {
  const path = "arena/Canal/Bloque 1.md";
  const env = await importedChannel([textBlock(1, "Uno")], { onModal: (modal) => modal.onSubmit("1") });
  env.edit(path, "Uno", "Uno local");
  await env.plugin.cmdGetBlockById();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(env.body(path), "Uno local");
  assert.ok(has(env.notices(), /«Bloque 1» no se ha sobrescrito/));
});

test("a pushed note counts as in sync afterwards", async () => {
  const path = "arena/Canal/Bloque 1.md";
  const env = await importedChannel([textBlock(1, "Uno")]);
  env.edit(path, "Uno", "Uno local");
  await env.plugin.cmdPushNote(env.file(path));
  assert.equal(env.arena.blocks.get("1").content.markdown, "Uno local");
  env.arena.blocks.get("1").content.markdown = "Uno remoto";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.body(path), "Uno remoto");
});

test("content left out of a push stays protected after the filter is turned off", async () => {
  const path = "arena/Canal/Bloque 1.md";
  const env = await importedChannel([textBlock(1, "Uno")], { settings: { publishStripCallouts: true } });
  env.edit(path, "Uno", "Uno\n\n> [!note] Solo local\n> Privado");
  await env.plugin.cmdPushNote(env.file(path));
  assert.doesNotMatch(env.arena.blocks.get("1").content.markdown, /Privado/);
  env.plugin.settings.publishStripCallouts = false;
  await env.plugin.fetchAndSaveChannel("canal");
  assert.match(env.body(path), /Privado/);
});

test("an embed added to a media note is not sent, so it stays protected", async () => {
  const image = {
    id: 7, type: "Image", title: "Foto", image: { src: "https://cdn.example/foto.jpg" },
    description: { markdown: "Pie" }, updated_at: "2026-01-01T00:00:00Z",
  };
  const path = "arena/Canal/Foto.md";
  const env = await importedChannel([image]);
  env.edit(path, "Pie", "Pie nuevo\n\n![[otra.jpg]]");
  await env.plugin.cmdPushNote(env.file(path));
  assert.equal(env.arena.blocks.get("7").description.markdown, "Pie nuevo");
  await env.plugin.fetchAndSaveChannel("canal");
  assert.match(env.body(path), /otra\.jpg/);
});

// ---------------------------------------------------------------- 3. Folder upload

test("folder upload skips blocks edited on Are.na and uploads the rest", async () => {
  const env = await importedChannel([textBlock(1, "Uno"), textBlock(2, "Dos")]);
  env.edit("arena/Canal/Bloque 1.md", "Uno", "Uno local");
  env.edit("arena/Canal/Bloque 2.md", "Dos", "Dos local");
  Object.assign(env.arena.blocks.get("2"), {
    content: { markdown: "Dos remoto" },
    updated_at: "2026-06-01T00:00:00Z",
  });
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));

  assert.equal(env.arena.blocks.get("1").content.markdown, "Uno local");
  assert.equal(env.arena.blocks.get("2").content.markdown, "Dos remoto");
  assert.equal(env.body("arena/Canal/Bloque 2.md"), "Dos local");
  assert.deepEqual(env.arena.writes(), ["PUT /blocks/1"]);
  assert.ok(has(env.notices(), /^1 notas subidas/));
  assert.ok(has(env.notices(), /^1 nota\(s\) sin subir.*Bloque 2/));
});

test("folder upload detects remote edits in a note Obsidian has not indexed", async () => {
  const env = await importedChannel([textBlock(1, "Uno")]);
  env.plugin.app.metadataCache.uncached.add("arena/Canal/Bloque 1.md");
  Object.assign(env.arena.blocks.get("1"), {
    content: { markdown: "Uno remoto" },
    updated_at: "2026-06-01T00:00:00Z",
  });
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.deepEqual(env.arena.writes(), []);
});

test("a newer updated_at with the same title and text is not a conflict", async () => {
  const env = await importedChannel([textBlock(1, "Uno")]);
  env.edit("arena/Canal/Bloque 1.md", "Uno", "Uno local");
  env.arena.blocks.get("1").updated_at = "2026-06-01T00:00:00Z";
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.equal(env.arena.blocks.get("1").content.markdown, "Uno local");

  env.arena.blocks.get("1").updated_at = "2026-07-01T00:00:00Z";
  await env.plugin.cmdPushNote(env.file("arena/Canal/Bloque 1.md"));
  assert.equal(env.modals().length, 0);
});

test("a renamed remote block is a conflict even if its text is the same", async () => {
  const env = await importedChannel([textBlock(1, "Uno")]);
  Object.assign(env.arena.blocks.get("1"), { title: "Otro título", updated_at: "2026-06-01T00:00:00Z" });
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.equal(env.arena.blocks.get("1").title, "Otro título");
});

test("folder upload recreates a deleted text block and publishes new notes", async () => {
  const env = await importedChannel([textBlock(1, "Uno")]);
  env.vault.add("arena/Canal/Nueva.md", "Nota nueva");
  env.arena.blocks.delete("1");
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.deepEqual(env.arena.writes(), ["POST /blocks", "POST /blocks"]);
  assert.ok(env.frontmatter("arena/Canal/Nueva.md").arena_synced_hash);
});

// ---------------------------------------------------------------- 4. Link blocks

function linkBlock(extra = {}) {
  return {
    id: 5, type: "Link", title: "Artículo",
    source: { url: "https://example.com/a", title: "Artículo" },
    description: { markdown: "Mi nota" }, updated_at: "2026-01-01T00:00:00Z", ...extra,
  };
}

test("pushing a Link block does not copy its own link into the description", async () => {
  const path = "arena/Canal/Artículo.md";
  const env = await importedChannel([linkBlock()]);
  const imported = env.body(path);
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.equal(env.arena.blocks.get("5").description.markdown, "Mi nota");

  env.edit(path, "Mi nota", "Mi nota ampliada\n\n[Otra fuente](https://example.org/b)");
  await env.plugin.cmdPushNote(env.file(path));
  assert.equal(
    env.arena.blocks.get("5").description.markdown,
    "Mi nota ampliada\n\n[Otra fuente](https://example.org/b)"
  );

  env.arena.blocks.get("5").description.markdown = "Mi nota";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.body(path), imported);
});

test("the Link is recognised with brackets in the title and parentheses in the URL", async () => {
  const env = await importedChannel([linkBlock({
    source: { url: "https://example.com/Ebro_(río)", title: "Ebro [mapa]" },
  })]);
  await env.plugin.cmdPushNote(env.file("arena/Canal/Artículo.md"));
  assert.equal(env.arena.blocks.get("5").description.markdown, "Mi nota");
});

test("a Link block without description is not given one", async () => {
  const env = await importedChannel([linkBlock({ description: null })]);
  await env.plugin.cmdPushNote(env.file("arena/Canal/Artículo.md"));
  assert.equal(env.arena.blocks.get("5").description, null);
});

test("pushing cleans up a description that already has the duplicated link", async () => {
  const env = await importedChannel([linkBlock({
    description: { markdown: "[Artículo](https://example.com/a)\n\nMi nota" },
  })]);
  await env.plugin.cmdPushNote(env.file("arena/Canal/Artículo.md"));
  assert.equal(env.arena.blocks.get("5").description.markdown, "Mi nota");
});

test("a link to the source written in an Image note is still sent", async () => {
  const env = await importedChannel([{
    id: 7, type: "Image", title: "Foto", image: { src: "https://cdn.example/foto.jpg" },
    source: { url: "https://example.com/a" }, updated_at: "2026-01-01T00:00:00Z",
  }]);
  const file = env.file("arena/Canal/Foto.md");
  env.vault.contents.set(file.path, `${env.vault.contents.get(file.path)}\n\n[Fuente](https://example.com/a)`);
  await env.plugin.cmdPushNote(file);
  assert.equal(env.arena.blocks.get("7").description.markdown, "[Fuente](https://example.com/a)");
});

// ---------------------------------------------------------------- 5. Local copies of images

const photo = (extra = {}) => ({
  id: 7, type: "Image", title: "Foto", image: { src: "https://cdn.example/foto.jpg" },
  updated_at: "2026-01-01T00:00:00Z", ...extra,
});
const fotoPath = "arena/Canal/Foto.md";

// Imports the photo and then swaps the remote image for a copy in the vault.
async function photoWithLocalCopy(block, options) {
  const env = await importedChannel([block], options);
  env.vault.add("arena/Canal/files/foto.jpg", "(binary)");
  env.edit(fotoPath, "![Foto](https://cdn.example/foto.jpg)", "![[files/foto.jpg|Foto]]");
  return env;
}

test("a local copy of the image is not a local change, with or without hash", async () => {
  for (const removeHash of [false, true]) {
    const env = await photoWithLocalCopy(photo());
    if (removeHash) env.edit(fotoPath, /arena_synced_hash: .*\n/, "");
    await env.plugin.fetchAndSaveChannel("canal");
    assert.equal(env.body(fotoPath), "![[files/foto.jpg|Foto]]");
    assert.ok(env.frontmatter(fotoPath).arena_synced_hash);
    assert.ok(!has(env.notices(), /sin sobrescribir/));
  }
});

test("import and pull update the caption and keep the local copy", async () => {
  const env = await photoWithLocalCopy(photo({ description: { markdown: "Pie" } }));
  await env.plugin.fetchAndSaveChannel("canal");
  env.arena.blocks.get("7").description.markdown = "Pie remoto";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.body(fotoPath), "![[files/foto.jpg|Foto]]\n\n\nPie remoto");
  env.arena.blocks.get("7").description.markdown = "Pie remoto 2";
  await env.plugin.cmdPullBlock(env.file(fotoPath));
  assert.equal(env.body(fotoPath), "![[files/foto.jpg|Foto]]\n\n\nPie remoto 2");
  assert.equal(env.modals().length, 0);
});

test("a caption edited next to a local copy is still protected", async () => {
  const env = await photoWithLocalCopy(photo({ description: { markdown: "Pie" } }));
  env.edit(fotoPath, "Pie", "Pie local");
  await env.plugin.fetchAndSaveChannel("canal");
  assert.match(env.body(fotoPath), /Pie local/);
  assert.ok(has(env.notices(), /^1 nota\(s\) sin sobrescribir/));
});

test("a link to a missing file is not a local copy", async () => {
  const env = await photoWithLocalCopy(photo());
  env.vault.remove("arena/Canal/files/foto.jpg");
  await env.plugin.fetchAndSaveChannel("canal");
  assert.ok(has(env.notices(), /^1 nota\(s\) sin sobrescribir/));
});

test("pushing a note with a local copy sends the caption and leaves it in sync", async () => {
  const env = await photoWithLocalCopy(photo({ description: { markdown: "Pie" } }));
  env.edit(fotoPath, "Pie", "Pie local");
  await env.plugin.cmdPushNote(env.file(fotoPath));
  assert.equal(env.arena.blocks.get("7").description.markdown, "Pie local");
  assert.ok(env.frontmatter(fotoPath).arena_synced_hash);

  env.arena.blocks.get("7").updated_at = "2027-01-01T00:00:00Z";
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.ok(!has(env.notices(), /sin subir/));
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.body(fotoPath), "![[files/foto.jpg|Foto]]\n\n\nPie local");
});

test("a downloaded image is fetched again only if its file is gone", async () => {
  const env = await importedChannel([photo()], { settings: { downloadAttachments: true } });
  const downloads = () => env.arena.requests.filter((request) => request.includes("cdn.example")).length;
  assert.equal(downloads(), 1);
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(downloads(), 1);
  env.vault.remove("arena/Canal/_assets/Foto-7.jpg");
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(downloads(), 2);
  assert.equal(env.body(fotoPath), "![[_assets/Foto-7.jpg]]");
});

// ---------------------------------------------------------------- 6. File names

const names = (env) => env.vault.getMarkdownFiles().map((file) => file.path.replace("arena/Canal/", "")).sort();

test("a note with the generic name is renamed once its block has a title", async () => {
  const env = await importedChannel([textBlock(45410736, "Uno", { title: null }), textBlock(2, "Dos", { title: null })]);
  assert.deepEqual(names(env), ["Bloque 2.md", "Bloque 45410736.md"]);

  // The title may have reached the frontmatter in an earlier sync, under another language.
  env.edit("arena/Canal/Bloque 2.md", /title: .*\n/, "title: \"Ciclos\"\n");
  await env.plugin.app.fileManager.renameFile(env.file("arena/Canal/Bloque 2.md"), "arena/Canal/Block 2.md");
  env.arena.blocks.get("2").title = "Ciclos";
  env.arena.blocks.get("45410736").title = "Arte: y transformación";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["Arte- y transformación.md", "Ciclos.md"]);

  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["Arte- y transformación.md", "Ciclos.md"]);
});

test("a new title renames the file on import and on pull", async () => {
  const env = await importedChannel([textBlock(1, "Uno", { title: "Viejo" })]);
  env.arena.blocks.get("1").title = "Nuevo";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["Nuevo.md"]);
  env.arena.blocks.get("1").title = "Más nuevo";
  await env.plugin.cmdPullBlock(env.file("arena/Canal/Nuevo.md"));
  assert.deepEqual(names(env), ["Más nuevo.md"]);
});

test("a title changed in the note renames the file on push and on folder upload", async () => {
  const env = await importedChannel([textBlock(1, "Uno", { title: "Viejo" })]);
  env.edit("arena/Canal/Viejo.md", "\"Viejo\"", "\"Nuevo\"");
  await env.plugin.cmdPushNote(env.file("arena/Canal/Viejo.md"));
  assert.deepEqual(names(env), ["Nuevo.md"]);
  env.edit("arena/Canal/Nuevo.md", "\"Nuevo\"", "\"Más nuevo\"");
  await env.plugin.cmdUploadFolderAsChannel(env.file("arena/Canal"));
  assert.deepEqual(names(env), ["Más nuevo.md"]);
});

test("a file name chosen by the user is kept", async () => {
  const env = await importedChannel([textBlock(1, "Uno", { title: "Viejo" })]);
  await env.plugin.app.fileManager.renameFile(env.file("arena/Canal/Viejo.md"), "arena/Canal/Mi nombre.md");
  env.arena.blocks.get("1").title = "Nuevo";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["Mi nombre.md"]);
  assert.equal(env.frontmatter("arena/Canal/Mi nombre.md").title, "Nuevo");
});

test("a rename never replaces another note, and losing the title keeps the name", async () => {
  const env = await importedChannel([textBlock(1, "Uno", { title: "A" }), textBlock(2, "Dos", { title: "B" })]);
  env.arena.blocks.get("2").title = "A";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["A 2.md", "A.md"]);
  assert.equal(env.body("arena/Canal/A.md"), "Uno");

  env.arena.blocks.get("2").title = null;
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["A 2.md", "A.md"]);
});

test("a note linked from an excluded folder is not renamed", async () => {
  const env = await importedChannel([textBlock(1, "Uno", { title: "Viejo" })], {
    notes: { "Libellus/entrada.md": "[[Viejo]]" },
    settings: { excludedFolders: ["Libellus"] },
  });
  env.plugin.app.metadataCache.resolvedLinks = { "Libellus/entrada.md": { "arena/Canal/Viejo.md": 1 } };
  env.arena.blocks.get("1").title = "Nuevo";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.ok(env.file("arena/Canal/Viejo.md"));
});

test("a locally edited note keeps its name until it is synced", async () => {
  const env = await importedChannel([textBlock(1, "Uno", { title: "Viejo" })]);
  env.edit("arena/Canal/Viejo.md", "Uno", "Uno local");
  env.arena.blocks.get("1").title = "Nuevo";
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(names(env), ["Viejo.md"]);
});

// ---------------------------------------------------------------- 7. Folders and channels

const folders = (env) => env.vault.getAllLoadedFiles().filter((item) => item.children).map((item) => item.path).sort();
const files = (env) => env.vault.getAllLoadedFiles().filter((item) => !item.children).map((item) => item.path).sort();

test("a base folder written with other capitals uses the existing folder", async () => {
  const env = await createPlugin({
    notes: { "Docs/Are.na/indice.md": "x" },
    blocks: [textBlock(1, "Uno")],
    settings: { folder: "docs/are.na" },
  });
  await env.plugin.fetchAndSaveChannel("canal");
  await env.plugin.saveBlock(textBlock(2, "Dos"), "");

  assert.deepEqual(folders(env), ["/", "Docs", "Docs/Are.na", "Docs/Are.na/Canal"]);
  assert.deepEqual(files(env), ["Docs/Are.na/Bloque 2.md", "Docs/Are.na/Canal/Bloque 1.md", "Docs/Are.na/indice.md"]);
  assert.equal(env.plugin.settings.channelFolders.canal, "Docs/Are.na/Canal");
});

test("a folder typed or recorded with other capitals uses the existing folder", async () => {
  const env = await createPlugin({
    notes: { "Docs/Are.na/Canal/files/foto.jpg": "x" },
    blocks: [{ ...textBlock(1, ""), type: "Image", image: { src: "https://cdn.example/a.jpg" } }],
    settings: {
      askFolderOnDownload: true,
      downloadAttachments: true,
      attachmentsFolderName: "Files",
      channelFolders: { canal: "Docs/are.na/canal" },
    },
    onModal: (modal) => {
      assert.deepEqual(modal.choices.map((choice) => choice.path), ["Docs/Are.na/Canal"]);
      modal.choose("docs/ARE.NA/canal");
    },
  });
  assert.equal(await env.plugin.getFolderLinkedChannelSlug(env.file("Docs/Are.na/Canal")), "canal");
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(folders(env), ["/", "Docs", "Docs/Are.na", "Docs/Are.na/Canal", "Docs/Are.na/Canal/files"]);
});

test("when both spellings exist, the exact one is used", async () => {
  const env = await createPlugin({ notes: { "Docs/Are.na/a.md": "a", "Docs/are.na/b.md": "b" } });
  assert.equal(env.plugin.resolveVaultPath("Docs/are.na/Nueva"), "Docs/are.na/Nueva");
  assert.equal(env.plugin.resolveVaultPath("Docs/Are.na"), "Docs/Are.na");
  assert.equal(env.plugin.resolveVaultPath("Otra/Nueva"), "Otra/Nueva");
  assert.equal(env.plugin.resolveVaultPath("/"), "/");
});

test("a block in two channels keeps the channel of the folder it lives in", async () => {
  const env = await createPlugin({
    blocks: [textBlock(1, "Uno")],
    settings: { channelFolders: { libellus: "arena/Libellus", "notes-on-now": "arena/Notes" } },
  });
  await env.plugin.fetchAndSaveChannel("libellus");
  env.arena.blocks.set("2", textBlock(2, "Dos"));
  await env.plugin.fetchAndSaveChannel("notes-on-now");

  assert.deepEqual(files(env), ["arena/Libellus/Bloque 1.md", "arena/Notes/Bloque 2.md"]);
  assert.equal(env.frontmatter("arena/Libellus/Bloque 1.md").channel, "libellus");
  assert.equal(env.frontmatter("arena/Notes/Bloque 2.md").channel, "notes-on-now");
  assert.deepEqual(env.plugin.settings.channelFolders, { libellus: "arena/Libellus", "notes-on-now": "arena/Notes" });

  // A note stamped with the other channel by an earlier version is repaired.
  env.edit("arena/Libellus/Bloque 1.md", "\"libellus\"", "\"notes-on-now\"");
  env.arena.blocks.delete("2");
  await env.plugin.fetchAndSaveChannel("libellus");
  assert.equal(env.frontmatter("arena/Libellus/Bloque 1.md").channel, "libellus");
});

test("a note without channel gets it on import, wherever it is", async () => {
  const env = await createPlugin({
    notes: { "Clippings/nota.md": note({ blockid: 1 }, "Uno") },
    blocks: [textBlock(1, "Uno")],
  });
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.frontmatter("Clippings/nota.md").channel, "canal");
});

test("an import that fails halfway does not change the channel folder", async () => {
  const env = await createPlugin({
    notes: { "arena/Libellus/uno.md": note({ blockid: 1, channel: "libellus" }, "Uno") },
    blocks: [textBlock(1, "Uno")],
    settings: { channelFolders: { otro: "arena/Otro" } },
  });
  env.plugin.showBlockedAssetsNotice = () => {};
  const getJson = env.plugin.getArenaJson.bind(env.plugin);
  env.plugin.getArenaJson = async (path, params) => {
    if (params?.page === 2) throw new Error("sin red");
    const data = await getJson(path, params);
    return params?.page ? { ...data, meta: { has_more_pages: true } } : data;
  };
  env.plugin.confirmNextPageLoad = async () => true;
  await env.plugin.fetchAndSaveChannel("otro");
  assert.ok(has(env.notices(), /sin red/));
  assert.deepEqual(env.plugin.settings.channelFolders, { otro: "arena/Otro" });
});

// ---------------------------------------------------------------- 8. Choosing a folder

const channelNotes = (folder, ...ids) => Object.fromEntries(
  ids.map((id) => [`${folder}/${id}.md`, note({ blockid: id, channel: "canal" }, "x")])
);

async function offeredFolders(options) {
  let choices = null;
  const env = await createPlugin({
    ...options,
    settings: { askFolderOnDownload: true, ...options.settings },
    onModal: (modal) => {
      choices = modal.choices.map(({ name, path }) => `${name}: ${path}`);
      modal.resolve(null);
    },
  });
  await env.plugin.fetchAndSaveChannel("canal");
  return { env, choices };
}

test("a new channel offers the default folder first, then the one with its notes", async () => {
  const { env, choices } = await offeredFolders({ notes: channelNotes("Clippings", 7) });
  assert.deepEqual(choices, ["Carpeta por defecto: arena/Canal", "Carpeta donde ya está este canal: Clippings"]);
  assert.ok(has(env.notices(), /cancelad/i));
  assert.deepEqual(env.plugin.settings.channelFolders, {});
});

test("a folder that belongs to something else is not offered for a few shared blocks", async () => {
  const notes = {
    ...channelNotes("arena/Otro", 1, 2),
    "arena/Otro/3.md": note({ blockid: 3, channel: "otro" }, "x"),
    "arena/Otro/4.md": note({ blockid: 4, channel: "otro" }, "x"),
    ...channelNotes("Clippings", 5),
    "Clippings/mia.md": "una nota propia",
  };
  const { choices } = await offeredFolders({ notes });
  assert.deepEqual(choices, ["Carpeta por defecto: arena/Canal"]);

  // Without asking, new notes must not land in the other channel's folder.
  const env = await createPlugin({ notes, blocks: [textBlock(9, "Nueva", { title: "nueva" })], settings: { askFolderOnDownload: false } });
  await env.plugin.fetchAndSaveChannel("canal");
  assert.equal(env.plugin.settings.channelFolders.canal, "arena/Canal");
  assert.ok(env.file("arena/Canal/nueva.md"));
});

test("a channel moved to another folder is offered there", async () => {
  const { choices } = await offeredFolders({
    notes: { ...channelNotes("Notas/Canal", 1, 2, 3), "Notas/Canal/mia.md": "una nota propia" },
    settings: { channelFolders: { canal: "arena/Canal" } },
  });
  assert.deepEqual(choices, ["Carpeta por defecto: arena/Canal", "Carpeta donde ya está este canal: Notas/Canal"]);
});

test("a known channel offers the last used folder first", async () => {
  const { choices } = await offeredFolders({ settings: { channelFolders: { canal: "Notas/Canal" } } });
  assert.deepEqual(choices, ["Última carpeta usada: Notas/Canal", "Carpeta por defecto: arena/Canal"]);
});

test("excluded folders are not offered, and equal ones are offered once", async () => {
  const excluded = await offeredFolders({
    notes: { "Libellus/x.md": "x", "Notas/y.md": "y" },
    settings: { folder: "Libellus", excludedFolders: ["Libellus"], channelFolders: { canal: "Notas" } },
  });
  assert.deepEqual(excluded.choices, ["Última carpeta usada: Notas"]);
  const same = await offeredFolders({ settings: { channelFolders: { canal: "arena/Canal" } } });
  assert.deepEqual(same.choices, ["Carpeta por defecto: arena/Canal"]);
});

test("the folder search ignores case and accents and hides excluded folders", async () => {
  const { filterFolders } = require("../src/modals");
  const paths = ["Docs/Are.na/⊡ Jean-François Millet", "Arte/Cartografía", "Arte", "Docs/Are.na", "Cartas"];
  assert.deepEqual(filterFolders(paths, "francois"), ["Docs/Are.na/⊡ Jean-François Millet"]);
  assert.deepEqual(filterFolders(paths, "cart"), ["Cartas", "Arte/Cartografía"]);
  assert.deepEqual(filterFolders(paths, "ARE.NA"), ["Docs/Are.na", "Docs/Are.na/⊡ Jean-François Millet"]);
  assert.equal(filterFolders(paths, "", 2).length, 2);

  let folders = null;
  const env = await createPlugin({
    notes: { "Libellus/_posts/x.md": "x", "Notas/y.md": "y" },
    settings: { askFolderOnDownload: true, excludedFolders: ["Libellus"] },
    onModal: (modal) => { folders = modal.folders; modal.choose("Notas"); },
  });
  await env.plugin.fetchAndSaveChannel("canal");
  assert.deepEqual(folders, ["Notas"]);
  assert.equal(env.plugin.settings.channelFolders.canal, "Notas");
});

test("syncing a single note does not change the folder of its channel", async () => {
  const env = await createPlugin({
    notes: { "Clippings/uno.md": note({ blockid: 1, channel: "canal", title: "uno" }, "Uno") },
    blocks: [textBlock(1, "Uno", { title: "uno" })],
    settings: { channelFolders: { canal: "arena/Canal" } },
  });
  await env.plugin.cmdPullBlock(env.file("Clippings/uno.md"));
  await env.plugin.cmdPushNote(env.file("Clippings/uno.md"));
  assert.deepEqual(env.plugin.settings.channelFolders, { canal: "arena/Canal" });
});
