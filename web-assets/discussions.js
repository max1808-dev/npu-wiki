(() => {
  const dialog = document.getElementById("wiki-discussion-dialog");
  const list = document.getElementById("wiki-discussion-list");
  const create = document.getElementById("wiki-new-discussion");
  if (!dialog || !create) return;
  const endpoint = new URL("/discussions", dialog.dataset.api);
  const documents = new URL("/documents", endpoint);
  const directory = new URL(dialog.dataset.directory, document.baseURI);
  if (document.getElementById("wiki-discussion-old-index")) {
    directory.search = location.search;
    directory.hash = location.hash;
    location.replace(directory);
    return;
  }
  const directoryLink = Array.from(document.querySelectorAll(".md-sidebar--primary a.md-nav__link"))
    .find(link => new URL(link.href).pathname === directory.pathname);
  const navigation = directoryLink?.closest(".md-nav__item--nested")
    ?.querySelector(":scope > nav > ul.md-nav__list") ?? directoryLink?.closest("ul.md-nav__list");
  const params = new URLSearchParams(location.search);
  const selectedId = list ? params.get("document") : null;
  const documentPage = document.getElementById("wiki-discussion-document");
  const form = dialog.querySelector("form");
  const editor = document.getElementById("wiki-discussion-editor");
  const heading = form.querySelector("h2");
  const status = form.querySelector("[role=status]");
  const submit = form.querySelector("[type=submit]");
  const close = form.querySelector("[data-close]");
  const title = form.elements.namedItem("title");
  const storageKey = id => `npu-wiki-discussion:${id}`;
  let current;
  let key;
  let draftId;
  let activeEditor;
  let apiScript;
  let markdownParser;
  const safePad = (url, mode) => new RegExp(
    `^https://cryptpad\\.fr/pad/#/2/pad/${mode}/[A-Za-z0-9_-]{15,120}/$`
  ).test(url);

  function ownerKey(id) {
    try {
      return localStorage.getItem(storageKey(id));
    } catch {
      return null;
    }
  }

  async function request(url, method = "GET", body) {
    const response = await fetch(url, {
      method,
      ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }

  function open(entry, renameKey) {
    current = entry;
    key = renameKey;
    form.reset();
    status.textContent = "";
    title.value = entry?.title ?? "";
    heading.textContent = entry ? "重命名讨论" : "新建设计讨论";
    submit.textContent = entry ? "保存名称" : "发布到设计讨论";
    dialog.showModal();
  }

  create.addEventListener("click", () => {
    draftId = crypto.randomUUID();
    open(null, crypto.randomUUID());
  });

  function loadIntegration() {
    apiScript ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cryptpad.fr/cryptpad-api.js";
      script.onload = () => window.CryptPadAPI ? resolve(window.CryptPadAPI) : reject();
      script.onerror = reject;
      document.head.append(script);
    }).catch(() => {
      apiScript = undefined;
      throw new Error("共编编辑器暂时无法加载，请重试。");
    });
    return apiScript;
  }

  async function renderPastedMarkdown(html) {
    const body = new DOMParser().parseFromString(html, "text/html").body;
    // A rich-text paste wraps source blocks in paragraphs and line breaks.
    if (body.querySelector("h1,h2,h3,h4,h5,h6,table,pre,ul,ol,blockquote,img")) return html;
    const blocks = [...body.childNodes].map(node => {
      node.querySelectorAll?.("br").forEach(br => br.replaceWith("\n"));
      return node.textContent.replaceAll("\u00a0", " ");
    });
    const source = blocks.filter(block => block.trim()).join("\n\n");
    const markdownSyntax = /^(?:#{1,6}[ \t]+|> ?| {0,3}`{3,}| {0,3}~{3,}|\|.*\|$|\s*[-*+]\s+|\s*\d+\.\s+)/m;
    if (!markdownSyntax.test(source)) return html;

    markdownParser ??= import("https://cdn.jsdelivr.net/npm/markdown-it@14.2.0/index.mjs/+esm")
      .then(({ default: createParser }) => createParser({ html: false }))
      .catch(error => {
        markdownParser = undefined;
        throw error;
      });
    return (await markdownParser).render(source);
  }

  function openDocument(entry, mode) {
    if (!documentPage || !editor) return;
    const path = `${documents}/${entry.id}`;
    const pageTitle = list.closest("article").querySelector("h1");
    pageTitle.textContent = entry.title;
    document.title = `${entry.title} - NPU Wiki`;
    list.hidden = true;
    documentPage.hidden = false;
    const loadContent = async () => {
      const response = await fetch(`${path}/content`);
      if (!response.ok) throw new Error("无法加载正文");
      return response.blob();
    };
    async function showReading() {
      const status = documentPage.querySelector("[role=status]");
      status.textContent = "正在打开文档…";
      try {
        const content = await loadContent();
        const frame = document.createElement("iframe");
        frame.className = "wiki-document-frame";
        frame.title = `${entry.title}（阅读）`;
        frame.setAttribute("sandbox", "");
        const html = await content.text();
        const rendered = await renderPastedMarkdown(html).catch(() => html);
        frame.srcdoc = `<!doctype html><meta charset="UTF-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'">
          <style>body{max-width:52rem;margin:1.5rem auto;padding:0 1rem;line-height:1.6}img{max-width:100%}pre{white-space:pre-wrap}table{border-collapse:collapse}th,td{border:1px solid #bbb;padding:.25rem .5rem}</style>
          ${rendered}`;
        editor.replaceChildren(frame);
        status.textContent = "";
      } catch {
        status.textContent = "无法加载正文，请刷新后重试。";
      }
    }

    const template = document.getElementById("wiki-managed-editor-template");
    const modal = template.content.firstElementChild.cloneNode(true);
    modal.setAttribute("aria-label", `${entry.title}（编辑）`);
    editor.after(modal);
    const mount = modal.querySelector("#wiki-managed-editor-frame");
    const editStatus = modal.querySelector("[role=status]");
    modal.addEventListener("wiki-editor-open", () => startEditing(entry, path, loadContent, mount, editStatus));
    modal.addEventListener("cancel", event => {
      if (!activeEditor?.unsaved) return;
      event.preventDefault();
      activeEditor.instance?.save?.();
      editStatus.textContent = "正在保存，请保存完成后再退出。";
    });
    modal.addEventListener("close", () => {
      if (activeEditor?.url) URL.revokeObjectURL(activeEditor.url);
      activeEditor = undefined;
      mount.replaceChildren();
      showReading();
    });
    modal.dispatchEvent(new Event("wiki-editor-ready", { bubbles: true }));
    const syncKey = ownerKey(entry.id);
    const syncTemplate = document.getElementById("wiki-discussion-sync-button");
    const actions = document.querySelector(".wiki-document-actions");
    if (syncKey && syncTemplate && actions) {
      const sync = syncTemplate.content.firstElementChild.cloneNode(true);
      const syncStatus = documentPage.querySelector("[role=status]");
      actions.insertBefore(sync, actions.querySelector('a[href="#page-feedback"]'));
      sync.addEventListener("click", async () => {
        if (!entry.github_sync_enabled) {
          syncStatus.textContent = "GitHub 同步尚未启用。";
          return;
        }
        sync.disabled = true;
        syncStatus.textContent = "正在同步已保存的正文…";
        try {
          const result = await request(`${path}/github`, "POST", { key: syncKey });
          const link = document.createElement("a");
          link.href = result.url;
          link.textContent = "查看 GitHub 备份";
          syncStatus.replaceChildren(result.unchanged ? "备份已是最新版本。 " : "已同步到 GitHub。 ", link);
        } catch (error) {
          syncStatus.textContent = error.message || "同步失败，请稍后重试。";
        } finally {
          sync.disabled = false;
        }
      });
    }
    showReading();
    if (mode === "edit") {
      modal.dispatchEvent(new Event("wiki-editor-start"));
    }
  }

  async function startEditing(entry, path, loadContent, mount, status) {
    const revision = { unsaved: false };
    activeEditor = revision;
    status.textContent = "正在打开文档…";
    let timeout;
    try {
      const [start, saved, content] = await Promise.all([
        loadIntegration(),
        request(path),
        loadContent(),
      ]);
      if (activeEditor !== revision) return;
      let session = saved.edit_key;
      const file = new File([content], "document.html", { type: "text/html" });
      const url = URL.createObjectURL(file);
      revision.url = url;
      const events = {
        async onNewKey(data, callback) {
          try {
            const keys = await request(`${path}/session`, "POST", {
              old: data.old, edit: data.new, view: data.view,
            });
            session = keys.edit_key;
            callback(session);
          } catch {
            if (activeEditor === revision) status.textContent = "无法建立协作会话，请重新打开文档。";
          }
        },
        async onSave(blob, callback) {
          try {
            const response = await fetch(`${path}/content`, {
              method: "PUT", body: blob, headers: { "X-Discussion-Session": session },
            });
            if (!response.ok) throw new Error((await response.json()).error);
            callback();
            if (activeEditor === revision) status.textContent = "已保存";
          } catch (error) {
            if (activeEditor === revision) status.textContent = error.message || "保存失败";
          }
        },
        onHasUnsavedChanges(unsaved) {
          revision.unsaved = unsaved;
          if (activeEditor === revision && unsaved) status.textContent = "等待自动保存…";
        },
      };
      const instance = start(mount.id, {
        document: { url, blob: file, fileType: ".html", title: entry.title,
          key: saved.edit_key || undefined },
        documentType: "pad", mode: "edit", events, autosave: 5,
      });
      revision.instance = instance;
      await Promise.race([instance, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("编辑器加载超时，请重新打开文档。")), 20000);
      })]);
      if (activeEditor === revision) {
        const frame = mount.querySelector("iframe");
        if (frame) frame.title = `${entry.title}在线编辑器`;
        status.textContent = "";
      }
    } catch (error) {
      if (activeEditor === revision) status.textContent = error?.message || "无法打开共编文档，请重试。";
    } finally {
      clearTimeout(timeout);
    }
  }

  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => {
    if (submit.disabled) event.preventDefault();
  });
  window.addEventListener("beforeunload", event => {
    if (!activeEditor?.unsaved) return;
    activeEditor.instance?.save?.();
    event.preventDefault();
    event.returnValue = "";
  });

  function documentURL(id, mode = "view") {
    const url = new URL(directory);
    url.searchParams.set("document", id);
    if (mode === "edit") url.searchParams.set("mode", mode);
    return url.href;
  }

  function updateNavigation(entries) {
    if (!navigation) return;
    navigation.querySelectorAll(":scope > [data-discussion-entry]").forEach(item => item.remove());
    for (const entry of entries) {
      const item = document.createElement("li");
      item.className = "md-nav__item";
      item.dataset.discussionEntry = entry.id;
      const link = document.createElement("a");
      link.className = "md-nav__link";
      link.href = documentURL(entry.id);
      if (entry.id === selectedId) {
        link.classList.add("md-nav__link--active");
        link.setAttribute("aria-current", "page");
      }
      const label = document.createElement("span");
      label.className = "md-ellipsis";
      label.textContent = entry.title;
      link.append(label);
      item.append(link);
      navigation.append(item);
    }
  }

  async function loadDirectory(openSelected = false) {
    try {
      const [legacy, managed] = await Promise.all([list ? request(endpoint) : Promise.resolve([]), request(documents)]);
      const entries = [...managed, ...legacy
        .filter(entry => safePad(entry.view_url, "view") && safePad(entry.edit_url, "edit"))
        .map(entry => ({ ...entry, legacy: true }))];
      updateNavigation(managed);
      if (!list) return;
      const files = JSON.parse(document.getElementById("wiki-discussion-files")?.textContent ?? "[]");
      const table = document.createElement("table");
      const header = table.createTHead().insertRow();
      for (const label of ["文件", "最后修改时间（北京时间）", "操作"]) {
        const cell = document.createElement("th");
        cell.scope = "col";
        cell.textContent = label;
        header.append(cell);
      }
      const body = table.createTBody();
      const formatTime = new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short",
      });
      const notice = document.createElement("p");
      notice.setAttribute("role", "status");
      for (const entry of [...files, ...entries]) {
        const row = body.insertRow();
        const name = document.createElement("a");
        name.textContent = entry.title;
        name.href = entry.url || (entry.legacy ? entry.view_url : documentURL(entry.id));
        row.insertCell().append(name);
        const rawTime = entry.updated_at ?? "";
        const time = new Date(rawTime.includes(" ") ? rawTime.replace(" ", "T") + "Z" : rawTime);
        row.insertCell().textContent = Number.isNaN(time.getTime()) ? "无记录" : formatTime.format(time);
        const actions = row.insertCell();
        if (entry.url) {
          const source = document.createElement("a");
          source.href = entry.source_url;
          source.textContent = "在仓库管理";
          actions.append(source);
          continue;
        }
        for (const [label, mode, url] of [["编辑", "edit", entry.edit_url]]) {
          const control = document.createElement("a");
          control.textContent = label;
          if (entry.legacy) {
            control.href = url;
            control.target = "_blank";
            control.rel = "noopener noreferrer";
          } else {
            control.href = documentURL(entry.id, mode);
          }
          actions.append(control);
        }
        const renameKey = ownerKey(entry.id);
        if (renameKey) {
          const rename = document.createElement("button");
          rename.type = "button";
          rename.textContent = "重命名";
          rename.addEventListener("click", () => open(entry, renameKey));
          actions.append(rename);
          const remove = document.createElement("button");
          remove.type = "button";
          remove.textContent = "删除";
          remove.addEventListener("click", async () => {
            const message = entry.legacy ? "将从 Wiki 目录移除，CryptPad 原文仍可通过原链接打开。"
              : "Wiki 文档及 GitHub 上对应的备份文件将被删除。";
            if (!window.confirm(`删除「${entry.title}」？${message}`)) return;
            remove.disabled = true;
            try {
              await request(entry.legacy ? endpoint : `${documents}/${entry.id}`, "DELETE", {
                id: entry.id, key: renameKey,
              });
              await loadDirectory();
            } catch (error) {
              notice.textContent = error.message || "删除失败，请稍后重试。";
            } finally {
              remove.disabled = false;
            }
          });
          actions.append(remove);
        }
      }
      list.replaceChildren(table, notice);
      if (openSelected && selectedId) {
        const selected = managed.find(entry => entry.id === selectedId);
        if (selected) openDocument(selected, params.get("mode") === "edit" ? "edit" : "view");
        else {
          const notice = document.createElement("p");
          notice.textContent = "找不到这篇讨论。";
          list.prepend(notice);
        }
      }
    } catch {
      if (list) list.textContent = "共编目录暂时不可用，请稍后刷新。";
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = close.disabled = true;
    status.textContent = "";
    try {
      if (!current) await loadIntegration();
      const url = current ? (current.legacy ? endpoint : `${documents}/${current.id}`) : documents;
      const data = await request(url, current ? "PATCH" : "POST", {
        title: title.value, key, id: current?.id ?? draftId,
      });
      if (!current) {
        try { localStorage.setItem(storageKey(data.id), key); } catch { /* storage unavailable */ }
        location.assign(documentURL(data.id, "edit"));
        return;
      } else {
        dialog.close();
      }
      await loadDirectory();
    } catch (error) {
      status.textContent = error.message || "保存失败，请稍后重试。";
    } finally {
      submit.disabled = close.disabled = false;
    }
  });

  if (list || navigation) loadDirectory(true);
})();
