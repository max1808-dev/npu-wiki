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

  const sectionIcons = new Map([
    ["总览", "🧭"],
    ["Software Stack", "🧱"],
    ["SDK", "🧰"],
    ["图编译器", "🔀"],
    ["微架构", "⚙️"],
    ["推理框架", "⚡"],
  ]);
  const topLevelItems = ".md-nav--primary > .md-nav__list > .md-nav__item";
  const labels = document.querySelectorAll(
    `${topLevelItems} > .md-nav__link > .md-ellipsis, ` +
    `${topLevelItems} > .md-nav__container > a > .md-ellipsis`,
  );
  for (const label of labels) {
    const symbol = sectionIcons.get(label.textContent.trim());
    if (!symbol) continue;

    const icon = document.createElement("span");
    icon.className = "wiki-nav-section-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = symbol;
    label.classList.add("wiki-nav-section-label");
    label.prepend(icon);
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
