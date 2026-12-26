// Keep the existing Firebase registration and its root scope while sharing
// the same shell-only offline policy as the installable app.
importScripts('/service-worker.js');

importScripts(
  "https://www.gstatic.com/firebasejs/12.18.0/firebase-app-compat.js"
);

importScripts(
  "https://www.gstatic.com/firebasejs/12.18.0/firebase-messaging-compat.js"
);


// ============================================================
// FIREBASE INITIALIZATION
// ============================================================

firebase.initializeApp({
  apiKey: "AIzaSyCmAuJE-nvJunX-vXQH2l_zjjrcDt2DiA8",
  authDomain: "freeupper-notifications.firebaseapp.com",
  projectId: "freeupper-notifications",
  storageBucket: "freeupper-notifications.firebasestorage.app",
  messagingSenderId: "37328138260",
  appId: "1:37328138260:web:f362538c37f279fccf7701"
});

const messaging = firebase.messaging();


// ============================================================
// PLATFORM DETECTION
// ============================================================

function isIOSWebApp() {
  const ua = self.navigator?.userAgent || "";

  return (
    /iPhone|iPad|iPod/i.test(ua) ||
    (
      /Macintosh/i.test(ua) &&
      Number(self.navigator?.maxTouchPoints || 0) > 1
    )
  );
}


// ============================================================
// FREEUPPER APP BADGE
// ============================================================

async function updateFreeUpperBadge(unreadCount) {
  const count = Number(unreadCount);

  try {
    if (typeof self.navigator === "undefined") {
      return;
    }

    if (typeof self.navigator.setAppBadge !== "function") {
      console.log("FreeUpper badge API not supported");
      return;
    }

    if (Number.isFinite(count) && count > 0) {
      await self.navigator.setAppBadge(
        Math.floor(count)
      );

      console.log(
        "FreeUpper badge updated:",
        Math.floor(count)
      );

      return;
    }

    if (typeof self.navigator.clearAppBadge === "function") {
      await self.navigator.clearAppBadge();

      console.log("FreeUpper badge cleared");
    }

  } catch (error) {
    console.error(
      "FreeUpper badge update failed:",
      error
    );
  }
}


// ============================================================
// BACKGROUND NOTIFICATIONS
// ============================================================

messaging.onBackgroundMessage(async (payload) => {

  const data =
    payload.data || {};


  // ==========================================================
  // UPDATE FREEUPPER APP ICON BADGE
  // ==========================================================

  await updateFreeUpperBadge(
    data.unread_count
  );


  // ==========================================================
  // NOTIFICATION CONTENT
  // ==========================================================

  const senderName =
    data.sender_name ||
    data.title ||
    "FreeUpper";

  const title =
    data.title ||
    senderName;

  const body =
    data.body ||
    "You have a new notification.";

  const actorAvatar =
    data.actor_avatar_url ||
    "/freeupper.png";

  const mediaUrl =
    data.media_url ||
    data.thumbnail_url ||
    null;

  const iosWebApp =
    isIOSWebApp();


  // ==========================================================
  // NOTIFICATION OPTIONS
  // ==========================================================

  const notificationOptions = {

    body,

    /*
     * Android + desktop:
     * sender profile image.
     *
     * iPhone/iPad:
     * FreeUpper app icon because iOS/WebKit
     * controls the notification identity icon.
     */

    icon: iosWebApp
      ? "/freeupper.png"
      : actorAvatar,

    badge:
      "/freeupper.png",

    dir:
      "auto",

    lang:
      "en-US",

    data: {

      ...data,

      sender_name:
        senderName,

      sender_avatar_url:
        actorAvatar,

      destination_url:
        normalizeFreeUpperDestination(
          data.destination_url
        ),

      notification_type:
        data.notification_type ||
        data.type ||
        "",

      actor_id:
        data.actor_id ||
        "",

      post_id:
        data.post_id ||
        "",

      comment_id:
        data.comment_id ||
        "",

      conversation_id:
        data.conversation_id ||
        ""
    }
  };


  // ==========================================================
  // MEDIA PREVIEW
  // ==========================================================

  /*
   * Keep existing media previews on Android/desktop.
   *
   * iOS gets the clean FreeUpper-branded notification
   * presentation.
   */

  if (
    mediaUrl &&
    !iosWebApp
  ) {
    notificationOptions.image =
      mediaUrl;
  }


  // ==========================================================
  // SHOW NOTIFICATION
  // ==========================================================

  return self.registration.showNotification(
    title,
    notificationOptions
  );

});


// ============================================================
// NOTIFICATION CLICK
// ============================================================

self.addEventListener(
  "notificationclick",
  (event) => {

    event.notification.close();

    const data =
      event.notification.data || {};


    // --------------------------------------------------------
    // 1. EXPLICIT DESTINATION
    // --------------------------------------------------------

    const destinationUrl =
      normalizeFreeUpperDestination(
        data.destination_url
      );

    if (
      destinationUrl
    ) {

      event.waitUntil(
        openFreeUpperUrl(
          destinationUrl
        )
      );

      return;
    }


    // --------------------------------------------------------
    // 2. CHAT
    // --------------------------------------------------------

    if (
      data.conversation_id
    ) {

      const url =
        `/messages?conversation=${encodeURIComponent(
          data.conversation_id
        )}`;

      event.waitUntil(
        openFreeUpperUrl(url)
      );

      return;
    }


    // --------------------------------------------------------
    // 3. POST
    // --------------------------------------------------------

    if (
      data.post_id
    ) {

      const url =
        `/home?post=${encodeURIComponent(
          data.post_id
        )}`;

      event.waitUntil(
        openFreeUpperUrl(url)
      );

      return;
    }


    // --------------------------------------------------------
    // 4. PROFILE
    // --------------------------------------------------------

    if (
      data.actor_id
    ) {

      const url =
        `/profile?uid=${encodeURIComponent(
          data.actor_id
        )}`;

      event.waitUntil(
        openFreeUpperUrl(url)
      );

      return;
    }


    // --------------------------------------------------------
    // 5. FALLBACK
    // --------------------------------------------------------

    event.waitUntil(
      openFreeUpperUrl(
        "/home"
      )
    );

  }
);


// ============================================================
// OPEN / FOCUS FREEUPPER
// ============================================================

const FREEUPPER_ORIGIN =
  "https://freeupper.com";

function freeUpperBaseUrl() {

  const hostname =
    self.location.hostname;

  // Keep local development on its own origin. Every deployed
  // service worker, including one registered from a Vercel
  // preview or legacy domain, opens the canonical site.
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1"
  ) {
    return self.location.origin;
  }

  return FREEUPPER_ORIGIN;

}

function normalizeFreeUpperDestination(value) {

  if (!value) {
    return "";
  }

  let url;

  try {
    url = new URL(
      value,
      freeUpperBaseUrl()
    );
  } catch {
    return "";
  }

  const hostname =
    url.hostname.toLowerCase();

  const isLocal =
    hostname === "localhost" ||
    hostname === "127.0.0.1";

  const isFreeUpper =
    hostname === "freeupper.com" ||
    hostname === "www.freeupper.com" ||
    hostname === "freeupper.vercel.app" ||
    (
      hostname.startsWith("freeupper-") &&
      hostname.endsWith(".vercel.app")
    );

  if (
    !isLocal &&
    !isFreeUpper
  ) {
    return "";
  }

  const path =
    url.pathname === "/"
      ? "/home"
      : url.pathname;

  const cleanPath =
    self.FreeUpperRoutes?.href(
      path + url.search + url.hash
    ) ||
    path + url.search + url.hash;

  if (isLocal) {
    return new URL(
      cleanPath,
      url.origin
    ).href;
  }

  return new URL(
    cleanPath,
    FREEUPPER_ORIGIN
  ).href;

}

async function openFreeUpperUrl(path) {

  const baseUrl =
    freeUpperBaseUrl();

  const targetUrl =
    normalizeFreeUpperDestination(path) ||
    new URL(
      "/home",
      baseUrl
    ).href;


  const windowClients =
    await clients.matchAll({
      type: "window",
      includeUncontrolled: true
    });


  // ----------------------------------------------------------
  // REUSE EXISTING FREEUPPER WINDOW
  // ----------------------------------------------------------

  for (
    const client of windowClients
  ) {

    if (
      client.url.startsWith(baseUrl) &&
      "navigate" in client
    ) {

      await client.navigate(
        targetUrl
      );

      if (
        "focus" in client
      ) {
        return client.focus();
      }

      return;
    }

  }


  // ----------------------------------------------------------
  // OTHERWISE OPEN FREEUPPER
  // ----------------------------------------------------------

  if (
    clients.openWindow
  ) {

    return clients.openWindow(
      targetUrl
    );

  }

}
