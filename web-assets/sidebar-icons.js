(() => {
  function setupSidebars() {
    const layout = document.querySelector(".md-main__inner");
    const title = document.querySelector(".md-header__title");
    if (!layout || !title) return;

    const controls = document.createElement("div");
    controls.className = "wiki-sidebar-controls";
    controls.setAttribute("role", "group");
    controls.setAttribute("aria-label", "阅读布局");

    const sidebars = [
      { type: "primary", label: "左侧导航", breakpoint: "76.25em" },
      { type: "secondary", label: "右侧目录", breakpoint: "60em" },
    ];

    for (const { type, label, breakpoint } of sidebars) {
      const sidebar = layout.querySelector(`.md-sidebar--${type}`);
      if (!sidebar || sidebar.hidden) continue;

      const storageKey = `npu-wiki-sidebar-${type}`;
      const desktop = window.matchMedia(`(min-width: ${breakpoint})`);
      let collapsed = false;
      try {
        collapsed = localStorage.getItem(storageKey) === "collapsed";
      } catch {
        // The controls still work when browser storage is unavailable.
      }

      sidebar.id = storageKey;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.sidebar = type;
      button.setAttribute("aria-controls", sidebar.id);
      const icon = document.createElement("span");
      icon.className = "wiki-sidebar-icon";
      icon.setAttribute("aria-hidden", "true");
      button.append(icon);
      controls.append(button);

      function updateLayout() {
        sidebar.hidden = desktop.matches && collapsed;
        const hint = `${collapsed ? "展开" : "收起"}${label}`;
        button.dataset.tooltip = hint;
        button.setAttribute("aria-label", hint);
        button.setAttribute("aria-expanded", String(!sidebar.hidden));
      }

      button.addEventListener("click", () => {
        collapsed = !collapsed;
        updateLayout();
        try {
          localStorage.setItem(storageKey, collapsed ? "collapsed" : "expanded");
        } catch {
          // Keep the current page usable without storage.
        }
      });

      desktop.addEventListener("change", updateLayout);
      updateLayout();
    }

    if (controls.childElementCount) title.after(controls);
  }

  setupSidebars();

  const editor = document.querySelector("dialog[data-wiki-editor]");
  const headerTitle = document.querySelector(".md-header__title");
  if (editor && headerTitle) {
    const openEditor = document.createElement("button");
    openEditor.type = "button";
    openEditor.className = "md-header__button wiki-edit-button";
    openEditor.title = "编辑";
    openEditor.setAttribute("aria-label", "编辑");
    openEditor.setAttribute("aria-haspopup", "dialog");
    openEditor.setAttribute("aria-controls", editor.id);
    const editIcon = document.createElement("span");
    editIcon.className = "wiki-edit-icon";
    editIcon.setAttribute("aria-hidden", "true");
    openEditor.append(editIcon);
    headerTitle.after(openEditor);

    const frame = editor.querySelector("iframe");
    const closeEditor = editor.querySelector("button");
    const workspace = editor.querySelector(".wiki-editor__workspace");
    openEditor.addEventListener("click", () => {
      if (!frame.hasAttribute("src")) frame.src = frame.dataset.src;
      editor.showModal();
      workspace.requestFullscreen?.().catch(() => {
        // The dialog and its close button still work without fullscreen.
      });
    });
    closeEditor.addEventListener("click", () => editor.close());
    editor.addEventListener("fullscreenchange", () => {
      if (editor.open && document.fullscreenElement === null) editor.close();
    });
    editor.addEventListener("close", () => {
      if (document.fullscreenElement === workspace) document.exitFullscreen().catch(() => {});
      openEditor.focus();
    });
  }

  const sectionIcons = new Map(
    Array.from(document.querySelectorAll("template[data-wiki-nav-section]"), template =>
      [template.dataset.wikiNavSection, template.content],
    ),
  );
  const topItems = ".md-nav--primary > .md-nav__list > .md-nav__item";
  const labels = document.querySelectorAll(
    `${topItems} > .md-nav__link > .md-ellipsis, ` +
    `${topItems} > .md-nav__container > a > .md-ellipsis`,
  );
  for (const label of labels) {
    const icon = sectionIcons.get(label.textContent.trim());
    if (!icon) continue;
    label.classList.add("wiki-nav-section-label");
    label.prepend(icon.cloneNode(true));
  }

  const title = document.querySelector(".md-header__title");
  const discussion = document.getElementById("page-feedback");
  if (!title || !discussion) return;

  const link = document.createElement("a");
  link.className = "md-header__button md-icon wiki-discussion-link";
  link.href = "#page-feedback";
  link.title = "跳到本页评论";
  link.setAttribute("aria-label", link.title);

  const icon = document.createElement("span");
  icon.className = "wiki-discussion-icon";
  icon.setAttribute("aria-hidden", "true");
  link.append(icon);
  (title.parentElement.querySelector(".wiki-sidebar-controls") || title).after(link);
})();
