(() => {
  const dialog = document.getElementById("wiki-discussion-dialog");
  const list = document.getElementById("wiki-discussion-list");
  const create = document.getElementById("wiki-new-discussion");
  if (!dialog || !create) return;
  const endpoint = new URL("/discussions", dialog.dataset.api);
  const documents = new URL("/documents", endpoint);
  const directory = new URL(dialog.dataset.directory, document.baseURI);
  const directoryLink = Array.from(document.querySelectorAll(".md-sidebar--primary a.md-nav__link"))
    .find(link => new URL(link.href).pathname === directory.pathname);
  const navigation = directoryLink?.closest("ul.md-nav__list");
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
  const safePad = (url, mode) => new RegExp(
    `^https://cryptpad\\.fr/pad/#/2/pad/${mode}/[A-Za-z0-9_-]{15,120}/$`
  ).test(url);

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

  async function openEditor(entry, mode) {
    if (!documentPage || !editor) return;
    const revision = { unsaved: false };
    activeEditor = revision;
    const path = `${documents}/${entry.id}`;
    const editing = mode === "edit";
    const pageTitle = list.closest("article").querySelector("h1");
    pageTitle.textContent = entry.title;
    document.title = `${entry.title} - NPU Wiki`;
    list.hidden = true;
    documentPage.hidden = false;
    const modeLink = documentPage.querySelector("[data-discussion-mode]");
    modeLink.href = documentURL(entry.id, editing ? "view" : "edit");
    modeLink.textContent = editing ? "返回阅读" : "编辑";
    const status = documentPage.querySelector("[role=status]");
    status.textContent = "正在打开文档…";
    const loadContent = async () => {
      const response = await fetch(`${path}/content`);
      if (!response.ok) throw new Error("无法加载正文");
      return response.blob();
    };
    let timeout;
    try {
      if (!editing) {
        const content = await loadContent();
        const frame = document.createElement("iframe");
        frame.className = "wiki-document-frame";
        frame.title = `${entry.title}（阅读）`;
        frame.setAttribute("sandbox", "");
        frame.srcdoc = `<!doctype html><meta charset="UTF-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'">
          <style>body{max-width:52rem;margin:1.5rem auto;padding:0 1rem;line-height:1.6}img{max-width:100%}pre{white-space:pre-wrap}</style>
          ${await content.text()}`;
        editor.replaceChildren(frame);
        status.textContent = "";
        return;
      }
      const [start, saved, content] = await Promise.all([
        loadIntegration(),
        request(path),
        loadContent(),
      ]);
      if (activeEditor !== revision) return;
      let session = saved.edit_key;
      const file = new File([content], "document.html", { type: "text/html" });
      const url = URL.createObjectURL(file);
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
      const instance = start(editor.id, {
        document: { url, blob: file, fileType: ".html", title: entry.title,
          key: saved.edit_key || undefined },
        documentType: "pad", mode: "edit", events, autosave: 5,
      });
      revision.instance = instance;
      await Promise.race([instance, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("编辑器加载超时，请重新打开文档。")), 20000);
      })]);
      if (activeEditor === revision) status.textContent = "";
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
      const items = document.createElement("ul");
      for (const entry of entries) {
        const row = document.createElement("li");
        row.textContent = entry.title;
        for (const [label, mode, url] of [["阅读", "view", entry.view_url], ["编辑", "edit", entry.edit_url]]) {
          const control = document.createElement("a");
          control.textContent = label;
          if (entry.legacy) {
            control.href = url;
            control.target = "_blank";
            control.rel = "noopener noreferrer";
          } else {
            control.href = documentURL(entry.id, mode);
          }
          row.append(control);
        }
        let renameKey;
        try { renameKey = localStorage.getItem(storageKey(entry.id)); } catch { /* storage unavailable */ }
        if (renameKey) {
          const rename = document.createElement("button");
          rename.type = "button";
          rename.textContent = "重命名";
          rename.addEventListener("click", () => open(entry, renameKey));
          row.append(rename);
        }
        items.append(row);
      }
      list.replaceChildren(items.childElementCount ? items : "还没有发布的共编讨论。");
      if (openSelected && selectedId) {
        const selected = managed.find(entry => entry.id === selectedId);
        if (selected) openEditor(selected, params.get("mode") === "edit" ? "edit" : "view");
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
