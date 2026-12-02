const wikiOrigin = "https://max1808-dev.github.io";
const padURL = /^https:\/\/cryptpad\.fr\/pad\/#\/2\/pad\/(view|edit)\/[A-Za-z0-9_-]{15,120}\/(?:embed\/)?$/;

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export default {
  async fetch(request, env) {
    const headers = {
      "Access-Control-Allow-Origin": wikiOrigin,
      "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
    };
    const reply = (value, status = 200) => Response.json(value, { status, headers });
    if (new URL(request.url).pathname !== "/discussions") return reply({ error: "页面不存在" }, 404);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    try {
      if (request.method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT id, title, view_url, edit_url FROM discussions ORDER BY created_at DESC, id LIMIT 100"
        ).all();
        return reply(results);
      }
      if (!["POST", "PATCH"].includes(request.method)) return reply({ error: "请求方法无效" }, 405);
      if (request.headers.get("Origin") !== wikiOrigin) return reply({ error: "请从 Wiki 操作" }, 403);
      if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
        return reply({ error: "请求格式无效" }, 415);
      }
      const raw = await request.text();
      if (raw.length > 2048) return reply({ error: "请求过长" }, 413);
      let data;
      try { data = JSON.parse(raw); } catch { return reply({ error: "请求格式无效" }, 400); }
      const title = typeof data?.title === "string" ? data.title.trim() : "";
      if (!title || title.length > 100) return reply({ error: "标题须为 1 到 100 个字符" }, 400);
      if (typeof data.key !== "string" || !/^[a-f0-9-]{36}$/.test(data.key)) {
        return reply({ error: "重命名凭据无效" }, 400);
      }
      const renameHash = await hash(data.key);
      if (request.method === "PATCH") {
        const result = await env.DB.prepare("UPDATE discussions SET title = ? WHERE id = ? AND rename_hash = ?")
          .bind(title, typeof data.id === "string" ? data.id : "", renameHash).run();
        return result.meta.changes ? reply({ title }) : reply({ error: "没有重命名权限" }, 403);
      }
      const view = typeof data.view === "string" ? data.view.trim() : "";
      const edit = typeof data.edit === "string" ? data.edit.trim() : "";
      if (padURL.exec(view)?.[1] !== "view" || padURL.exec(edit)?.[1] !== "edit") {
        return reply({ error: "请填写 CryptPad 富文本文档的查看链接和编辑链接" }, 400);
      }
      const id = crypto.randomUUID();
      const result = await env.DB.prepare(
        "INSERT INTO discussions (id, title, view_url, edit_url, rename_hash) VALUES (?, ?, ?, ?, ?) ON CONFLICT(edit_url) DO NOTHING"
      ).bind(id, title, view.replace(/embed\/$/, ""), edit.replace(/embed\/$/, ""), renameHash).run();
      if (result.meta.changes) return reply({ id }, 201);
      const existing = await env.DB.prepare("SELECT id FROM discussions WHERE edit_url = ? AND rename_hash = ?")
        .bind(edit.replace(/embed\/$/, ""), renameHash).first();
      return existing ? reply(existing) : reply({ error: "这份文档已经发布" }, 409);
    } catch {
      return reply({ error: "讨论目录暂时不可用，请稍后重试" }, 503);
    }
  },
};
