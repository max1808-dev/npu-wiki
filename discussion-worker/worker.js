const wikiOrigin = "https://max1808-dev.github.io";
const padURL = /^https:\/\/cryptpad\.fr\/pad\/#\/2\/pad\/(view|edit)\/[A-Za-z0-9_-]{15,120}\/(?:embed\/)?$/;

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

const isId = value => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const isSessionKey = value => typeof value === "string" && value.length > 0 && value.length <= 512;

async function documents(request, db, headers, reply, path) {
  const [, , id, action] = path.split("/");
  if (id && !isId(id)) return reply({ error: "文档不存在" }, 404);
  if (!id && request.method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, title, COALESCE(updated_at, created_at) AS updated_at FROM discussion_documents ORDER BY updated_at DESC, id"
    ).all();
    return reply(results);
  }
  if (id && request.method === "GET") {
    if (action === "content") {
      const row = await db.prepare("SELECT content FROM discussion_documents WHERE id = ?").bind(id).first();
      if (!row) return reply({ error: "文档不存在" }, 404);
      return new Response(row.content ? Uint8Array.from(row.content) : "<p></p>", {
        headers: { ...headers, "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff" },
      });
    }
    const row = await db.prepare("SELECT id, title, edit_key, view_key FROM discussion_documents WHERE id = ?")
      .bind(id).first();
    return row ? reply(row) : reply({ error: "文档不存在" }, 404);
  }
  if (request.headers.get("Origin") !== wikiOrigin) return reply({ error: "请从 Wiki 操作" }, 403);
  if (id && action === "content" && request.method === "PUT") {
    const session = request.headers.get("X-Discussion-Session");
    if (!isSessionKey(session)) return reply({ error: "协作会话无效" }, 400);
    const reader = request.body?.getReader();
    if (!reader) return reply({ error: "正文为空" }, 400);
    const chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_000_000) {
        await reader.cancel();
        return reply({ error: "文档超过 1 MB，无法保存" }, 413);
      }
      chunks.push(value);
    }
    const content = await new Blob(chunks).arrayBuffer();
    const result = await db.prepare("UPDATE discussion_documents SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND edit_key = ?")
      .bind(content, id, session).run();
    return result.meta.changes ? reply({ saved: true }) : reply({ error: "协作会话已更新，请重新打开文档" }, 409);
  }
  if (!["POST", "PATCH", "DELETE"].includes(request.method)) return reply({ error: "请求方法无效" }, 405);
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
    return reply({ error: "请求格式无效" }, 415);
  }
  const raw = await request.text();
  if (raw.length > 4096) return reply({ error: "请求过长" }, 413);
  let data;
  try { data = JSON.parse(raw); } catch { return reply({ error: "请求格式无效" }, 400); }
  if (id && action === "session" && request.method === "POST") {
    const old = data?.old ?? "";
    if ((old !== "" && !isSessionKey(old)) || !isSessionKey(data?.edit) || !isSessionKey(data?.view)) {
      return reply({ error: "协作会话无效" }, 400);
    }
    await db.prepare("UPDATE discussion_documents SET edit_key = ?, view_key = ? WHERE id = ? AND edit_key = ?")
      .bind(data.edit, data.view, id, old).run();
    const row = await db.prepare("SELECT edit_key, view_key FROM discussion_documents WHERE id = ?").bind(id).first();
    return row ? reply(row) : reply({ error: "文档不存在" }, 404);
  }
  if (id && !action && request.method === "DELETE") {
    if (!isId(data?.key)) return reply({ error: "删除凭据无效" }, 400);
    const result = await db.prepare("DELETE FROM discussion_documents WHERE id = ? AND rename_hash = ?")
      .bind(id, await hash(data.key)).run();
    return result.meta.changes ? reply({ deleted: true }) : reply({ error: "没有删除权限或文档已删除" }, 403);
  }
  const title = typeof data?.title === "string" ? data.title.trim() : "";
  if (!title || title.length > 100 || !isId(data?.key)) return reply({ error: "标题或创建凭据无效" }, 400);
  const renameHash = await hash(data.key);
  if (!id && request.method === "POST" && isId(data.id)) {
    await db.prepare("INSERT INTO discussion_documents (id, title, rename_hash) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .bind(data.id, title, renameHash).run();
    const row = await db.prepare("SELECT id, title FROM discussion_documents WHERE id = ? AND rename_hash = ?")
      .bind(data.id, renameHash).first();
    return row ? reply(row, 201) : reply({ error: "无法创建文档" }, 409);
  }
  if (id && !action && request.method === "PATCH") {
    const result = await db.prepare("UPDATE discussion_documents SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND rename_hash = ?")
      .bind(title, id, renameHash).run();
    return result.meta.changes ? reply({ title }) : reply({ error: "没有重命名权限" }, 403);
  }
  return reply({ error: "请求方法无效" }, 405);
}

export default {
  async fetch(request, env) {
    const headers = {
      "Access-Control-Allow-Origin": wikiOrigin,
      "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Discussion-Session",
      "Cache-Control": "no-store",
    };
    const reply = (value, status = 200) => Response.json(value, { status, headers });
    const path = new URL(request.url).pathname;
    const isDocument = /^\/documents(?:\/[^/]+(?:\/(?:content|session))?)?$/.test(path);
    if (path !== "/discussions" && !isDocument) return reply({ error: "页面不存在" }, 404);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    try {
      if (isDocument) return await documents(request, env.DB, headers, reply, path);
      if (request.method === "GET") {
        const { results } = await env.DB.prepare(
          "SELECT id, title, view_url, edit_url, COALESCE(updated_at, created_at) AS updated_at FROM discussions ORDER BY updated_at DESC, id"
        ).all();
        return reply(results);
      }
      if (!["POST", "PATCH", "DELETE"].includes(request.method)) return reply({ error: "请求方法无效" }, 405);
      if (request.headers.get("Origin") !== wikiOrigin) return reply({ error: "请从 Wiki 操作" }, 403);
      if (!request.headers.get("Content-Type")?.startsWith("application/json")) {
        return reply({ error: "请求格式无效" }, 415);
      }
      const raw = await request.text();
      if (raw.length > 2048) return reply({ error: "请求过长" }, 413);
      let data;
      try { data = JSON.parse(raw); } catch { return reply({ error: "请求格式无效" }, 400); }
      if (request.method === "DELETE") {
        if (!isId(data?.id) || !isId(data?.key)) return reply({ error: "删除凭据无效" }, 400);
        const result = await env.DB.prepare("DELETE FROM discussions WHERE id = ? AND rename_hash = ?")
          .bind(data.id, await hash(data.key)).run();
        return result.meta.changes ? reply({ deleted: true }) : reply({ error: "没有删除权限或文档已删除" }, 403);
      }
      const title = typeof data?.title === "string" ? data.title.trim() : "";
      if (!title || title.length > 100) return reply({ error: "标题须为 1 到 100 个字符" }, 400);
      if (typeof data.key !== "string" || !/^[a-f0-9-]{36}$/.test(data.key)) {
        return reply({ error: "重命名凭据无效" }, 400);
      }
      const renameHash = await hash(data.key);
      if (request.method === "PATCH") {
        const result = await env.DB.prepare("UPDATE discussions SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND rename_hash = ?")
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
