// Extends existing Profile panels; identity, header, primary tabs and Market stay owned by Profile.
// Notes is a DIRECT consumer of the independent Post System: Profile
// supplies the container, posts and its scroll root; the Post System
// owns card/media/engagements/viewer/back/scroll restoration. No
// index.html iframe, no Home renderer, no bridge.
(function () {
  "use strict";
  let generation = 0,
    preview = null,
    notesHandle = null,
    notesViewerOpen = false,
    context = null,
    renderedKey = null,
    viewer = null;
  const categories = new Map();
  const escape = (s) =>
    String(s || "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  function disposeNotes() {
    if (notesHandle) {
      notesHandle.destroy();
      notesHandle = null;
    }
  }
  function pause() {
    preview?.dispose();
    preview = null;
    disposeNotes();
  }
  function scope() {
    const u = window.AuthUser?.getCurrentUser();
    return u?.isLoggedIn ? u.id : "guest";
  }
  function closeViewer() {
    if (!viewer) return;
    const scroll = viewer.scroll;
    viewer.frame.contentWindow?.FreeUpperVideoPlayer?.dispose();
    viewer.frame.contentWindow?.FreeUpperScreen?.dispose();
    viewer.element.remove();
    viewer = null;
    window.FreeUpperProfileShell?.setOverlay(window, false);
    window.FreeUpperScreen?.ensureCoordinator?.().then((c) =>
      c?.setOverlay(window, false),
    );
    document.querySelectorAll("bottom-nav,side-nav").forEach((n) => {
      n.inert = false;
      n.hidden = false;
    });
    document.body.style.overflow = "";
    const url = new URL(location.href);
    url.searchParams.delete("gallery");
    url.searchParams.delete("galleryOwner");
    url.searchParams.delete("post");
    history.replaceState({ ...history.state, fuGallery: undefined }, "", url);
    if (context)
      render(context).then(() => {
        // Grid height settles over several frames (sticky tabs,
        // content-visibility, poster layout); a single rAF restore can be
        // clamped to 0 before the content regains its height. Retry
        // briefly until the captured position sticks.
        let attempts = 0;
        const restore = () => {
          const main = document.getElementById("mainScroll");
          if (!main) return;
          main.style.overflowAnchor = "none";
          main.scrollTop = scroll;
          if (main.scrollTop === scroll || ++attempts > 20) {
            main.style.overflowAnchor = "";
            return;
          }
          requestAnimationFrame(restore);
        };
        requestAnimationFrame(restore);
      });
  }
  function open(owner, tab, post, push = true) {
    pause();
    if (viewer) closeViewer();
    const element = document.createElement("div");
    element.className = "gallery-overlay";
    element.setAttribute("role", "dialog");
    element.setAttribute("aria-label", "Gallery viewer");
    element.setAttribute("aria-modal", "true");
    const frame = document.createElement("iframe");
    frame.title = "Gallery viewer";
    frame.src =
      "/gallery-viewer.html?owner=" +
      encodeURIComponent(owner) + "&tab=" + encodeURIComponent(tab) +
      "&post=" +
      encodeURIComponent(post);
    const close = document.createElement("button");
    close.className = "gallery-close";
    close.textContent = "×";
    close.setAttribute("aria-label", "Close Gallery");
    close.onclick = () =>
      history.state?.fuGallery ? history.back() : closeViewer();
    element.append(frame, close);
    document.body.append(element);
    viewer = {
      element,
      frame,
      close,
      scope: scope(),
      scroll: document.getElementById("mainScroll")?.scrollTop || 0,
    };
    document.body.style.overflow = "hidden";
    document.querySelectorAll("bottom-nav,side-nav").forEach((n) => {
      n.inert = true;
      n.hidden = true;
    });
    window.FreeUpperScreen?.ensureCoordinator?.().then((c) =>
      c?.setOverlay(window, true),
    );
    if (push) {
      const url = new URL(location.href);
      url.searchParams.set("gallery", "1");
      url.searchParams.set("galleryOwner", owner);
      url.searchParams.set("post", post);
      history.pushState(
        { ...history.state, fuGallery: { owner, tab, post, viewer: scope() } },
        "",
        url,
      );
    }
    frame.focus();
  }
  async function notes(root, posts, version) {
    disposeNotes();
    if (!posts.length) {
      root.innerHTML = '<div class="empty-state"><h3>No Notes yet</h3></div>';
      return;
    }
    if (version !== generation) return;
    if (!window.FreeUpperPostSystem) {
      root.textContent = "Notes could not load. Please try again.";
      return;
    }
    // Direct mount: same documented API as Home/Search/
    // Notifications. The viewer opens in this Profile document,
    // in the Notes surface context, locking/restoring Profile's
    // own #mainScroll — tabs and scroll are never handed to a
    // parent frame.
    window.FreeUpperPostSystem.init({
      surface: "notes",
      scrollContainer: document.getElementById("mainScroll"),
    });
    root.className = "profile-notes-root";
    notesHandle = window.FreeUpperPostSystem.mount(root, {
      posts,
      mode: "full",
      context: "notes",
      scrollRoot: document.getElementById("mainScroll"),
    });
  }
  async function render(next, offset = 0, accumulated = []) {
    context = next;
    const { container, tab, owner, openPost } = next;
    const route = new URL(location.href);
    if (route.searchParams.has("gallery") && !viewer) {
      open(
        route.searchParams.get("galleryOwner") || owner, tab,
        route.searchParams.get("post"),
        false,
      );
    }
    if (!["posts", "love", "share", "star"].includes(tab)) return false;
    const version = ++generation;
    const category =
      categories.get(owner + ":" + tab) ||
      (route.searchParams.get("tab") === tab &&
      route.searchParams.get("content") === "gallery"
        ? "gallery"
        : "notes");
    // Content-first refresh: a same-context re-render (secondary-data
    // refresh, content change, resume) must not blank already-rendered
    // Notes/Gallery to "Loading…" while it refetches. Keep the existing
    // DOM until the new data is ready, then swap atomically. A context
    // change (owner/tab/category/viewer) still wipes immediately so a
    // previous profile's content is never shown.
    const key = [scope(), owner, tab, category].join(":");
    const preserve =
      renderedKey === key &&
      !!container.querySelector(
        ".profile-notes-root .feed-post, .grid-3 [data-gallery-index]",
      );
    if (!preserve) {
      pause();
      container.replaceChildren();
    }
    const tabsBar = document.getElementById("tabsBar");
    if (tabsBar)
      document.documentElement.style.setProperty(
        "--profile-tabs-height",
        tabsBar.offsetHeight + "px",
      );
    const nav = document.createElement("div");
    nav.className = "profile-content-tabs";
    nav.setAttribute("role", "tablist");
    nav.setAttribute("aria-label", tab + " content");
    for (const name of ["notes", "gallery"]) {
      const b = document.createElement("button");
      b.textContent = name === "notes" ? "Notes" : "Gallery";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(name === category));
      b.onclick = () => {
        categories.set(owner + ":" + tab, name);
        const url = new URL(location.href);
        url.searchParams.set("tab", tab);
        url.searchParams.set("content", name);
        history.replaceState(history.state, "", url);
        render(next);
      };
      nav.append(b);
    }
    // On a preserved refresh, update the existing root in place so the
    // nav/root never detach (no blank frame, no lost scroll/focus).
    const root = preserve
      ? container.children[1] || document.createElement("div")
      : document.createElement("div");
    if (tab === "star" && owner !== scope()) {
      pause();
      renderedKey = null;
      container.replaceChildren(nav, root);
      root.innerHTML =
        '<div class="empty-state">Saved content is private.</div>';
      return true;
    }
    if (!preserve) {
      container.append(nav, root);
      root.innerHTML = '<div class="empty-state">Loading…</div>';
    }
    const commit = () => {
      if (!preserve) return;
      if (category === "gallery") {
        preview?.dispose();
        preview = null;
      }
    };
    function more(page, items) {
      root.querySelectorAll(":scope > .act-btn").forEach((b) => b.remove());
      if (!(page.hasMore ?? page.length >= 24)) return;
      const button = document.createElement("button");
      button.className = "act-btn";
      button.textContent = "Load more";
      button.onclick = () => render(next, page.nextOffset ?? offset + page.length, items);
      root.append(button);
    }
    try {
      if (category === "notes") {
        const page = await GalleryAPI.notes(owner, tab, offset);
        const posts = [...accumulated, ...page];
        if (version === generation) {
          if (preserve && notesHandle && posts.length) {
            notesHandle.update(posts);
          } else {
            if (preserve) pause();
            await notes(root, posts, version);
          }
          renderedKey = key;
          more(page, posts);
        }
      } else {
        const page = await GalleryAPI.profile(owner, tab, offset);
        const rows = [...accumulated, ...page];
        if (version !== generation) return true;
        commit();
        root.innerHTML = rows.length
          ? '<div class="grid-3">' +
            rows
              .map((r, i) => {
                const p = r.post;
                const template=document.createElement('template');
                template.innerHTML=next.cardHTML(p);
                const card=template.content.firstElementChild;
                card.removeAttribute('onclick');
                card.dataset.galleryIndex=i;
                card.setAttribute('role','button');card.tabIndex=0;
                card.querySelectorAll('video').forEach(v=>v.remove());
                const video=document.createElement('video');
                video.className='gallery-preview';video.muted=true;video.playsInline=true;video.preload='none';
                video.poster=p.thumbnailUrl||'';
                video.dataset.previewSrc=p.protectedMedia?'':p.mediaUrl;
                video.dataset.previewAsset=p.protectedMedia?p.media?.[0]?.assetId||'':'';
                card.append(video);
                return card.outerHTML;
              })
              .join("") +
            "</div>"
          : '<div class="empty-state"><h3>No Gallery yet</h3></div>';
        root.querySelectorAll("[data-gallery-index]").forEach(
          (b) =>
            (b.onclick = () => {
              const r = rows[Number(b.dataset.galleryIndex)];
              open(owner,tab,r.post.id);
            }),
        );
        root.querySelectorAll('[data-gallery-index]').forEach(b=>b.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();b.click();}});
        preview = new window.GalleryPreviews(root);
        renderedKey = key;
        more(page, rows);
      }
    } catch (error) {
      // A failed refresh keeps the preserved content on screen.
      if (version === generation && !preserve)
        root.innerHTML =
          '<div class="empty-state"><h3>Content unavailable</h3><p>Please try again later.</p></div>';
      console.warn("Profile content failed", error);
    }
    return true;
  }
  window.addEventListener("message", (e) => {
    if (e.origin !== location.origin) return;
    if (e.source === viewer?.frame.contentWindow && e.data?.type === 'fu-gallery-sound') {
      const active = e.data.active === true;
      viewer.close.hidden = active;
      viewer.close.inert = active;
      viewer.close.style.display = active ? 'none' : '';
    }
    if (
      e.source === viewer?.frame.contentWindow &&
      e.data?.type === "fu-gallery-post"
    ) {
      const state = history.state?.fuGallery;
      if (state) {
        const url = new URL(location.href);
        url.searchParams.set("post", e.data.post);
        history.replaceState(
          { ...history.state, fuGallery: { ...state, post: e.data.post } },
          "",
          url,
        );
      }
    }
    if (
      e.data?.type === "fu-content-change" &&
      e.source === viewer?.frame.contentWindow &&
      e.data.detail?.viewer === scope()
    ) {
      window.dispatchEvent(
        new CustomEvent("fu-content-change", { detail: e.data.detail }),
      );
    }
  });
  // Profile owns its chrome: while the Notes viewer (direct Post
  // System, this document) is open, page navigation is inert;
  // the one overlay-close restores it. Scroll lock/restoration is
  // the Post System surface's job (#mainScroll), not duplicated here.
  window.addEventListener("fu:viewer-overlay", (e) => {
    if (!notesHandle) return;
    const visible = !!(e.detail && e.detail.visible);
    notesViewerOpen = visible;
    document.querySelectorAll("bottom-nav,side-nav").forEach((n) => {
      n.inert = visible;
      n.hidden = visible;
    });
    window.FreeUpperScreen?.ensureCoordinator?.().then((c) =>
      c?.setOverlay(window, visible),
    );
  });
  window.addEventListener("fu-content-change", () => {
    if (context && !viewer && !notesViewerOpen) render(context);
  });
  window.addEventListener("popstate", () => {
    const s = history.state?.fuGallery;
    if (s && s.viewer === scope()) {
      if (!viewer) open(s.owner, s.tab, s.post, false);
    } else closeViewer();
  });
  window.addEventListener("pagehide", pause);
  let contentViewer = scope();
  window.sb?.auth?.onAuthStateChange((event, session) => {
    const nextViewer = session?.user?.id || "guest";
    // Owned frames can announce auth events for the already active account
    // (including token refresh). Identity is unchanged, so keep viewers and
    // content alive; only a real viewer change is an auth boundary.
    if (nextViewer === contentViewer) return;
    contentViewer = nextViewer;
    ++generation;
    context = null;
    renderedKey = null;
    pause();
    closeViewer();
    window.FreeUpperPostSystem?.close();
    categories.clear();
  });
  window.FreeUpperScreen?.register({
    suspend: pause,
    resume() {
      if (context && !viewer) render(context);
    },
    dispose() {
      ++generation;
      context = null;
      renderedKey = null;
      pause();
      closeViewer();
      window.FreeUpperPostSystem?.close();
    },
  });
  window.ProfileContent = { render, pause, open, close: closeViewer };
})();
