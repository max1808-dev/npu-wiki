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

    if (controls.childElementCount) {
      const appearance = title.parentElement.querySelector(".md-header__option");
      if (appearance) appearance.before(controls);
    }
  }

  setupSidebars();

  const documentActions = document.querySelector(".wiki-document-actions");
  const palette = document.querySelector(".md-header .md-header__option");
  if (documentActions && palette) palette.before(documentActions);
  function setupEditor(editor) {
    if (!editor || !documentActions) return;
    const openEditor = document.createElement("button");
    openEditor.type = "button";
    openEditor.className = "wiki-toolbar-icon";
    openEditor.title = "编辑";
    openEditor.setAttribute("aria-label", "编辑");
    openEditor.setAttribute("aria-controls", editor.id);
    openEditor.setAttribute("aria-expanded", "false");
    const editIcon = document.createElement("span");
    editIcon.className = "wiki-edit-icon";
    editIcon.setAttribute("aria-hidden", "true");
    openEditor.append(editIcon);
    const comments = documentActions.querySelector('a[href="#page-feedback"]');
    documentActions.insertBefore(openEditor, comments);

    const frame = editor.querySelector("iframe");
    const closeEditor = editor.querySelector("button");
    const reader = editor.previousElementSibling;
    function startEditing() {
      if (!editor.hidden) return;
      if (frame && !frame.hasAttribute("src")) frame.src = frame.dataset.src;
      reader.hidden = true;
      editor.hidden = false;
      openEditor.setAttribute("aria-expanded", "true");
      editor.dispatchEvent(new Event("wiki-editor-open"));
      closeEditor.focus();
    }
    function requestClose() {
      if (editor.hidden || !editor.dispatchEvent(new Event("cancel", { cancelable: true }))) return;
      editor.hidden = true;
      reader.hidden = false;
      openEditor.setAttribute("aria-expanded", "false");
      editor.dispatchEvent(new Event("close"));
      openEditor.focus();
    }
    openEditor.addEventListener("click", () => editor.hidden ? startEditing() : requestClose());
    editor.addEventListener("wiki-editor-start", startEditing);
    closeEditor.addEventListener("click", requestClose);
  }
  setupEditor(document.querySelector("[data-wiki-editor]"));
  document.addEventListener("wiki-editor-ready", event => setupEditor(event.target));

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

  const discussion = document.getElementById("page-feedback");
  if (!documentActions || !discussion) return;

  const link = document.createElement("a");
  link.className = "wiki-toolbar-icon";
  link.href = "#page-feedback";
  link.title = "跳到本页评论";
  link.setAttribute("aria-label", link.title);

  const icon = document.createElement("span");
  icon.className = "wiki-discussion-icon";
  icon.setAttribute("aria-hidden", "true");
  link.append(icon);
  documentActions.append(link);
})();
