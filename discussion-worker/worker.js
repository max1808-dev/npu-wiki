const wikiOrigin = "https://max1808-dev.github.io";
const padURL = /^https:\/\/cryptpad\.fr\/pad\/#\/2\/pad\/(view|edit)\/[A-Za-z0-9_-]{15,120}\/(?:embed\/)?$/;

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

const isId = value => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const isSessionKey = value => typeof value === "string" && value.length > 0 && value.length <= 512;

const repository = "max1808-dev/npu-wiki";
const githubBranch = "main";

function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

async function syncGitHub(token, row, removing) {
  const path = `设计讨论/_wiki-sync/${row.id}.md`;
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const endpoint = `https://api.github.com/repos/${repository}/contents/${encodedPath}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "NPU-Wiki-discussion-sync",
    "Content-Type": "application/json",
  };
  const marker = `<!-- npu-wiki-discussion:${row.id} -->\n`;
  const response = await fetch(`${endpoint}?ref=${githubBranch}`, { headers, signal: AbortSignal.timeout(10000) });
  let sha;
  let existing;
  if (response.ok) {
    const file = await response.json();
    existing = file.content?.replace(/\s/g, "");
    if (file.type !== "file" || file.encoding !== "base64" || !existing ||
        !atob(existing.slice(0, Math.ceil(marker.length / 3) * 4)).startsWith(marker)) {
      throw new Error("GitHub 同路径已有其他文件，操作已停止。");
    }
    sha = file.sha;
  } else if (response.status !== 404) {
    throw new Error("无法读取 GitHub 备份，请检查 Worker 的仓库写入授权。");
  }

  const url = `https://github.com/${repository}/blob/${githubBranch}/${encodedPath}`;
  if (removing && !sha) return { url };
  let content;
  if (!removing) {
    const title = row.title.replace(/[\r\n]/g, " ").replace(/[\\`*_{}\[\]<>()#!]/g, "\\$&");
    const body = row.content ? new TextDecoder().decode(Uint8Array.from(row.content)) : "";
    content = base64(`${marker}# ${title}\n\n${body}\n`);
    if (existing === content) return { url, unchanged: true };
  }
  const result = await fetch(endpoint, {
    method: removing ? "DELETE" : "PUT",
    headers,
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      message: `docs: ${removing ? "remove" : "sync"} wiki discussion ${row.id}`,
      branch: githubBranch, sha, content,
    }),
  });
  if (!result.ok) throw new Error(`GitHub 未完成${removing ? "删除" : "同步"}，请稍后重试（HTTP ${result.status}）。`);
  return { url };
}

async function manageGitHub(env, id, key, removing, reply) {
  const db = env.DB;
  const owner = await hash(key);
  const lock = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const locked = await db.prepare(
    "UPDATE discussion_documents SET github_lock = ?, github_lock_until = ? WHERE id = ? AND rename_hash = ? AND (github_lock_until IS NULL OR github_lock_until < ?)"
  ).bind(lock, now + 120, id, owner, now).run();
  if (!locked.meta.changes) {
    const row = await db.prepare("SELECT id FROM discussion_documents WHERE id = ? AND rename_hash = ?").bind(id, owner).first();
    return row ? reply({ error: "这篇文档正在同步或删除，请稍后重试。" }, 409)
      : reply({ error: "没有管理权限或文档已删除" }, 403);
  }
  try {
    const row = await db.prepare("SELECT id, title, content, github_sync_started FROM discussion_documents WHERE id = ? AND github_lock = ?")
      .bind(id, lock).first();
    if (!removing || row.github_sync_started) {
      if (!env.DISCUSSION_GITHUB_TOKEN) return reply({ error: "Worker 尚未配置 GitHub 同步授权。" }, 503);
      if (!removing && !row.github_sync_started) {
        // Record intent before the network request so even an interrupted sync can be cleaned up.
        await db.prepare("UPDATE discussion_documents SET github_sync_started = 1 WHERE id = ? AND github_lock = ?")
          .bind(id, lock).run();
      }
      const result = await syncGitHub(env.DISCUSSION_GITHUB_TOKEN, row, removing);
      if (!removing) return reply(result);
    }
    await db.prepare("DELETE FROM discussion_documents WHERE id = ? AND github_lock = ?").bind(id, lock).run();
    return reply({ deleted: true });
  } catch (error) {
    return reply({ error: error instanceof TypeError || error?.name === "TimeoutError"
      ? "GitHub 连接暂时不可用，请重试。" : error.message }, 502);
  } finally {
    await db.prepare("UPDATE discussion_documents SET github_lock = NULL, github_lock_until = NULL WHERE id = ? AND github_lock = ?")
      .bind(id, lock).run();
  }
}

async function documents(request, env, headers, reply, path) {
  const db = env.DB;
  const [, , id, action] = path.split("/");
  if (id && !isId(id)) return reply({ error: "文档不存在" }, 404);
  if (!id && request.method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, title, COALESCE(updated_at, created_at) AS updated_at FROM discussion_documents ORDER BY updated_at DESC, id"
    ).all();
    return reply(results.map(row => ({ ...row, github_sync_enabled: Boolean(env.DISCUSSION_GITHUB_TOKEN) })));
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
  if (id && ((!action && request.method === "DELETE") || (action === "github" && request.method === "POST"))) {
    if (!isId(data?.key)) return reply({ error: "管理凭据无效" }, 400);
    return manageGitHub(env, id, data.key, request.method === "DELETE", reply);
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
    const isDocument = /^\/documents(?:\/[^/]+(?:\/(?:content|session|github))?)?$/.test(path);
    if (path !== "/discussions" && !isDocument) return reply({ error: "页面不存在" }, 404);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    try {
      if (isDocument) return await documents(request, env, headers, reply, path);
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
