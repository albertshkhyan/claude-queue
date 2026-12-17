// Claude Queue dashboard. No framework, no build step. All task text is rendered with textContent (never innerHTML).
"use strict";
(() => {
  const TOKEN_KEY = "cq-token";
  const m = location.hash.match(/token=([a-f0-9]{32,})/);
  if (m) { sessionStorage.setItem(TOKEN_KEY, m[1]); history.replaceState(null, "", location.pathname); }
  const token = sessionStorage.getItem(TOKEN_KEY) || "";
  const $ = (id) => document.getElementById(id);

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return el;
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  let S = null;
  let selected = null;
  let openId = null;

  const fmtDur = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  };
  const projName = (p) => (p || "").split("/").pop();

  function card(t, opts = {}) {
    const parts = [];
    if (!$("project").value) parts.push(projName(t.project_path));
    let elapsed = null;
    if (t.status === "RUNNING" || t.status === "VERIFYING") { elapsed = h("span", { class: "elapsed", "data-start": t.started_at }, fmtDur(Date.now() - t.started_at)); parts.push(t.activity || t.status.toLowerCase()); }
    else if (t.blocked_reason) parts.push(t.blocked_reason);
    else if (t.error) parts.push(t.error.split("\n")[0]);
    else if (t.summary) parts.push(t.summary.split("\n")[0]);
    if (t.depends_on && t.depends_on.length && !t.blocked_reason) parts.push(`after #${t.depends_on.join(", #")}`);
    const holder = t.status === "PENDING" && S && S.attention.find((a) => a.status === "WAITING_FOR_APPROVAL" && a.project_path === t.project_path);
    if (holder) parts.push(`held until #${holder.id} is approved`);
    else if (t.status === "PENDING" && S && S.interactiveBusy.includes(t.project_path)) parts.push("waits for your interactive session");
    const meta = [];
    parts.forEach((p, i) => { if (i) meta.push(" · "); if (elapsed && p === (t.activity || t.status.toLowerCase())) meta.push(elapsed, " · "); meta.push(p); });
    const el = h("div", { class: `card s-${t.status}${selected === t.id ? " sel" : ""}`, tabindex: 0, "data-id": t.id, draggable: opts.drag ? "true" : null, onclick: () => openTask(t.id) },
      h("div", { class: "top" },
        (t.status === "RUNNING" || t.status === "VERIFYING") ? h("span", { class: "dot", "aria-hidden": "true" }) : null,
        h("span", { class: "id" }, "#" + t.id),
        h("span", { class: "title", title: t.title }, t.title),
        h("span", { class: "st" }, t.status.replace(/_/g, " ").toLowerCase())),
      h("div", { class: "meta" }, ...meta));
    if (opts.drag) wireDrag(el, t);
    return el;
  }

  function fill(id, tasks, opts) {
    const box = $(id);
    box.replaceChildren(...(tasks.length ? tasks.map((t) => card(t, opts)) : [h("div", { class: "empty" }, opts && opts.empty || "Nothing here")]));
  }

  let dragId = null;
  function wireDrag(el, t) {
    el.addEventListener("dragstart", () => { dragId = t.id; el.classList.add("dragging"); });
    el.addEventListener("dragend", () => { el.classList.remove("dragging"); document.querySelectorAll(".dropbefore").forEach((x) => x.classList.remove("dropbefore")); });
    el.addEventListener("dragover", (e) => { e.preventDefault(); el.classList.add("dropbefore"); });
    el.addEventListener("dragleave", () => el.classList.remove("dropbefore"));
    el.addEventListener("drop", async (e) => {
      e.preventDefault();
      el.classList.remove("dropbefore");
      if (!dragId || dragId === t.id) return;
      const dragged = S.queued.find((x) => x.id === dragId);
      if (!dragged || dragged.project_path !== t.project_path) { flash("Tasks can only be reordered within the same project"); return; }
      const sameProject = S.queued.filter((x) => x.project_path === t.project_path && x.id !== dragId);
      const pos = sameProject.findIndex((x) => x.id === t.id) + 1;
      try { await api(`/api/task/${dragId}/move`, { position: pos }); } catch (err) { flash(err.message); }
      refresh();
    });
  }

  function flash(msg) {
    const b = $("banner");
    b.textContent = msg; b.hidden = false;
    clearTimeout(flash.t); flash.t = setTimeout(() => render(), 6000);
  }

  function render() {
    if (!S) return;
    const w = $("worker");
    w.textContent = S.worker.online ? "Worker: online" : "Worker: offline";
    w.className = "pill " + (S.worker.online ? "ok" : "bad");
    const q = $("qstate");
    const limited = S.usageLimitedUntil && S.usageLimitedUntil > Date.now();
    q.textContent = S.paused ? "Paused" : limited ? "Usage limit" : S.settings.auto ? "Auto" : "Manual start";
    q.className = "pill " + (S.paused || limited ? "warn" : "ok");
    $("pauseBtn").textContent = S.paused ? "Resume" : "Pause";
    $("startBtn").hidden = S.worker.online;
    $("autoT").checked = S.settings.auto; $("verifyT").checked = S.settings.verify; $("onErrorT").value = S.settings.onError;
    const banner = [];
    if (S.paused) banner.push(`Queue paused: ${S.pausedReason || "by user"}`);
    if (limited) banner.push(`Usage limit: waiting until ${new Date(S.usageLimitedUntil).toLocaleTimeString()}`);
    if (S.interactiveBusy.length) banner.push(`Waiting for your interactive Claude session in ${S.interactiveBusy.map(projName).join(", ")}`);
    if (!token) banner.push("No access token: open the dashboard with `cq dashboard`.");
    $("banner").textContent = banner.join(" · "); $("banner").hidden = !banner.length;

    const sel = $("project"); const cur = sel.value;
    sel.replaceChildren(h("option", { value: "" }, "All projects"), ...S.projects.map((p) => h("option", { value: p.path }, `${p.name} (${(p.queued || 0) + (p.running || 0)})`)));
    sel.value = cur;
    $("projectList").replaceChildren(...S.projects.map((p) => h("option", { value: p.path })));

    fill("active", S.active, { empty: S.worker.online ? "Idle" : "Worker offline" });
    fill("queued", S.queued, { drag: true, empty: "Queue is empty" });
    fill("attention", S.attention, { empty: "All clear" });
    if (!searchResults) { $("doneTitle").textContent = "Completed"; fill("done", S.done, { empty: "No finished tasks yet" }); }
  }

  let searchResults = null;
  async function refresh() {
    try {
      S = await api("/api/state" + ($("project").value ? "?project=" + encodeURIComponent($("project").value) : ""));
      render();
      if (openId) openTask(openId, true);
    } catch (e) { flash(e.message); }
  }

  async function openTask(id, quiet) {
    openId = id; selected = id;
    let t;
    try { t = await api(`/api/task/${id}`); } catch (e) { if (!quiet) flash(e.message); return; }
    $("dTitle").textContent = `#${t.id} ${t.title}`;
    const body = [];
    body.push(h("div", { class: "kv" },
      h("div", {}, "Status"), h("div", {}, t.status + (t.wait_kind ? ` (${t.wait_kind})` : "")),
      h("div", {}, "Project"), h("div", {}, t.project_path),
      h("div", {}, "Mode / scope"), h("div", {}, `${t.mode} · ${t.scope} · verify ${t.verify_policy}`),
      h("div", {}, "Attempts"), h("div", {}, `${t.attempt} (auto-retries ${t.retry_count}/${t.max_retries})`),
      t.started_at ? h("div", {}, "Elapsed") : null, t.started_at ? h("div", {}, fmtDur((t.completed_at || Date.now()) - t.started_at)) : null,
      t.depends_on.length ? h("div", {}, "Depends on") : null, t.depends_on.length ? h("div", {}, t.depends_on.map((d) => "#" + d).join(", ")) : null,
      t.session_id ? h("div", {}, "Session") : null, t.session_id ? h("div", {}, t.session_id) : null,
      t.usage_json ? h("div", {}, "Usage") : null, t.usage_json ? h("div", {}, usageText(t.usage_json)) : null));
    if (t.blocked_reason || t.error) body.push(h("h4", {}, "Why it stopped"), h("pre", {}, [t.blocked_reason, t.error].filter(Boolean).join("\n\n")));
    const btns = [];
    const act = (label, path, payload, confirmMsg) => h("button", { onclick: async () => {
      if (confirmMsg && !confirm(confirmMsg)) return;
      try { await api(`/api/task/${t.id}/${path}`, payload || {}); refresh(); } catch (e) { flash(e.message); }
    } }, label);
    if (t.status === "WAITING_FOR_APPROVAL") {
      if (t.wait_kind === "question" || t.wait_kind === "permission") {
        const ans = h("textarea", { rows: 3, placeholder: "Answer / instruction sent to the same session" });
        body.push(h("h4", {}, "Your answer"), ans);
        btns.push(h("button", { class: "primary", onclick: async () => { try { await api(`/api/task/${t.id}/approve`, { answer: ans.value }); refresh(); } catch (e) { flash(e.message); } } }, "Send & continue"));
      } else if (t.wait_kind === "manual") btns.push(act("Approve & run", "approve"));
      if (t.wait_kind === "review") btns.push(act("Accept as done", "accept"), act("Run again", "retry"));
    }
    if (["FAILED", "INTERRUPTED", "BLOCKED"].includes(t.status)) btns.push(act("Retry", "retry"));
    if (["FAILED", "INTERRUPTED"].includes(t.status)) btns.push(act("Accept as done", "accept", null, "Mark this task COMPLETED after your own review?"));
    if (["PENDING", "WAITING_FOR_DEPENDENCY"].includes(t.status)) btns.push(act("Hold", "hold"), act("Move to top", "priority", { priority: "urgent" }));
    if (t.status === "PAUSED") btns.push(act("Release", "release"));
    if (["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED", "BLOCKED", "WAITING_FOR_APPROVAL", "FAILED", "INTERRUPTED"].includes(t.status)) btns.push(act("Skip", "skip"), act("Remove", "remove", null, "Remove this task from the queue?"));
    if (t.status === "RUNNING" || t.status === "VERIFYING") btns.push(act("Cancel", "cancel", null, "Stop Claude on this task? Changes made so far are kept."));
    if (btns.length) body.push(h("div", { class: "btns" }, btns));

    const editable = ["PENDING", "WAITING_FOR_DEPENDENCY", "PAUSED", "BLOCKED", "WAITING_FOR_APPROVAL", "FAILED", "INTERRUPTED"].includes(t.status);
    body.push(h("h4", {}, "Prompt"));
    if (editable) {
      const ta = h("textarea", { rows: 6 }); ta.value = t.prompt;
      body.push(ta, h("div", { class: "btns" }, h("button", { onclick: async () => { try { await api(`/api/task/${t.id}/edit`, { prompt: ta.value }); refresh(); } catch (e) { flash(e.message); } } }, "Save prompt")));
    } else body.push(h("pre", {}, t.prompt));
    if (t.attachments.length) body.push(h("h4", {}, "Attachments"), h("pre", {}, t.attachments.map((a) => `${a.original_path}\n  → ${a.stored_path} (${a.size} bytes)`).join("\n")));
    const rep = t.report_json ? JSON.parse(t.report_json) : null;
    if (rep) {
      body.push(h("h4", {}, `Completion report · ${rep.outcome}`), h("pre", {}, [rep.summary,
        rep.remaining_issues.length ? "\nRemaining: " + rep.remaining_issues.join("; ") : "",
        rep.blockers.length ? "\nBlockers: " + rep.blockers.join("; ") : "",
        rep.next_actions.length ? "\nNext: " + rep.next_actions.join("; ") : "",
        rep.verification.length ? "\nClaude's own checks: " + rep.verification.map((v) => `${v.name}=${v.result}`).join(", ") : ""].join("")));
    } else if (t.summary) body.push(h("h4", {}, "Final message"), h("pre", {}, t.summary));
    const ver = t.verification_json ? JSON.parse(t.verification_json) : null;
    if (ver) {
      body.push(h("h4", {}, "Independent verification"));
      if (!ver.checks.length) body.push(h("div", { class: "chk" }, "No automated checks ran."));
      for (const c of ver.checks) body.push(h("div", { class: "chk " + c.status }, `${c.status.toUpperCase()}  ${c.command}  (${fmtDur(c.durationMs)})`), c.status !== "pass" ? h("pre", {}, c.outputTail) : null);
      if (ver.notes.length) body.push(h("pre", {}, ver.notes.join("\n")));
    }
    const changed = t.changed_files_json ? JSON.parse(t.changed_files_json) : null;
    if (changed) body.push(h("h4", {}, `Changed files (git) · ${changed.length}`), h("pre", {}, changed.join("\n") || "none"));
    body.push(h("h4", {}, "History"), ...t.events.map((e) => h("div", { class: "ev" }, new Date(e.at).toLocaleTimeString(), " ", h("b", {}, e.kind), e.from_status || e.to_status ? ` ${e.from_status || ""} → ${e.to_status || ""}` : "", e.message ? ` · ${e.message}` : "")));
    if (t.attempt > 0) {
      const logPre = h("pre", {}, "…");
      body.push(h("h4", {}, `Execution log · attempt ${t.attempt}`), logPre);
      api(`/api/task/${t.id}/log`).then((l) => { logPre.textContent = summarizeLog(l.text) || "(empty)"; logPre.scrollTop = logPre.scrollHeight; }).catch((e) => { logPre.textContent = e.message; });
    }
    $("dBody").replaceChildren(...body.filter(Boolean));
    $("drawer").hidden = false;
    if (!quiet) render();
  }

  function usageText(j) {
    try { const u = JSON.parse(j); return [u.numTurns != null ? `${u.numTurns} turns` : "", u.durationMs ? fmtDur(u.durationMs) : "", u.costUsd != null ? `cost reported $${u.costUsd.toFixed(2)}` : "", u.usage && u.usage.output_tokens != null ? `${u.usage.output_tokens} output tokens` : ""].filter(Boolean).join(" · ") || "n/a"; }
    catch { return "n/a"; }
  }

  function summarizeLog(raw) {
    const out = [];
    for (const l of raw.split("\n")) {
      if (!l.trim()) continue;
      let e; try { e = JSON.parse(l); } catch { out.push(l.slice(0, 300)); continue; }
      if (e.cq) { out.push(`[queue] ${e.cq}${e.reason ? " " + e.reason : ""}${e.errorKind ? " " + e.errorKind : ""}${e.text ? " " + String(e.text).slice(0, 300) : ""}`); continue; }
      if (e.type === "assistant") for (const c of (e.message && e.message.content) || []) {
        if (c.type === "text") out.push("claude: " + c.text.slice(0, 1200));
        if (c.type === "tool_use") out.push(`→ ${c.name} ${JSON.stringify(c.input).slice(0, 240)}`);
      }
      else if (e.type === "result") out.push(`[result] ${e.subtype} · ${e.num_turns ?? "?"} turns`);
      else if (e.type === "system" && e.subtype === "init") out.push(`[session ${e.session_id}]`);
    }
    return out.join("\n");
  }

  function closeDrawer() { $("drawer").hidden = true; openId = null; }
  $("dClose").onclick = closeDrawer;

  // ---- add dialog
  $("addBtn").onclick = () => {
    $("addErr").textContent = "";
    if (!$("fProject").value) $("fProject").value = $("project").value || (S && S.projects[0] ? S.projects[0].path : "");
    $("addDlg").showModal(); $("fPrompt").focus();
  };
  $("addForm").addEventListener("submit", async (e) => {
    if (e.submitter && e.submitter.value === "cancel") return;
    e.preventDefault();
    const files = await Promise.all([...$("fFiles").files].map((f) => new Promise((res, rej) => {
      const r = new FileReader(); r.onload = () => res({ name: f.name, data: String(r.result).split(",")[1] || "" }); r.onerror = rej; r.readAsDataURL(f);
    })));
    try {
      await api("/api/tasks", {
        project: $("fProject").value.trim(), prompt: $("fPrompt").value, priority: $("fPriority").value || undefined,
        scope: $("fScope").value || undefined, mode: $("fMode").value,
        after: $("fAfter").value.split(/[,\s]+/).filter(Boolean).map((x) => Number(x.replace("#", ""))), files,
      });
      $("fPrompt").value = ""; $("fAfter").value = ""; $("fFiles").value = "";
      $("addDlg").close(); refresh();
    } catch (err) { $("addErr").textContent = err.message; }
  });

  $("pauseBtn").onclick = async () => { try { await api(S.paused ? "/api/queue/resume" : "/api/queue/pause", {}); refresh(); } catch (e) { flash(e.message); } };
  $("startBtn").onclick = async () => { try { const r = await api("/api/queue/start", {}); flash(r.message); refresh(); } catch (e) { flash(e.message); } };
  $("autoT").onchange = (e) => api("/api/settings", { auto: e.target.checked }).then(refresh, (x) => flash(x.message));
  $("verifyT").onchange = (e) => api("/api/settings", { verify: e.target.checked }).then(refresh, (x) => flash(x.message));
  $("onErrorT").onchange = (e) => api("/api/settings", { onError: e.target.value }).then(refresh, (x) => flash(x.message));
  $("project").onchange = () => { searchResults = null; refresh(); };
  $("search").addEventListener("input", async (e) => {
    const q = e.target.value.trim();
    if (!q) { searchResults = null; render(); return; }
    try {
      searchResults = await api("/api/history?q=" + encodeURIComponent(q) + ($("project").value ? "&project=" + encodeURIComponent($("project").value) : ""));
      $("doneTitle").textContent = `Search: ${searchResults.length} result(s)`;
      fill("done", searchResults, { empty: "No matches" });
    } catch (err) { flash(err.message); }
  });

  // ---- keyboard
  document.addEventListener("keydown", (e) => {
    const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (e.key === "Escape") { if (!$("drawer").hidden) closeDrawer(); return; }
    if (typing) return;
    if (e.key === "n") { e.preventDefault(); $("addBtn").click(); }
    else if (e.key === "/") { e.preventDefault(); $("search").focus(); }
    else if (e.key === "p") $("pauseBtn").click();
    else if (e.key === "j" || e.key === "k") {
      const cards = [...document.querySelectorAll(".card")];
      if (!cards.length) return;
      let i = cards.findIndex((c) => Number(c.dataset.id) === selected);
      i = e.key === "j" ? Math.min(cards.length - 1, i + 1) : Math.max(0, i - 1);
      selected = Number(cards[i].dataset.id);
      cards.forEach((c) => c.classList.toggle("sel", Number(c.dataset.id) === selected));
      cards[i].focus();
    } else if (e.key === "Enter" && selected) openTask(selected);
  });

  // ---- live updates (SSE over fetch so the token stays in a header)
  async function stream() {
    for (;;) {
      try {
        const res = await fetch("/api/events", { headers: { Authorization: "Bearer " + token } });
        if (!res.ok) throw new Error("events " + res.status);
        const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = "";
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); if (chunk.startsWith("event: change")) refresh(); }
        }
      } catch { /* reconnect */ }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  setInterval(() => document.querySelectorAll(".elapsed").forEach((el) => { el.textContent = fmtDur(Date.now() - Number(el.dataset.start)); }), 1000);
  refresh();
  stream();
})();
