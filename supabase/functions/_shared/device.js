// Pure user-agent parsing shared by Supabase Edge Functions (Deno imports
// this .js module directly) and Node tests. No dependencies, no I/O.
//
// device_type is one of: ios | android | desktop | other
// (matching profile_setup.signup_device_type in the onboarding design).

function browserName(ua) {
  // Order matters: Edge/Opera/Samsung UAs also contain "Chrome", and Chrome
  // UAs also contain "Safari". iOS browsers use CriOS/FxiOS/EdgiOS tokens.
  if (/Edg(?:A|iOS)?\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/SamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\/|Chromium\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua)) return "Safari";
  return "Unknown browser";
}

export function parseDevice(userAgent) {
  const ua = typeof userAgent === "string" ? userAgent.slice(0, 1024) : "";
  const browser_name = browserName(ua);

  if (/iPhone|iPod/.test(ua)) {
    return { device_type: "ios", device_label: "iPhone", os_name: "iOS", browser_name };
  }
  // iPadOS Safari reports a Macintosh UA but keeps a Mobile token.
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && /Mobile\//.test(ua))) {
    return { device_type: "ios", device_label: "iPad", os_name: "iPadOS", browser_name };
  }
  if (/Android/.test(ua)) {
    // D3: coarse label only — the exact model string from the UA is not
    // retained as a device fingerprint.
    const isTablet = !/Mobile/.test(ua);
    return {
      device_type: "android",
      device_label: isTablet ? "Android tablet" : "Android phone",
      os_name: "Android",
      browser_name,
    };
  }
  if (/CrOS/.test(ua)) {
    return { device_type: "desktop", device_label: "Chromebook", os_name: "ChromeOS", browser_name };
  }
  if (/Windows/.test(ua)) {
    return { device_type: "desktop", device_label: "Windows PC", os_name: "Windows", browser_name };
  }
  if (/Macintosh|Mac OS X/.test(ua)) {
    return { device_type: "desktop", device_label: "Mac", os_name: "macOS", browser_name };
  }
  if (/Linux|X11/.test(ua)) {
    return { device_type: "desktop", device_label: "Linux PC", os_name: "Linux", browser_name };
  }
  return { device_type: "other", device_label: "Unknown device", os_name: "Unknown", browser_name };
}
