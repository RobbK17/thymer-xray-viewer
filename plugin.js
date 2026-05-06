//Xray Viewer - v1.0.8
// Show structure of a record in a panel or create a record with its contents

const XCOPY_VERSION = "1.0.8";

class Plugin extends AppPlugin {
  onLoad() {
    this._initXcopy();
    this._initRecordStructureView();
  }

  onUnload() {}

  // --------------------------------------------
  // Xcopy: command only
  // --------------------------------------------
  _initXcopy() {
    if (typeof console !== "undefined" && console.log) {
      try { console.log("[XRay Viewer] loaded", XCOPY_VERSION); } catch (_) {}
    }
    this.ui.addCommandPaletteCommand({
      label: "XRay Viewer: Copy record elements",
      icon: "copy",
      onSelected: async () => {
        try {
          const panel = this.ui.getActivePanel?.();
          const src = panel?.getActiveRecord?.();
          const col = panel?.getActiveCollection?.();

          if (!panel || !src) return this._toast("XRay Viewer", "Open a record first.", 2500);
          if (!col) return this._toast("XRay Viewer", "No active collection found.", 3000);

          const srcGuid = String(src.guid);
          const srcName = src.getName?.() || "Untitled";
          const newTitle = `${srcName} (copy)`;

          const dstGuid = col.createRecord(newTitle);
          if (!dstGuid) return this._toast("XRay Viewer", "Could not create destination record.", 3500);

          const dst = await this._getRecordWithRetry(dstGuid, 40, 150);
          if (!dst) {
            this._toast("XRay Viewer", "Destination record not visible yet. Opening it anyway.", 4500);
            panel.navigateTo({
              type: "edit_panel",
              rootId: dstGuid,
              subId: null,
              workspaceGuid: this.getWorkspaceGuid(),
            });
            return;
          }

          const header = await dst.createLineItem(
            null,
            null,
            "text",
            [{ type: "text", text: `COPY from: ${srcName} (${srcGuid})` }],
            null
          );
          const spacer = await dst.createLineItem(null, header || null, "text", [{ type: "text", text: "" }], null);

          await this._copyRecordProperties(src, dst);

          const getRecord = (guid) => {
            let r = this.data?.getRecord?.(guid);
            if (r) return r;
            r = col?.getRecord?.(guid) ?? col?.getRecordByGuid?.(guid);
            if (r) return r;
            const list =
              col?.getRecords?.() ?? col?.getRecordList?.() ?? col?.records?.() ?? col?.items?.();
            if (Array.isArray(list)) {
              const found = list.find((rec) => rec && (String(rec.guid) === String(guid) || String(rec.id) === String(guid)));
              if (found) return found;
            }
            return null;
          };
          await this._copyBodyTreeAndAppendBackrefs(src, dst, spacer || header || null, {
            srcGuid,
            srcName,
            dstGuid: String(dstGuid),
            getRecord,
          });

          panel.navigateTo({
            type: "edit_panel",
            rootId: dstGuid,
            subId: null,
            workspaceGuid: this.getWorkspaceGuid(),
          });

          this._toast("XRay Viewer", `Created: ${newTitle}`, 2500);
        } catch (e) {
          this._toast("XRay Viewer", `Error: ${String(e?.message || e)}`, 7000);
        }
      },
    });
  }

  // --------------------------------------------
  // XRay View: panel type, sidebar, command
  // --------------------------------------------
  _initRecordStructureView() {
    this._structureViewRecordGuid = null;
    this._structureShowTechnicalNodes = false;
    this._structurePanelCtx = null;

    this.ui.registerCustomPanelType("record-structure-view", (panel) => {
      this.renderStructurePanel(panel);
    }, { label: "XRay View" });

    const openStructureView = async () => {
      try {
        const panel = this.ui.getActivePanel();
        const record = panel?.getActiveRecord?.();
        if (!panel || !record) {
          this.ui.addToaster({
            title: "XRay View",
            message: "Open a record first, then try again.",
            dismissible: true,
            autoDestroyTime: 3500,
          });
          return;
        }
        this._structureViewRecordGuid = record.guid;
        const panels = this.ui.getPanels();
        const rightmost = panels.length > 0 ? panels[panels.length - 1] : null;
        const targetPanel = await this.ui.createPanel({ afterPanel: rightmost });
        if (targetPanel) {
          targetPanel.navigateToCustomType("record-structure-view");
          targetPanel.setTitle("XRay View: " + (record.getName() || "Untitled"));
        }
      } catch (e) {
        this.ui.addToaster({
          title: "XRay View",
          message: "Error: " + String(e),
          dismissible: true,
        });
      }
    };

    this.ui.addSidebarItem({
      label: "XRay View",
      icon: "sparkles",
      tooltip: "Visualize all elements in the current record",
      onClick: openStructureView,
    });

    this.ui.addCommandPaletteCommand({
      label: "XRay Viewer: Show record elements",
      icon: "sparkles",
      onSelected: openStructureView,
    });
  }

  // --------------------------------------------
  // Shared: backreferences (used by both xcopy and structure view)
  // --------------------------------------------
  async _getBackreferenceRecordsNative(srcRecord, excludeGuid) {
    try {
      const fn = srcRecord?.getBackReferenceRecords;
      if (typeof fn !== "function") return [];
      const res = await fn.call(srcRecord);
      if (!Array.isArray(res)) return [];
      const ex = excludeGuid != null ? String(excludeGuid) : "";
      return res.filter((r) => r && (r.guid || r.getGuid) && String(r?.guid || r.getGuid?.() || "") !== ex);
    } catch (_) {
      return [];
    }
  }

  _isLinkLikeLine(typeStr) {
    const t = String(typeStr || "").toLowerCase();
    return t === "linkbtn" || t === "link" || t === "linkobj" || t === "ref" || t === "mention";
  }

  _technicalLineTypes() {
    return new Set(["document", "app", "gplugin"]);
  }

  _isTechnicalLineItem(item) {
    return this._technicalLineTypes().has(String(item?.type || "").toLowerCase());
  }

  /** When hiding technical rows, attach children under the nearest non-technical ancestor (or root). */
  _structureDisplayParentGuid(item, itemByGuid, itemGuids) {
    let p = item.parent_guid;
    while (p != null && p !== "" && itemGuids.has(p)) {
      const parentItem = itemByGuid.get(p);
      if (!parentItem || !this._isTechnicalLineItem(parentItem)) return p;
      p = parentItem.parent_guid;
    }
    return "__root__";
  }

  _buildStructureParentMap(items, showTechnical) {
    const itemGuids = new Set(items.map((i) => i.guid));
    const itemByGuid = new Map(items.map((i) => [i.guid, i]));
    const byParent = new Map();
    byParent.set("__root__", []);

    for (const item of items) {
      if (!showTechnical && this._isTechnicalLineItem(item)) continue;

      let pid;
      if (showTechnical) {
        pid =
          item.parent_guid == null || item.parent_guid === "" || !itemGuids.has(item.parent_guid)
            ? "__root__"
            : item.parent_guid;
      } else {
        pid = this._structureDisplayParentGuid(item, itemByGuid, itemGuids);
      }

      if (pid === "__root__" || !itemGuids.has(pid)) {
        byParent.get("__root__").push(item);
      } else {
        if (!byParent.has(pid)) byParent.set(pid, []);
        byParent.get(pid).push(item);
      }
    }
    return byParent;
  }

  _buildStructureSummaryLine(items, showTechnical) {
    const n = items.length;
    let techCount = 0;
    for (const i of items) if (this._isTechnicalLineItem(i)) techCount++;
    if (showTechnical || techCount === 0) return n + " element" + (n === 1 ? "" : "s");
    const visible = n - techCount;
    return (
      visible +
      " element" +
      (visible === 1 ? "" : "s") +
      " · " +
      techCount +
      " technical hidden"
    );
  }

  _buildStructureTreeHtml(items, previewByGuid, showTechnical) {
    const byParent = this._buildStructureParentMap(items, showTechnical);

    const typeInfo = (type) => {
      const map = {
        task: { label: "Task", icon: "☐", class: "rsv-task" },
        text: { label: "Text", icon: "¶", class: "rsv-text" },
        heading: { label: "Heading", icon: "H", class: "rsv-heading" },
        ulist: { label: "Bullet list", icon: "•", class: "rsv-ulist" },
        olist: { label: "Numbered list", icon: "1.", class: "rsv-olist" },
        quote: { label: "Quote", icon: "\u201C\u201D", class: "rsv-quote" },
        block: { label: "Block", icon: "▢", class: "rsv-block" },
        hr: { label: "Divider", icon: "—", class: "rsv-hr" },
        image: { label: "Image", icon: "🖼", class: "rsv-image" },
        file: { label: "File", icon: "📎", class: "rsv-file" },
        ascii_banner: { label: "Banner", icon: "▤", class: "rsv-banner" },
        document: { label: "Document", icon: "◆", class: "rsv-document rsv-technical-type" },
        app: { label: "App", icon: "⚙", class: "rsv-app rsv-technical-type" },
        gplugin: { label: "Plugin", icon: "▣", class: "rsv-gplugin rsv-technical-type" },
      };
      return map[type] || { label: type || "Item", icon: "•", class: "rsv-default" };
    };

    const renderNode = (item, depth) => {
      const info = typeInfo(String(item.type || "").toLowerCase());
      const preview = previewByGuid[item.guid] ?? "";
      const children = byParent.get(item.guid) || [];
      const childHtml = children.map((c) => renderNode(c, depth + 1)).join("");
      const techExtra =
        showTechnical && this._isTechnicalLineItem(item)
          ? '<span class="rsv-tech-badge">technical</span>'
          : "";
      const techClass =
        showTechnical && this._isTechnicalLineItem(item) ? " rsv-node--technical" : "";
      return (
        '<div class="rsv-node ' +
        info.class +
        techClass +
        '" data-depth="' +
        depth +
        '"><div class="rsv-node-header"><span class="rsv-icon">' +
        info.icon +
        '</span><span class="rsv-type">' +
        info.label +
        "</span>" +
        techExtra +
        (preview ? '<span class="rsv-preview">' + this.escapeHtml(preview) + "</span>" : "") +
        '</div>' +
        (childHtml ? '<div class="rsv-children">' + childHtml + "</div>" : "") +
        "</div>"
      );
    };

    const roots = byParent.get("__root__") || [];
    return roots.map((r) => renderNode(r, 0)).join("");
  }

  _refreshStructurePanelTree(element) {
    const ctx = this._structurePanelCtx;
    if (!ctx || !element) return;
    const showTechnical = !!this._structureShowTechnicalNodes;
    const treeEl = element.querySelector(".rsv-tree");
    const summaryLineEl = element.querySelector(".rsv-summary-line");
    if (treeEl) treeEl.innerHTML = this._buildStructureTreeHtml(ctx.items, ctx.previewByGuid, showTechnical);
    if (summaryLineEl) summaryLineEl.textContent = this._buildStructureSummaryLine(ctx.items, showTechnical);
  }

  /**
   * Inline title / URL from structured segment payloads (linkobj {link,title}, ref {guid,title?}, etc.).
   */
  _pickDisplayStringFromLinkObject(obj) {
    if (!obj || typeof obj !== "object") return null;
    const cand =
      (typeof obj.title === "string" && obj.title.trim()) ||
      (typeof obj.name === "string" && obj.name.trim()) ||
      (typeof obj.displayName === "string" && obj.displayName.trim()) ||
      (typeof obj.label === "string" && obj.label.trim()) ||
      (typeof obj.linkText === "string" && obj.linkText.trim()) ||
      (typeof obj.text === "string" && obj.text.trim());
    if (cand && !this._looksLikeId(cand)) return cand;
    const url =
      (typeof obj.link === "string" && obj.link.trim()) ||
      (typeof obj.url === "string" && obj.url.trim()) ||
      (typeof obj.href === "string" && obj.href.trim());
    if (url && !this._looksLikeId(url)) return url;
    return null;
  }

  _guidKeyPriority(key) {
    const k = String(key || "")
      .toLowerCase()
      .replace(/_/g, "");
    if (k === "recordguid" || k === "targetguid") return 0;
    if (k === "rootid" || k === "openrootid" || k === "documentguid" || k === "noteguid" || k === "pageguid") return 1;
    if (k === "recordid" || k === "targetid") return 2;
    if (k.endsWith("guid") && k !== "lineitemguid" && k !== "parentguid") return 3;
    if (k === "guid") return 4;
    if (k === "id") return 5;
    if (k === "lineitemguid" || k === "itemguid" || k === "lineguid") return 9;
    return 50;
  }

  /** Loose filter for strings that might be Thymer record ids (avoids arbitrary prose). */
  _candidateStringMaybeRecordGuid(s) {
    if (typeof s !== "string") return false;
    const t = s.trim();
    if (t.length < 14 || t.length > 96) return false;
    if (/\s/.test(t)) return false;
    if (/^https?:\/\//i.test(t)) return false;
    if (t.toLowerCase() === "link-icons") return false;
    return /^[0-9A-Za-z_-]+$/.test(t) || /^[0-9a-f-]{20,}$/i.test(t);
  }

  /** View ids can be non-guid strings; keep filter broader than record guid filter. */
  _candidateStringMaybeViewId(s) {
    if (typeof s !== "string") return false;
    const t = s.trim();
    if (t.length < 2 || t.length > 120) return false;
    if (/\s/.test(t)) return false;
    if (/^https?:\/\//i.test(t)) return false;
    return /^[0-9A-Za-z._:-]+$/.test(t);
  }

  /** Pull ids from deep-link style strings (query params, encoded segments). */
  _extractGuidLikeTokensFromString(str) {
    const out = [];
    if (typeof str !== "string") return out;
    const paramRe = /(?:^|[?&#])(?:guid|rootid|root_id|recordguid|record_guid)=([^&]+)/gi;
    let m;
    while ((m = paramRe.exec(str))) {
      try {
        const dec = decodeURIComponent(m[1]).trim();
        if (this._candidateStringMaybeRecordGuid(dec)) out.push(dec);
      } catch (_) {}
    }
    return out;
  }

  /**
   * Collect every plausible record identifier on link-like lines, ordered by key confidence.
   * Fixes cases where the first key hit (e.g. generic `id`) is a line-item id while `recordGuid` still resolves.
   */
  _collectLinkTargetIdCandidates(segments, props) {
    const buckets = [];

    const pushId = (id, sort) => {
      const s = String(id || "").trim();
      if (!this._candidateStringMaybeRecordGuid(s)) return;
      buckets.push({ id: s, sort });
    };

    const consider = (key, val) => {
      const kp = this._guidKeyPriority(key);
      if (typeof val === "string") {
        const s = val.trim();
        pushId(s, kp);
        for (const e of this._extractGuidLikeTokensFromString(s)) {
          pushId(e, kp + 0.5);
        }
      }
    };

    const walk = (obj, depth) => {
      if (depth > 8 || !obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) {
        for (const x of obj) walk(x, depth + 1);
        return;
      }
      for (const [k, v] of Object.entries(obj)) {
        consider(k, v);
        if (v && typeof v === "object") walk(v, depth + 1);
      }
    };

    if (props && typeof props === "object") walk(props, 0);
    if (Array.isArray(segments)) {
      for (const seg of segments) walk(seg, 0);
    }

    buckets.sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id));
    const seen = new Set();
    const ordered = [];
    for (const b of buckets) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      ordered.push(b.id);
    }
    return ordered;
  }

  /** Optional collection guid embedded next to record refs — prioritize that collection when resolving titles. */
  _extractCollectionGuidHint(segments, props) {
    const keys = new Set([
      "collectionguid",
      "collection_guid",
      "collectionid",
      "collection_id",
      "parentcollectionguid",
      "plugin_guid",
      "pluginguid",
    ]);

    const walk = (obj, depth) => {
      if (depth > 8 || !obj || typeof obj !== "object") return null;
      if (Array.isArray(obj)) {
        for (const x of obj) {
          const r = walk(x, depth + 1);
          if (r) return r;
        }
        return null;
      }
      for (const [k, v] of Object.entries(obj)) {
        const kl = String(k || "").toLowerCase().replace(/_/g, "");
        if (typeof v === "string" && keys.has(kl) && this._candidateStringMaybeRecordGuid(v)) return v.trim();
        if (v && typeof v === "object") {
          const r = walk(v, depth + 1);
          if (r) return r;
        }
      }
      return null;
    };

    if (props && typeof props === "object") {
      const r = walk(props, 0);
      if (r) return r;
    }
    if (Array.isArray(segments)) {
      for (const seg of segments) {
        const r = walk(seg, 0);
        if (r) return r;
      }
    }
    return null;
  }

  _extractViewIdCandidates(segments, props) {
    const out = [];
    const seen = new Set();
    const add = (v) => {
      const s = String(v || "").trim();
      if (!this._candidateStringMaybeViewId(s)) return;
      if (seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    const fromString = (str) => {
      if (typeof str !== "string") return;
      const re = /(?:^|[?&#])(?:viewid|view_id)=([^&]+)/gi;
      let m;
      while ((m = re.exec(str))) {
        try {
          add(decodeURIComponent(m[1]));
        } catch (_) {}
      }
    };
    const walk = (obj, depth) => {
      if (depth > 8 || !obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) {
        for (const x of obj) walk(x, depth + 1);
        return;
      }
      for (const [k, v] of Object.entries(obj)) {
        const kl = String(k || "").toLowerCase().replace(/_/g, "");
        if (typeof v === "string") {
          if (kl === "viewid" || kl === "viewguid" || kl === "sidebaractionguid") add(v);
          fromString(v);
        } else if (v && typeof v === "object") {
          walk(v, depth + 1);
        }
      }
    };
    if (props && typeof props === "object") walk(props, 0);
    if (Array.isArray(segments)) for (const seg of segments) walk(seg, 0);
    return out;
  }

  _viewTypeLabel(t) {
    const x = String(t || "").toLowerCase();
    if (x === "board") return "Board";
    if (x === "table") return "Table";
    if (x === "gallery") return "Gallery";
    if (x === "calendar") return "Calendar";
    if (x === "record") return "Record";
    if (!x) return "View";
    return x.charAt(0).toUpperCase() + x.slice(1);
  }

  /** Build per-render indexes used by record/view/plugin resolvers. */
  _buildCollectionResolutionContext(collections) {
    const list = Array.isArray(collections) ? collections : [];
    const byGuid = new Map();
    const viewById = new Map();
    const sidebarByGuid = new Map();
    for (const col of list) {
      const colGuid = String(col?.getGuid?.() || "");
      if (colGuid) byGuid.set(colGuid, col);
      const colName = col?.getName?.() || col?.name || null;
      const cfg = col?.getConfiguration?.();
      const views = Array.isArray(cfg?.views) ? cfg.views : [];
      for (const v of views) {
        const id = String(v?.id || "");
        if (!id || viewById.has(id)) continue;
        const label = v.label || v.name || this._viewTypeLabel(v.type);
        viewById.set(id, { label: String(label || "View"), collectionName: colName || null });
      }
      const sbGuid = String(cfg?.sidebar_action?.guid || "");
      if (sbGuid && !sidebarByGuid.has(sbGuid)) {
        const action = String(cfg?.sidebar_action?.action || "");
        const label = action ? this._viewTypeLabel(action) : "Sidebar";
        sidebarByGuid.set(sbGuid, { label: String(label), collectionName: colName || null });
      }
    }
    return { collections: list, byGuid, viewById, sidebarByGuid };
  }

  async _resolveViewInfoForLink(segments, props, viewCache, resolutionCtx) {
    const viewIds = this._extractViewIdCandidates(segments, props);
    const guidCandidates = this._collectLinkTargetIdCandidates(segments, props);
    const idsToTry = [...viewIds, ...guidCandidates.filter((g) => !viewIds.includes(g))];
    if (!idsToTry.length) return null;
    const hint = this._extractCollectionGuidHint(segments, props);
    const collections =
      resolutionCtx?.collections ||
      (await this.data?.getAllCollections?.());
    if (!Array.isArray(collections) || !collections.length) return null;

    let ordered = collections;
    if (hint) {
      ordered = [...collections].sort((a, b) => {
        const ag = String(a?.getGuid?.() || "") === String(hint) ? 0 : 1;
        const bg = String(b?.getGuid?.() || "") === String(hint) ? 0 : 1;
        return ag - bg;
      });
    }

    for (const viewId of idsToTry) {
      if (viewCache?.has(viewId)) {
        const cached = viewCache.get(viewId);
        if (cached) return cached;
        continue;
      }
      if (resolutionCtx?.viewById?.has(viewId)) {
        const found = resolutionCtx.viewById.get(viewId);
        if (viewCache) viewCache.set(viewId, found);
        return found;
      }
      if (resolutionCtx?.sidebarByGuid?.has(viewId)) {
        const found = resolutionCtx.sidebarByGuid.get(viewId);
        if (viewCache) viewCache.set(viewId, found);
        return found;
      }
      let found = null;
      for (const col of ordered) {
        const cfg = col?.getConfiguration?.();
        const views = Array.isArray(cfg?.views) ? cfg.views : [];
        const match = views.find((v) => String(v?.id || "") === String(viewId));
        if (match) {
          const label = match.label || match.name || this._viewTypeLabel(match.type);
          const collectionName = col.getName?.() || col.name || null;
          found = { label: String(label || "View"), collectionName: collectionName || null };
          break;
        }
        if (String(cfg?.sidebar_action?.guid || "") === String(viewId)) {
          const action = String(cfg?.sidebar_action?.action || "");
          const label = action ? this._viewTypeLabel(action) : "Sidebar";
          const collectionName = col.getName?.() || col.name || null;
          found = { label: String(label), collectionName: collectionName || null };
          break;
        }
      }
      if (viewCache) viewCache.set(viewId, found);
      if (found) return found;
    }
    return null;
  }

  _resolvePluginInfoForGuid(guid, pluginCache) {
    const g = String(guid || "").trim();
    if (!g) return null;
    if (pluginCache?.has(g)) return pluginCache.get(g);
    let info = null;
    try {
      const plugin = this.data?.getPluginByGuid?.(g);
      if (plugin) {
        const name = plugin.getName?.() || plugin.name || null;
        if (name && !this._looksLikeId(name)) {
          info = { name: String(name), kind: "plugin" };
        }
      }
    } catch (_) {}
    if (pluginCache) pluginCache.set(g, info);
    return info;
  }

  async _resolveBestRecordInfoForLink(segments, props, cache, resolutionCtx, searchCtx) {
    const hint = this._extractCollectionGuidHint(segments, props);
    const candidates = this._collectLinkTargetIdCandidates(segments, props);
    for (const cid of candidates) {
      let info = cache?.get(cid);
      if (info === undefined) {
        info = await this._resolveGuidToRecordInfo(cid, hint, { resolutionCtx, searchCtx });
        if (cache) cache.set(cid, info);
      } else if ((!info || !info.name || this._looksLikeId(info.name)) && hint) {
        info = await this._resolveGuidToRecordInfo(cid, hint, { resolutionCtx, searchCtx });
        if (cache) cache.set(cid, info);
      }
      if (info?.name && !this._looksLikeId(info.name)) {
        return { kind: "record", label: info.name, collectionName: info.collectionName || null, matchedGuid: cid };
      }
    }
    return { kind: "unknown", label: null, collectionName: null, matchedGuid: candidates[0] || null };
  }

  /** Plain snippet from one segment for previews (never "[object Object]"). */
  _segmentToPlainSnippet(seg) {
    if (!seg || typeof seg !== "object") return "";
    if (typeof seg.text === "string") return seg.text;
    if (seg.text && typeof seg.text === "object") {
      const fromObj = this._pickDisplayStringFromLinkObject(seg.text);
      if (fromObj) return fromObj;
    }
    const cand =
      (typeof seg.label === "string" && seg.label) ||
      (typeof seg.title === "string" && seg.title) ||
      (seg.obj && (seg.obj.displayName || seg.obj.title || seg.obj.name || seg.obj.url || seg.obj.href || seg.obj.link));
    return typeof cand === "string" ? cand : "";
  }

  /** Build guid → resolved record info (or null); dedupes concurrent resolves per guid. */
  async _buildGuidRecordInfoCache(guids) {
    const cache = new Map();
    const inflight = new Map();
    const resolveOne = async (g) => {
      const key = String(g);
      if (cache.has(key)) return cache.get(key);
      if (inflight.has(key)) return inflight.get(key);
      const p = this._resolveGuidToRecordInfo(key).then((info) => {
        cache.set(key, info);
        inflight.delete(key);
        return info;
      });
      inflight.set(key, p);
      return p;
    };
    await Promise.all([...guids].map((g) => resolveOne(g)));
    return cache;
  }

  async _prefillGuidTitleCacheForLines(items) {
    const guids = new Set();
    for (const it of items || []) {
      if (!this._isLinkLikeLine(it?.type)) continue;
      for (const cid of this._collectLinkTargetIdCandidates(it.segments, it.props)) {
        guids.add(cid);
      }
    }
    return this._buildGuidRecordInfoCache(guids);
  }

  /**
   * Unified link-line display for UI (structure panel). Uses local caches per render pass.
   */
  async _resolveLinkLineDisplayAsync(lineItem, options) {
    const maxLen = options?.maxPreviewLen ?? 60;
    const cache = options.guidCache;
    const viewCache = options.viewCache;
    const pluginCache = options.pluginCache;
    const resolutionContext = options.resolutionCtx;
    const searchBudgetContext = options.searchCtx;
    const type = String(lineItem?.type || "").toLowerCase();
    const segments = Array.isArray(lineItem?.segments) ? lineItem.segments : [];
    const props = lineItem?.props && typeof lineItem.props === "object" ? lineItem.props : null;

    if (!this._isLinkLikeLine(type)) {
      const plain = segments.map((s) => this._segmentToPlainSnippet(s)).join("").trim();
      return plain.length > maxLen ? plain.slice(0, maxLen) + "…" : plain;
    }

    const inline =
      this._extractLinkTextFromLine(type, segments, props) ||
      this._extractAnyDisplayText(segments, props);
    if (inline && !this._looksLikeId(inline)) {
      return inline.length > maxLen ? inline.slice(0, maxLen) + "…" : inline;
    }

    const target = await this._resolveBestRecordInfoForLink(
      segments,
      props,
      cache,
      resolutionContext,
      searchBudgetContext
    );
    const matchedGuid = target?.matchedGuid || null;
    if (target?.label && !this._looksLikeId(target.label)) {
      const display = target.collectionName ? `${target.label} (${target.collectionName})` : target.label;
      return display.length > maxLen ? display.slice(0, maxLen) + "…" : display;
    }

    const viewInfo = await this._resolveViewInfoForLink(segments, props, viewCache, resolutionContext);
    if (viewInfo?.label && !this._looksLikeId(viewInfo.label)) {
      const display = viewInfo.collectionName ? `${viewInfo.label} (${viewInfo.collectionName})` : viewInfo.label;
      return display.length > maxLen ? display.slice(0, maxLen) + "…" : display;
    }

    if (matchedGuid) {
      const pluginInfo = this._resolvePluginInfoForGuid(matchedGuid, pluginCache);
      if (pluginInfo?.name && !this._looksLikeId(pluginInfo.name)) {
        return pluginInfo.name.length > maxLen ? pluginInfo.name.slice(0, maxLen) + "…" : pluginInfo.name;
      }
    }

    const joined = segments.map((s) => this._segmentToPlainSnippet(s)).join("").trim();
    if (joined && !this._looksLikeId(joined)) {
      return joined.length > maxLen ? joined.slice(0, maxLen) + "…" : joined;
    }

    const raw = matchedGuid || joined;
    if (!raw) return "";
    const s = String(raw);
    return s.length > maxLen ? s.slice(0, maxLen) + "…" : s;
  }

  /** Sync: try resolving record title using every extracted guid-ish candidate (xcopy summaries). */
  _tryRecordNameFromLinkPayload(segments, props, getRecord, ctx) {
    for (const cid of this._collectLinkTargetIdCandidates(segments, props)) {
      const name = this._getRecordNameFromGuid(cid, getRecord, ctx);
      if (name && !this._looksLikeId(name)) return name;
    }
    return null;
  }

  escapeHtml(s) {
    if (s == null) return "";
    const div = document.createElement("div");
    div.textContent = String(s);
    return div.innerHTML;
  }

  /** Fallback: discover backlinks by scanning all records (uses shared _isLinkLikeLine). */
  async discoverBacklinks(targetGuid) {
    if (!targetGuid || typeof this.data.getAllRecords !== "function") return [];
    const allRecords = this.data.getAllRecords();
    const result = [];
    const seenDocs = new Set();
    const target = String(targetGuid);

    for (const doc of allRecords) {
      const docGuid = doc.guid ?? doc.getGuid?.();
      if (!docGuid || String(docGuid) === target) continue;
      let items = [];
      try {
        if (typeof doc.getLineItems === "function") items = (await doc.getLineItems()) || [];
      } catch (_) {
        continue;
      }

      for (const item of items) {
        const segments = item.segments || [];
        const props = item.props && typeof item.props === "object" ? item.props : null;
        const itemType = String(item.type || "").toLowerCase();
        const isLinkLike = this._isLinkLikeLine(itemType);

        let pointsHere = false;
        if (isLinkLike) {
          const ids = this._collectLinkTargetIdCandidates(segments, props);
          pointsHere = ids.includes(target);
        }
        if (pointsHere) {
          const docName = typeof doc.getName === "function" ? doc.getName() : (doc.name ?? "Untitled");
          const preview = segments.map((s) => this._segmentToPlainSnippet(s)).join("").trim().slice(0, 50);
          if (!seenDocs.has(docGuid)) {
            seenDocs.add(docGuid);
            result.push({
              from_document: { guid: docGuid, name: docName },
              from_item: { text: preview || null },
            });
          }
          break;
        }
      }
    }
    return result;
  }

  // --------------------------------------------
  // Record Structure View: panel render
  // --------------------------------------------
  async renderStructurePanel(panel) {
    const element = panel.getElement();
    element.innerHTML = '<div class="rsv-loading"><div class="rsv-spinner"></div><p>Loading record structure…</p></div>';
    this.injectStyles();

    const recordGuid = this._structureViewRecordGuid;
    if (!recordGuid) {
      element.innerHTML = '<div class="rsv-empty">No record selected. Open a record and use "Show record structure" again.</div>';
      return;
    }

    const record = this.data.getRecord(recordGuid);
    if (!record) {
      element.innerHTML = '<div class="rsv-empty">Record not found. It may have been deleted.</div>';
      return;
    }
    if (typeof panel.setTitle === "function") {
      panel.setTitle("XRay View: " + (typeof record.getName === "function" ? record.getName() : record.name || record.title || "Untitled"));
    }

    let backlinks = [];
    try {
      const nativeRecords = await this._getBackreferenceRecordsNative(record);
      if (nativeRecords.length > 0) {
        backlinks = nativeRecords.map((r) => ({
          from_document: {
            guid: r.guid ?? r.getGuid?.(),
            name: typeof r.getName === "function" ? r.getName() : (r.name ?? r.title ?? "Untitled"),
          },
          from_item: { text: null },
        }));
      }
      if (backlinks.length === 0 && typeof this.data.getAllRecords === "function") {
        backlinks = await this.discoverBacklinks(recordGuid);
      }
    } catch (_) {
      backlinks = [];
    }

    if (!this._structurePanelCtx || String(this._structurePanelCtx.recordGuid || "") !== String(recordGuid || "")) {
      this._structureShowTechnicalNodes = false;
    }

    let items = [];
    try {
      items = (await record.getLineItems?.()) || [];
    } catch (err) {
      element.innerHTML = '<div class="rsv-empty">Could not load line items: ' + String(err) + '</div>';
      return;
    }

    const linkTargetGuids = new Set();
    for (const item of items) {
      if (this._isLinkLikeLine(item.type)) {
        for (const cid of this._collectLinkTargetIdCandidates(item.segments, item.props)) {
          linkTargetGuids.add(cid);
        }
      }
    }
    const guidCache = await this._buildGuidRecordInfoCache(linkTargetGuids);
    const allCollections = await this.data?.getAllCollections?.();
    // Per-render resolver context: indexes collection metadata once.
    const resolutionCtx = this._buildCollectionResolutionContext(allCollections);
    // Limit expensive workspace search fallback calls per render.
    const searchCtx = { budgetRemaining: 8 };
    const viewCache = new Map();
    const pluginCache = new Map();

    const previewPromises = items.map(async (item) => {
      const text = await this._resolveLinkLineDisplayAsync(item, {
        guidCache,
        viewCache,
        pluginCache,
        resolutionCtx,
        searchCtx,
        maxPreviewLen: 60,
      });
      return { guid: item.guid, text };
    });
    const previewByGuid = {};
    for (const p of await Promise.all(previewPromises)) previewByGuid[p.guid] = p.text;

    const showTechnical = !!this._structureShowTechnicalNodes;
    const summaryLine = this._buildStructureSummaryLine(items, showTechnical);
    const treeHtml = this._buildStructureTreeHtml(items, previewByGuid, showTechnical);

    this._structurePanelCtx = { items, previewByGuid, recordGuid };

    const blList = backlinks.map((bl) => {
      const doc = bl.from_document || bl.fromDocument || {};
      const docName = this.escapeHtml(doc.name || "Untitled");
      const item = bl.from_item || bl.fromItem;
      const itemPreview = item && item.text ? this.escapeHtml(String(item.text).slice(0, 50)) : null;
      return { docGuid: doc.guid, docName, itemPreview };
    });

    const backlinksHtml = blList.length === 0
      ? '<div class="rsv-backlinks-empty">No other records link to this one.</div>'
      : '<ul class="rsv-backlinks-list">' + blList.map((bl) => '<li class="rsv-backlink-item" data-record-guid="' + this.escapeHtml(bl.docGuid || "") + '"><span class="rsv-backlink-icon">↩</span><span class="rsv-backlink-record">' + bl.docName + '</span>' + (bl.itemPreview ? '<span class="rsv-backlink-context">"' + bl.itemPreview + '…"</span>' : "") + '</li>').join("") + '</ul>';

    const toolbarChecked = showTechnical ? " checked" : "";
    element.innerHTML =
      '<div class="rsv-container">' +
      '<label class="rsv-tech-toggle"><input type="checkbox" class="rsv-show-technical"' +
      toolbarChecked +
      ' /> Show technical nodes (document / app / gplugin)</label>' +
      '<div class="rsv-summary"><span class="rsv-summary-line">' +
      this.escapeHtml(summaryLine) +
      '</span></div><div class="rsv-tree">' +
      treeHtml +
      '</div><div class="rsv-section rsv-backreferences"><div class="rsv-section-title">↩ Backreferences (' +
      backlinks.length +
      ")</div>" +
      backlinksHtml +
      "</div></div>";

    const techCb = element.querySelector(".rsv-show-technical");
    if (techCb) {
      techCb.addEventListener("change", () => {
        this._structureShowTechnicalNodes = !!techCb.checked;
        this._refreshStructurePanelTree(element);
      });
    }

    element.querySelectorAll(".rsv-backlink-item[data-record-guid]").forEach((el) => {
      const guid = el.getAttribute("data-record-guid");
      if (!guid) return;
      el.style.cursor = "pointer";
      el.addEventListener("click", () => {
        panel.navigateTo({ type: "edit_panel", rootId: guid, subId: null, workspaceGuid: this.getWorkspaceGuid() });
      });
    });
  }

  injectStyles() {
    this.ui.injectCSS(`
.rsv-loading{padding:40px;text-align:center;color:#666}
.rsv-spinner{border:3px solid #eee;border-top-color:#666;border-radius:50%;width:32px;height:32px;margin:0 auto 16px;animation:rsv-spin .8s linear infinite}
@keyframes rsv-spin{to{transform:rotate(360deg)}}
.rsv-empty{padding:24px;color:#666}
.rsv-container{padding:20px;font-size:14px}
.rsv-section{margin-bottom:20px}
.rsv-section-title{font-weight:600;color:#333;margin-bottom:10px;font-size:15px}
.rsv-backreferences{padding:12px;background:#f0f4ff;border-radius:8px;border:1px solid #d0d8f0}
.rsv-backlinks-list{list-style:none;margin:0;padding:0}
.rsv-backlink-item{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;margin-bottom:4px;background:#fff;border:1px solid #e0e4f0}
.rsv-backlink-item:hover{background:#e8ecff;border-color:#a0b0e0}
.rsv-backlink-icon{color:#06c;font-weight:700}
.rsv-backlink-record{font-weight:600;color:#06c}
.rsv-backlink-context{font-size:12px;color:#666;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}
.rsv-backlinks-empty{color:#666;font-size:13px;padding:4px 0}
.rsv-summary{margin-bottom:16px;font-weight:600;color:#333}
.rsv-tech-toggle{display:flex;align-items:center;gap:8px;margin-bottom:12px;font-size:13px;color:#444;cursor:pointer;-webkit-user-select:none;user-select:none}
.rsv-tech-toggle input{accent-color:#06c}
.rsv-node--technical>.rsv-node-header{background:#eaeef5;border:1px dashed #c8d0e0}
.rsv-tech-badge{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:#516079;background:#dfe6f2;padding:2px 6px;border-radius:4px;flex-shrink:0}
.rsv-technical-type .rsv-icon{opacity:.88}
.rsv-tree{font-family:inherit}
.rsv-node{margin-bottom:4px}
.rsv-node-header{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:6px 10px;border-radius:6px;background:#f5f5f5}
.rsv-node[data-depth="0"]>.rsv-node-header{background:#e8e8e8}
.rsv-node[data-depth="1"]>.rsv-node-header{background:#f0f0f0;margin-left:16px}
.rsv-node[data-depth="2"]>.rsv-node-header{margin-left:32px}
.rsv-node[data-depth="3"]>.rsv-node-header{margin-left:48px}
.rsv-children{margin-top:4px}
.rsv-icon{font-weight:700;min-width:1.2em;color:#555}
.rsv-type{font-weight:600;color:#333;min-width:90px}
.rsv-preview{color:#666;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rsv-task .rsv-icon{color:#0a0}
.rsv-heading .rsv-type{color:#06c}
`);
  }

  // --------------------------------------------
  // Xcopy: copy body tree + append backreferences
  // --------------------------------------------
  async _copyBodyTreeAndAppendBackrefs(src, dst, insertAfterRoot, ctx) {
    const items = await src.getLineItems?.();
    ctx.guidTitleCache = await this._prefillGuidTitleCacheForLines(Array.isArray(items) ? items : []);
    let lastRootLine = insertAfterRoot || null;

    if (!Array.isArray(items) || items.length === 0) {
      await this._appendBackreferencesSection(src, dst, lastRootLine, ctx);
      return;
    }

    const allGuids = new Set(items.map((i) => i.guid));
    const childrenByParent = new Map();

    const addChild = (parentGuid, item) => {
      const key = parentGuid || "__ROOT__";
      if (!childrenByParent.has(key)) childrenByParent.set(key, []);
      childrenByParent.get(key).push(item);
    };

    for (const it of items) {
      const p = it?.parent_guid || null;
      if (!p || !allGuids.has(p)) addChild(null, it);
      else addChild(p, it);
    }

    const getChildren = (parentGuid) => childrenByParent.get(parentGuid || "__ROOT__") || [];
    const visited = new Set();

    const copySiblings = async (srcParentGuid, dstParentLine, afterDstSibling, depth) => {
      const siblings = getChildren(srcParentGuid);
      let after = afterDstSibling || null;

      for (const srcLine of siblings) {
        if (!srcLine?.guid) continue;
        if (visited.has(srcLine.guid)) continue;
        visited.add(srcLine.guid);

        const srcType = String(srcLine?.type || "text");
        const isLinkLike = this._isLinkLikeLine(srcType);

        const originalProps =
          srcLine?.props && typeof srcLine.props === "object" ? this._deepClone(srcLine.props) : null;
        const originalSegments = Array.isArray(srcLine?.segments) ? this._deepClone(srcLine.segments) : [];

        const rewritten = isLinkLike
          ? this._rewriteLinkTargetsToGuid(
              { type: srcType, props: originalProps, segments: originalSegments },
              ctx.srcGuid
            )
          : { type: srcType, props: originalProps, segments: originalSegments };

        const segmentsForCreate = isLinkLike
          ? this._cloneSegmentsRaw(rewritten.segments)
          : this._cloneSegmentsSafe(rewritten.segments, ctx, propsForCreate);

        const propsForCreate =
          rewritten.props && typeof rewritten.props === "object" ? this._deepClone(rewritten.props) : null;

        const created = await this._createLineWithFallbacks(
          dst,
          dstParentLine,
          after,
          rewritten.type,
          segmentsForCreate,
          propsForCreate,
          depth,
          ctx,
          srcLine
        );

        if (!created) {
          const t = String(srcType).toLowerCase();
          if (t === "document" || t === "app") {
            after = await copySiblings(srcLine.guid, dstParentLine, after, depth);
          }
          continue;
        }

        after = created;
        if (!dstParentLine) lastRootLine = created;

        await this._copyLineMeta(srcLine, created);
        await copySiblings(srcLine.guid, created, null, depth + 1);
      }

      return after;
    };

    await copySiblings(null, null, insertAfterRoot || null, 0);
    await this._appendBackreferencesSection(src, dst, lastRootLine, ctx);
  }

  async _appendBackreferencesSection(src, dst, afterRootLine, ctx) {
    let last = afterRootLine || null;

    last = await dst.createLineItem(null, last, "text", [{ type: "text", text: "" }], null);
    last = await dst.createLineItem(null, last, "text", [{ type: "text", text: "### Backreferences" }], null);

    const backrefs = await this._getBackreferenceRecordsNative(src, ctx.dstGuid);

    if (!backrefs.length) {
      await dst.createLineItem(null, last, "text", [{ type: "text", text: "No backreferences found." }], null);
      return;
    }

    const uniq = new Map();
    for (const r of backrefs) {
      const g = r?.guid ? String(r.guid) : null;
      if (!g) continue;
      if (g === String(ctx.dstGuid)) continue;
      const name = r.getName?.() || r.name || r.title || "Unknown Record";
      uniq.set(g, String(name));
    }

    if (!uniq.size) {
      await dst.createLineItem(null, last, "text", [{ type: "text", text: "No backreferences found." }], null);
      return;
    }

    const entries = Array.from(uniq.entries()).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    for (const [id, name] of entries) {
      last = await dst.createLineItem(null, last, "text", [{ type: "text", text: `- ${name} (${id})` }], null);
    }

    await dst.createLineItem(
      null,
      last,
      "text",
      [{ type: "text", text: `Backreferences (unique): ${uniq.size}` }],
      null
    );
  }

  _rewriteLinkTargetsToGuid(line, targetGuid) {
    const tg = String(targetGuid);
    const out = {
      type: String(line?.type || "text"),
      props: line?.props && typeof line.props === "object" ? this._deepClone(line.props) : null,
      segments: Array.isArray(line?.segments) ? this._deepClone(line.segments) : [],
    };

    const keys = ["targetGuid", "recordGuid", "targetId", "recordId", "guid", "id"];

    if (out.props && typeof out.props === "object") {
      if (out.props.self === true) out.props.self = false;
      for (const k of keys) if (k in out.props) out.props[k] = tg;

      if (out.props.target && typeof out.props.target === "object") {
        for (const k of keys) if (k in out.props.target) out.props.target[k] = tg;
      }
      if (out.props.obj && typeof out.props.obj === "object") {
        for (const k of keys) if (k in out.props.obj) out.props.obj[k] = tg;
      }
    }

    for (const seg of out.segments) {
      if (!seg || typeof seg !== "object") continue;
      if (seg.self === true) seg.self = false;

      for (const k of keys) if (k in seg) seg[k] = tg;
      if (seg.obj && typeof seg.obj === "object") {
        for (const k of keys) if (k in seg.obj) seg.obj[k] = tg;
      }
    }

    return out;
  }

  async _createLineWithFallbacks(dst, parentLine, afterLine, type, segments, props, depth, ctx, srcLine) {
    try {
      const li = await dst.createLineItem(parentLine || null, afterLine || null, type, segments, props);
      if (li) return li;
    } catch (_) {}

    try {
      const li = await dst.createLineItem(parentLine || null, afterLine || null, type, segments, null);
      if (li) return li;
    } catch (_) {}

    const summary = this._summarizeSegments(type, segments, props, depth, ctx, srcLine);
    if (summary == null) return null;

    try {
      const li = await dst.createLineItem(
        parentLine || null,
        afterLine || null,
        "text",
        [{ type: "text", text: summary }],
        null
      );
      return li || null;
    } catch (_) {
      return null;
    }
  }

  _looksLikeId(s) {
    if (typeof s !== "string" || !s.trim()) return false;
    const t = s.trim();
    if (t.length < 12) return false;
    if (/^[0-9a-f-]{20,}$/i.test(t)) return true;
    if (/^[0-9A-Za-z]{14,}$/.test(t)) return true;
    return false;
  }

  _getDisplayTextFromLineItem(line) {
    if (!line || typeof line !== "object") return null;
    const methodNames = [
      "getDisplayText", "getLabel", "getTitle", "getText", "getContent",
      "getPlainText", "toText", "getLinkText", "getLinkLabel", "getDisplayLabel",
    ];
    for (const name of methodNames) {
      const fn = line[name];
      if (typeof fn === "function") {
        try {
          const v = fn.call(line);
          if (typeof v === "string" && v.trim() && !this._looksLikeId(v)) return v.trim();
        } catch (_) {}
      }
    }
    const target = line.target ?? line.targetRecord ?? line.record;
    if (target && typeof target === "object") {
      const name = typeof target.getName === "function" ? target.getName() : (target.name ?? target.title ?? target.displayName);
      if (typeof name === "string" && name.trim() && !this._looksLikeId(name)) return name.trim();
    }
    const displayKeys = ["label", "title", "text", "name", "displayText", "content", "caption", "linkText"];
    for (const k of displayKeys) {
      const v = line[k];
      if (typeof v === "string" && v.trim() && !this._looksLikeId(v)) return v.trim();
    }
    for (const [k, v] of Object.entries(line)) {
      if (typeof v !== "string" || !v.trim() || this._looksLikeId(v)) continue;
      if (k === "guid" || k === "id" || k === "parent_guid" || k === "type") continue;
      if (/\s/.test(v) || displayKeys.includes(k)) return v.trim();
    }
    const segs = line.segments ?? line.getSegments?.();
    const prps = line.props ?? line.getProps?.();
    if (segs || prps) {
      const any = this._extractAnyDisplayText(
        Array.isArray(segs) ? segs : [],
        prps && typeof prps === "object" ? prps : null
      );
      if (any && !this._looksLikeId(any)) return any;
    }
    return null;
  }

  _replaceLiteralLinkToken(text, type, segments, props, getRecord, srcLine, ctx) {
    if (typeof text !== "string" || !text.includes("[link]")) return text;

    const fromLine = srcLine ? this._getDisplayTextFromLineItem(srcLine) : null;
    if (fromLine) return text.replace(/\[link\]/g, fromLine);

    const recName = this._tryRecordNameFromLinkPayload(segments, props, getRecord, ctx);
    if (recName && !this._looksLikeId(recName)) return text.replace(/\[link\]/g, recName);

    const linkText = this._extractLinkTextFromLine(type, segments, props);
    if (linkText && !this._looksLikeId(linkText)) return text.replace(/\[link\]/g, String(linkText));

    const anyText = this._extractAnyDisplayText(segments, props);
    if (anyText && !this._looksLikeId(anyText)) return text.replace(/\[link\]/g, anyText);

    return text;
  }

  _summarizeSegments(type, segments, props, depth, ctx, srcLine) {
    const t = String(type || "unknown").toLowerCase();
    const prefix = this._indentPrefix(depth);
    const getRecord = ctx?.getRecord;

    const txt = Array.isArray(segments)
      ? segments.map((s) => this._segmentToPlainSnippet(s)).join("")
      : "";

    let txtFixed = this._replaceLiteralLinkToken(txt, type, segments, props, getRecord, srcLine, ctx);
    if (this._isLinkLikeLine(t) && txtFixed.trim() && this._looksLikeId(txtFixed.trim())) {
      txtFixed = "";
    }
    if (!txtFixed.trim() && (t === "document" || t === "app")) return null;

    if (!txtFixed.trim() && this._isLinkLikeLine(t)) {
      const targetId = this._extractLinkTargetId(segments, props);
      const recName = this._tryRecordNameFromLinkPayload(segments, props, getRecord, ctx);
      const srcGuid = ctx?.srcGuid;
      const srcName = ctx?.srcName;
      const recNameOk =
        recName &&
        !this._looksLikeId(recName) &&
        (String(targetId) === String(srcGuid) || recName !== srcName);
      if (recNameOk) return `${prefix}${recName} (src:${type})`;

      const fromLine = this._getDisplayTextFromLineItem(srcLine);
      const fromLineOk =
        fromLine &&
        !this._looksLikeId(fromLine) &&
        (String(targetId) === String(srcGuid) || fromLine !== srcName);
      if (fromLineOk) return `${prefix}${fromLine} (src:${type})`;

      const linkText = this._extractLinkTextFromLine(type, segments, props);
      if (linkText && !this._looksLikeId(linkText)) return `${prefix}${linkText} (src:${type})`;

      const anyText = this._extractAnyDisplayText(segments, props);
      if (anyText && !this._looksLikeId(anyText)) return `${prefix}${anyText} (src:${type})`;

      if (targetId) return `${prefix}[link → ${targetId}] (src:${type})`;
      if (typeof console !== "undefined" && console.warn) {
        try {
          const lineKeys = srcLine && typeof srcLine === "object" ? Object.keys(srcLine) : [];
          console.warn("[XRay Viewer] link display not found. type:", type, "line keys:", lineKeys, "segments:", JSON.stringify(segments ?? []).slice(0, 200), "props:", JSON.stringify(props ?? {}).slice(0, 200));
        } catch (_) {}
      }
      return `${prefix}[link] (src:${type})`;
    }

    const base = txtFixed.trim() ? txtFixed.trim() : "[uncopiable line]";
    return `${prefix}${base} (src:${type})`;
  }

  _indentPrefix(depth) {
    const d = Math.max(0, Number(depth) || 0);
    return "  ".repeat(d);
  }

  _cloneSegmentsRaw(segments) {
    return this._deepClone(Array.isArray(segments) ? segments : [{ type: "text", text: "" }]);
  }

  _cloneSegmentsSafe(segments, ctx, lineProps) {
    if (!Array.isArray(segments)) return [{ type: "text", text: "" }];

    const out = [];
    for (const seg of segments) out.push(this._sanitizeSegment(seg, ctx, lineProps));
    return out.length ? out : [{ type: "text", text: "" }];
  }

  _sanitizeSegment(seg, ctx, lineProps) {
    try {
      if (!seg || typeof seg !== "object") return { type: "text", text: String(seg ?? "") };

      const type = String(seg.type || "text").toLowerCase();
      const isLink =
        type === "link" ||
        type === "linkobj" ||
        type === "ref" ||
        type === "mention" ||
        type === "linkbtn";

      if (isLink) {
        const ids = this._collectLinkTargetIdCandidates([seg], lineProps);
        let recordName = null;
        for (const tid of ids) {
          recordName = this._getRecordNameFromGuid(String(tid), null, ctx);
          if (recordName) break;
        }

        const urlText =
          (typeof seg.url === "string" && seg.url.trim()) ||
          (typeof seg.href === "string" && seg.href.trim()) ||
          (seg.obj && (seg.obj.url || seg.obj.href || seg.obj.link));

        let labelText =
          (typeof seg.text === "string" && seg.text.trim()) ||
          (seg.text && typeof seg.text === "object" ? this._pickDisplayStringFromLinkObject(seg.text) : null) ||
          (typeof seg.label === "string" && seg.label.trim()) ||
          (typeof seg.title === "string" && seg.title.trim()) ||
          (seg.obj && (seg.obj.displayName || seg.obj.name || seg.obj.title));

        labelText = labelText ? String(labelText) : null;

        const shown = recordName || (urlText ? String(urlText) : null) || (labelText ? String(labelText) : null) || "link";

        return { type: "text", text: shown };
      }

      const copy = {};
      for (const k of Object.keys(seg)) {
        const v = seg[k];
        copy[k] = typeof v === "object" && v !== null ? this._deepClone(v) : v;
      }
      if (!copy.type) copy.type = "text";
      if (copy.text == null && String(copy.type).toLowerCase() === "text") copy.text = "";
      return copy;
    } catch (_) {
      return { type: "text", text: "[Uncopied segment]" };
    }
  }

  _extractLinkTextFromLine(type, segments, props) {
    const t = String(type || "").toLowerCase();
    if (!this._isLinkLikeLine(t)) return null;

    if (props && typeof props === "object") {
      if (props.text && typeof props.text === "object") {
        const fromPropText = this._pickDisplayStringFromLinkObject(props.text);
        if (fromPropText && !this._looksLikeId(fromPropText)) return fromPropText;
      }
    }

    if (Array.isArray(segments)) {
      for (const s of segments) {
        if (!s || typeof s !== "object") continue;
        if (s.text && typeof s.text === "object") {
          const fromObj = this._pickDisplayStringFromLinkObject(s.text);
          if (fromObj && !this._looksLikeId(fromObj)) return fromObj;
        }
        const cand =
          (typeof s.text === "string" && s.text.trim()) ||
          (typeof s.label === "string" && s.label.trim()) ||
          (typeof s.title === "string" && s.title.trim()) ||
          (typeof s.displayName === "string" && s.displayName.trim()) ||
          (typeof s.content === "string" && s.content.trim()) ||
          (typeof s.url === "string" && s.url.trim()) ||
          (typeof s.href === "string" && s.href.trim()) ||
          (s.obj && (s.obj.displayName || s.obj.title || s.obj.name || s.obj.url || s.obj.href || s.obj.link));
        if (cand && !this._looksLikeId(cand)) return String(cand);
      }
    }

    if (props && typeof props === "object") {
      const displayCand =
        (typeof props.label === "string" && props.label.trim()) ||
        (typeof props.text === "string" && props.text.trim()) ||
        (typeof props.displayText === "string" && props.displayText.trim()) ||
        (typeof props.name === "string" && props.name.trim()) ||
        (typeof props.title === "string" && props.title.trim());
      if (displayCand && !this._looksLikeId(displayCand)) return String(displayCand);

      const urlCand =
        props.url || props.href || props.link || props.permalink || props.openUrl || props.targetUrl || props.to;
      if (urlCand && !this._looksLikeId(String(urlCand))) return String(urlCand);

      if (props.target && typeof props.target === "object") {
        const nested =
          props.target.title || props.target.name || props.target.displayName ||
          props.target.url || props.target.href || props.target.openUrl || props.target.targetUrl;
        if (nested && !this._looksLikeId(String(nested))) return String(nested);
      }
      if (props.text && typeof props.text === "object") {
        const nested =
          this._pickDisplayStringFromLinkObject(props.text) ||
          props.text.url ||
          props.text.href ||
          props.text.link;
        if (nested && !this._looksLikeId(String(nested))) return String(nested);
      }
      if (props.obj && typeof props.obj === "object") {
        const nested =
          props.obj.displayName || props.obj.title || props.obj.name ||
          props.obj.url || props.obj.href || props.obj.openUrl || props.obj.targetUrl;
        if (nested && !this._looksLikeId(String(nested))) return String(nested);
      }
    }

    return null;
  }

  _extractAnyDisplayText(segments, props) {
    const skipKeys = new Set([
      "type", "guid", "id", "recordGuid", "targetGuid", "recordId", "targetId", "parent_guid",
      "self", "value", "datetime", "date", "number", "choice",
    ]);
    const guidOrIdLike = /^[0-9a-zA-Z]{14,}$/;
    const hexGuidLike = /^[0-9a-f-]{20,}$/i;
    const nonDisplayTokens = new Set([
      "flames",
      "outline",
      "link-icons",
      "link-buttons",
      "table",
      "linkbtn",
      "link",
      "linkobj",
      "ref",
      "mention",
      "text",
    ]);
    const displayKeys = new Set(["text", "label", "title", "name", "displayName", "content", "caption"]);
    const candidates = [];

    const collect = (obj, depth, key) => {
      if (depth > 3 || !obj || typeof obj !== "object") return;
      if (Array.isArray(obj)) {
        for (const item of obj) collect(item, depth + 1, key);
        return;
      }
      for (const [k, v] of Object.entries(obj)) {
        if (skipKeys.has(k)) {
          if (k === "text" && v && typeof v === "object") {
            const picked = this._pickDisplayStringFromLinkObject(v);
            if (picked && !this._looksLikeId(picked)) {
              candidates.push({ value: picked, fromDisplayKey: true, hasSpace: /\s/.test(picked) });
            }
            collect(v, depth + 1, k);
          }
          continue;
        }
        if (typeof v === "string") {
          const s = v.trim();
          if (s.length < 1 || s.length > 300) continue;
          if (hexGuidLike.test(s) || guidOrIdLike.test(s)) continue;
          if (/^\d+$/.test(s)) continue;
          if (nonDisplayTokens.has(s.toLowerCase())) continue;
          const fromDisplayKey = displayKeys.has(k);
          const hasSpace = /\s/.test(s);
          candidates.push({ value: s, fromDisplayKey, hasSpace });
        } else if (v && typeof v === "object") {
          const picked = this._pickDisplayStringFromLinkObject(v);
          if (picked && !this._looksLikeId(picked)) {
            const fromDisplayKey = displayKeys.has(k);
            const hasSpace = /\s/.test(picked);
            candidates.push({ value: picked, fromDisplayKey, hasSpace });
          }
          collect(v, depth + 1, k);
        }
      }
    };
    if (Array.isArray(segments)) collect(segments, 0);
    if (props && typeof props === "object") collect(props, 0);
    const best = candidates.find((c) => c.fromDisplayKey || c.hasSpace) || candidates[0];
    return best ? best.value : null;
  }

  _extractLinkTargetId(segments, props) {
    const list = this._collectLinkTargetIdCandidates(segments, props);
    return list.length ? list[0] : null;
  }

  _getRecordNameFromGuid(guid, getRecord, ctx) {
    if (!guid) return null;
    const g = String(guid);
    const cache = ctx?.guidTitleCache;
    if (cache && cache.has(g)) {
      const info = cache.get(g);
      if (info?.name && !this._looksLikeId(info.name)) return info.name;
      return null;
    }
    try {
      const resolve = getRecord && typeof getRecord === "function" ? getRecord : (g) => this.data?.getRecord?.(g);
      const rec = resolve(String(guid));
      if (!rec) return null;
      const name = rec.getName?.() || rec.name || rec.title || null;
      if (!name || this._looksLikeId(name)) return null;
      return name;
    } catch (_) {
      return null;
    }
  }

  async _resolveGuidViaSearch(g, searchCtx) {
    if (searchCtx) {
      if (typeof searchCtx.budgetRemaining !== "number") searchCtx.budgetRemaining = 0;
      if (searchCtx.budgetRemaining <= 0) return null;
      searchCtx.budgetRemaining -= 1;
    }
    const sq = this.data?.searchByQuery;
    if (typeof sq !== "function") return null;
    try {
      const res = await sq.call(this.data, g, 120);
      if (!res || (typeof res.error === "string" && res.error.trim())) return null;
      if (Array.isArray(res.records)) {
        for (const r of res.records) {
          if (!r) continue;
          if (String(r.guid) !== g && String(r.getGuid?.() || "") !== g) continue;
          const name = r.getName?.() || r.name || r.title || null;
          if (name && !this._looksLikeId(name)) return { name, collectionName: null };
        }
      }
      if (Array.isArray(res.lines)) {
        for (const line of res.lines) {
          try {
            const rec = typeof line?.getRecord === "function" ? line.getRecord() : null;
            if (!rec) continue;
            if (String(rec.guid) !== g && String(rec.getGuid?.() || "") !== g) continue;
            const name = rec.getName?.() || rec.name || rec.title || null;
            if (name && !this._looksLikeId(name)) return { name, collectionName: null };
          } catch (_) {}
        }
      }
    } catch (_) {}
    return null;
  }

  /**
   * Resolve a record GUID to name and optional collection name.
   * Tries this.data.getRecord(guid) first, then falls back to scanning
   * all collections via getAllCollections() + getAllRecords() so records
   * not yet loaded in the app can still be resolved.
   * @param {string} guid - Record GUID
   * @param {string|null} [collectionHint] - If present, that collection is scanned first (cross-collection links).
   * @returns {Promise<{ name: string, collectionName: string | null } | null>}
   */
  async _resolveGuidToRecordInfo(guid, collectionHint, options) {
    if (!guid || !this.data) return null;
    const g = String(guid);
    const resolutionCtx = options?.resolutionCtx;
    const searchCtx = options?.searchCtx;
    try {
      const rec = this.data.getRecord?.(g);
      if (rec) {
        const name = rec.getName?.() || rec.name || rec.title || null;
        if (name && !this._looksLikeId(name)) return { name, collectionName: null };
      }
      if (typeof this.data.getAllRecords === "function") {
        try {
          const flat = this.data.getAllRecords();
          if (Array.isArray(flat)) {
            const hit = flat.find(
              (r) => r && (String(r.guid) === g || String(r.getGuid?.() || "") === g)
            );
            if (hit) {
              const name = hit.getName?.() || hit.name || hit.title || null;
              if (name && !this._looksLikeId(name)) return { name, collectionName: null };
            }
          }
        } catch (_) {}
      }
      const getAllCollections = this.data.getAllCollections;
      if (typeof getAllCollections !== "function") {
        const searched = await this._resolveGuidViaSearch(g, searchCtx);
        return searched || null;
      }
      let collections = Array.isArray(resolutionCtx?.collections)
        ? resolutionCtx.collections
        : await getAllCollections.call(this.data);
      if (!Array.isArray(collections)) {
        const searched = await this._resolveGuidViaSearch(g, searchCtx);
        return searched || null;
      }

      const hint = collectionHint && String(collectionHint).trim() !== g ? String(collectionHint).trim() : null;
      if (hint) {
        if (resolutionCtx?.byGuid?.has(hint)) {
          const hinted = resolutionCtx.byGuid.get(hint);
          collections = [hinted, ...collections.filter((c) => c !== hinted)];
        } else {
          collections = [...collections].sort((a, b) => {
            const ag = String(a?.getGuid?.() || "") === hint ? 0 : 1;
            const bg = String(b?.getGuid?.() || "") === hint ? 0 : 1;
            return ag - bg;
          });
        }
      }

      for (const col of collections) {
        const colGet = col?.getRecord;
        if (typeof colGet === "function") {
          try {
            let direct = colGet.call(col, g);
            if (direct && typeof direct.then === "function") direct = await direct;
            if (direct) {
              const name = direct.getName?.() || direct.name || direct.title || null;
              const collectionName = col.getName?.() || col.name || null;
              if (name && !this._looksLikeId(name)) {
                return { name, collectionName: collectionName || null };
              }
            }
          } catch (_) {}
        }

        const getAllRecords = col.getAllRecords;
        if (typeof getAllRecords !== "function") continue;
        const records = await getAllRecords.call(col);
        if (!Array.isArray(records)) continue;
        const found = records.find(
          (r) => r && (String(r.guid) === g || String(r.getGuid?.() || "") === g)
        );
        if (found) {
          const name = found.getName?.() || found.name || found.title || null;
          const collectionName = col.getName?.() || col.name || null;
          return {
            name: name && !this._looksLikeId(name) ? name : null,
            collectionName: collectionName || null,
          };
        }
      }
      const searched = await this._resolveGuidViaSearch(g, searchCtx);
      return searched || null;
    } catch (_) {
      return null;
    }
  }

  async _copyLineMeta(srcLine, dstLine) {
    try {
      const status = srcLine.getTaskStatus?.();
      if (status != null && typeof dstLine.setTaskStatus === "function") await dstLine.setTaskStatus(status);

      const blockStyle = srcLine.getBlockStyle?.();
      if (blockStyle != null && typeof dstLine.setBlockStyle === "function") await dstLine.setBlockStyle(blockStyle);

      const headingSize = srcLine.getHeadingSize?.();
      if (headingSize != null && typeof dstLine.setHeadingSize === "function") await dstLine.setHeadingSize(headingSize);
    } catch (_) {}
  }

  async _copyRecordProperties(src, dst) {
    const srcProps = src.getAllProperties?.() || [];
    for (const p of srcProps) {
      const pname = String(p?.name || "").toLowerCase();
      if (pname === "name" || pname === "title") continue;

      const dstProp = dst.prop?.(p.name);
      if (!dstProp || typeof dstProp.set !== "function") continue;

      try {
        const dt = p.datetime?.();
        if (dt != null) {
          const v = typeof dt.value === "function" ? dt.value() : dt;
          dstProp.set(v);
          continue;
        }
        const d = p.date?.();
        if (d != null) {
          dstProp.set(d);
          continue;
        }
        const n = p.number?.();
        if (n != null) {
          dstProp.set(n);
          continue;
        }
        const c = p.choice?.();
        if (c != null) {
          dstProp.set(c);
          continue;
        }
        const t = p.text?.();
        if (t != null) {
          dstProp.set(t);
          continue;
        }
        const fallback = p.value?.();
        if (fallback != null) dstProp.set(fallback);
      } catch (_) {}
    }
  }

  _deepClone(obj) {
    try {
      return JSON.parse(JSON.stringify(obj));
    } catch {
      if (Array.isArray(obj)) return obj.slice();
      if (obj && typeof obj === "object") return { ...obj };
      return obj;
    }
  }

  async _getRecordWithRetry(guid, attempts, delayMs) {
    for (let i = 0; i < attempts; i++) {
      const rec = this.data.getRecord?.(guid);
      if (rec) return rec;
      await this._sleep(delayMs);
    }
    return null;
  }

  async _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  _toast(title, message, ms) {
    this.ui.addToaster?.({ title, message, dismissible: true, autoDestroyTime: ms || 3000 });
  }
}
