(() => {
  const dialog = document.getElementById("wiki-discussion-dialog");
  const list = document.getElementById("wiki-discussion-list");
  const create = document.getElementById("wiki-new-discussion");
  if (!dialog || !create) return;
  const endpoint = new URL("/discussions", dialog.dataset.api);
  const form = dialog.querySelector("form");
  const editor = dialog.querySelector("[data-discussion-editor]");
  const frame = editor.querySelector("iframe");
  const fields = form.querySelector("[data-new-fields]");
  const heading = form.querySelector("h2");
  const status = form.querySelector("[role=status]");
  const submit = form.querySelector("[type=submit]");
  const close = form.querySelector("[data-close]");
  const title = form.elements.namedItem("title");
  const view = form.elements.namedItem("view");
  const edit = form.elements.namedItem("edit");
  const storageKey = id => `npu-wiki-discussion:${id}`;
  let current;
  let key;
  const safePad = (url, mode) => new RegExp(
    `^https://cryptpad\\.fr/pad/#/2/pad/${mode}/[A-Za-z0-9_-]{15,120}/$`
  ).test(url);

  async function request(method, body) {
    const response = await fetch(endpoint, {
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
    fields.hidden = Boolean(entry);
    editor.hidden = Boolean(entry);
    dialog.toggleAttribute("data-creating", !entry);
    view.required = edit.required = !entry;
    title.value = entry?.title ?? "";
    heading.textContent = entry ? "重命名讨论" : "新建设计讨论";
    submit.textContent = entry ? "保存名称" : "发布到设计讨论";
    dialog.showModal();
    if (!entry) frame.src = frame.dataset.src;
  }

  create.addEventListener("click", () => {
    open(null, crypto.randomUUID());
  });
  dialog.addEventListener("close", () => frame.removeAttribute("src"));
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => {
    if (submit.disabled) event.preventDefault();
  });

  async function loadDirectory() {
    try {
      const entries = await request("GET");
      const items = document.createElement("ul");
      for (const entry of entries) {
        if (!safePad(entry.view_url, "view") || !safePad(entry.edit_url, "edit")) continue;
        const row = document.createElement("li");
        row.textContent = entry.title;
        for (const [label, url] of [["阅读", entry.view_url], ["编辑", entry.edit_url]]) {
          const link = document.createElement("a");
          link.textContent = label;
          link.href = url;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          row.append(link);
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
    } catch {
      list.textContent = "共编目录暂时不可用，请稍后刷新。";
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    submit.disabled = close.disabled = true;
    status.textContent = "";
    try {
      const data = await request(current ? "PATCH" : "POST", {
        title: title.value, key,
        ...(current ? { id: current.id } : { view: view.value, edit: edit.value }),
      });
      if (!current) {
        try { localStorage.setItem(storageKey(data.id), key); } catch { /* storage unavailable */ }
      }
      dialog.close();
      if (list) await loadDirectory();
      else location.assign(dialog.dataset.directory);
    } catch (error) {
      status.textContent = error.message || "保存失败，请稍后重试。";
    } finally {
      submit.disabled = close.disabled = false;
    }
  });

  if (list) loadDirectory();
})();
