// ============================================================
// api/index.js  —  Central API layer for Dating App Frontend
// ============================================================

import {
  API_BASE_URL,
  BASE_URL,
  API_V2_URL,
  APP_VERSION,
  WS_BASE,
} from "../config";

export { API_BASE_URL, BASE_URL, API_V2_URL, APP_VERSION, WS_BASE };

// One id per browser, so limits and "log out this device" do not hit everybody.
const DEVICE_KEY = "spyce_device_id";
let _memoryDeviceId = "";
export const getDeviceId = () => {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
  } catch {
    /* storage blocked: keep the id for this page only */
  }
  if (!_memoryDeviceId) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    _memoryDeviceId = `web-${Array.from(bytes, (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")}`;
  }
  try {
    localStorage.setItem(DEVICE_KEY, _memoryDeviceId);
  } catch {
    /* ignore */
  }
  return _memoryDeviceId;
};

// ─── Token helpers ───────────────────────────────────────────
export const getAccessToken = () => localStorage.getItem("access_token");
export const getRefreshToken = () => localStorage.getItem("refresh_token");
export const saveTokens = (access, refresh) => {
  localStorage.setItem("access_token", access);
  localStorage.setItem("refresh_token", refresh);
};
export const clearTokens = () => {
  localStorage.removeItem("access_token");
  localStorage.removeItem("refresh_token");
  try {
    // Unsent messages belong to the account that wrote them.
    Object.keys(localStorage)
      .filter((k) => k.startsWith("chat_draft_"))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* ignore */
  }
};

// ─── Default headers ─────────────────────────────────────────
export const authHeaders = () => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${getAccessToken()}`,
});

// ─── Single-flight refresh (prevents ROTATE_REFRESH_TOKENS race → 401 storm)
let _refreshInFlight = null;
let _redirectingToLogin = false;
// True only when the server refused the refresh token (not when offline).
let _refreshRefused = false;

const getErrorMessage = (errorData, status) => {
  if (!errorData) return `HTTP error! status: ${status}`;
  if (errorData.detail) return errorData.detail;
  if (errorData.message) return errorData.message;
  if (errorData.error) return errorData.error;
  if (typeof errorData === "object" && !Array.isArray(errorData)) {
    const values = Object.values(errorData).flat();
    if (values.length > 0) return values.join(" ");
  }
  return `HTTP error! status: ${status}`;
};

function forceLogoutToLogin() {
  if (_redirectingToLogin) return;
  _redirectingToLogin = true;
  clearTokens();
  try {
    Object.keys(sessionStorage)
      .filter((k) => k.startsWith("opt_cache_"))
      .forEach((k) => sessionStorage.removeItem(k));
  } catch {
    /* ignore */
  }
  if (typeof window !== "undefined" && !window.location.pathname.match(/^\/?$/)) {
    window.location.href = "/";
  }
}

// ─── Token refresh ───────────────────────────────────────────
export async function refreshAccessToken() {
  // Deduplicate concurrent refresh calls (Discover fires many apiFetch in parallel)
  if (_refreshInFlight) return _refreshInFlight;

  _refreshInFlight = (async () => {
    try {
      const refresh = getRefreshToken();
      _refreshRefused = !refresh;
      if (!refresh) return false;

      const res = await fetch(`${BASE_URL}/token/refresh/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh }),
      });

      if (res.ok) {
        const data = await res.json();
        // Always store rotated refresh when server returns one
        saveTokens(data.access, data.refresh || refresh);
        return true;
      }

      // Invalid/blacklisted/expired refresh — session is dead
      _refreshRefused = res.status === 401 || res.status === 403;
      return false;
    } catch {
      return false;
    } finally {
      _refreshInFlight = null;
    }
  })();

  return _refreshInFlight;
}

export const getValidAccessToken = async () => {
  const token = getAccessToken();
  if (!token) return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return token;

    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(
      decodeURIComponent(
        atob(base64)
          .split("")
          .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
          .join("")
      )
    );

    const now = Math.floor(Date.now() / 1000);
    // Refresh a bit early so parallel page loads share one refresh
    if (payload.exp - now < 60) {
      const refreshed = await refreshAccessToken();
      if (refreshed) return getAccessToken();
      // Token expired and refresh failed
      if (payload.exp <= now) return null;
    }
  } catch (err) {
    console.error("Error verifying access token expiration:", err);
  }
  return token;
};

// ─── Core fetch wrapper (handles 401 → auto-refresh) ─────────
async function apiFetch(path, options = {}) {
  // Absolute URL (e.g. feed v2) or path under /api/v1
  const url = path.startsWith("http://") || path.startsWith("https://")
    ? path
    : `${BASE_URL}${path}`;
  const validToken = await getValidAccessToken();
  const headers = {
    "Content-Type": "application/json",
    "X-App-Version": APP_VERSION,
    ...(validToken ? { Authorization: `Bearer ${validToken}` } : {}),
    ...options.headers,
  };

  const res = await fetch(url, {
    ...options,
    headers,
  });

  // Token expired / revoked → single refresh then one retry
  if (res.status === 401) {
    const refreshed = await refreshAccessToken();
    if (refreshed) {
      const retryToken = getAccessToken();
      const retryHeaders = {
        "Content-Type": "application/json",
        "X-App-Version": APP_VERSION,
        ...(retryToken ? { Authorization: `Bearer ${retryToken}` } : {}),
        ...options.headers,
      };
      const retryRes = await fetch(url, {
        ...options,
        headers: retryHeaders,
      });
      if (!retryRes.ok) {
        if (retryRes.status === 401) {
          forceLogoutToLogin();
          const err = new Error("Session expired. Please log in again.");
          err.status = 401;
          throw err;
        }
        const errorData = await retryRes.json().catch(() => ({}));
        const err = new Error(getErrorMessage(errorData, retryRes.status));
        err.status = retryRes.status;
        err.data = errorData;
        throw err;
      }
      return retryRes;
    }
    if (!_refreshRefused) {
      const err = new Error("Could not reach the server. Please try again.");
      err.status = 0;
      throw err;
    }
    forceLogoutToLogin();
    const err = new Error("Session expired. Please log in again.");
    err.status = 401;
    throw err;
  }

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    const err = new Error(getErrorMessage(errorData, res.status));
    err.status = res.status;
    err.data = errorData;
    throw err;
  }

  return res;
}

// Session-cached master options — public fetch (no auth header / no user throttle)
async function fetchOptionsCached(path, cacheKey, ttlMs = 60 * 60 * 1000) {
  try {
    const raw = sessionStorage.getItem(cacheKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.t && Date.now() - parsed.t < ttlMs && parsed.data != null) {
        return parsed.data;
      }
    }
  } catch {
    /* ignore */
  }
  // Plain fetch: catalogs are AllowAny; avoids authenticated burst counters
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { Accept: "application/json", "X-App-Version": APP_VERSION },
  });
  if (!res.ok) {
    // Fallback to authenticated path once if public fails
    const authRes = await apiFetch(path);
    const data = await authRes.json();
    try {
      sessionStorage.setItem(cacheKey, JSON.stringify({ t: Date.now(), data }));
    } catch {
      /* ignore */
    }
    return data;
  }
  const data = await res.json();
  try {
    sessionStorage.setItem(cacheKey, JSON.stringify({ t: Date.now(), data }));
  } catch {
    /* ignore quota */
  }
  return data;
}


// ============================================================
// AUTH
// ============================================================
export const authAPI = {
  // Step 1: Request OTP
  requestOTP: async (email, device_id = getDeviceId()) => {
    const res = await fetch(`${BASE_URL}/auth/register/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, device_id }),
    });
    return res.json();
  },

  // Step 2: Verify OTP → get tokens
  verifyOTP: async (email, otp, device_id = getDeviceId()) => {
    const res = await fetch(`${BASE_URL}/auth/otp/verify/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, otp, device_id }),
    });
    const data = await res.json();
    if (res.ok && data.access) {
      saveTokens(data.access, data.refresh);
    }
    return { ok: res.ok, data };
  },

  resendOTP: async (email, device_id = getDeviceId()) => {
    const res = await fetch(`${BASE_URL}/auth/otp/resend/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-App-Version": APP_VERSION },
      body: JSON.stringify({ email, device_id }),
    });
    return res.json();
  },

  // Logout (blacklists refresh token)
  // Always ends the session in this browser, also without internet.
  logout: async () => {
    const access = getAccessToken();
    const refresh = getRefreshToken();
    clearTokens();
    if (!refresh) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await fetch(`${BASE_URL}/auth/logout/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-App-Version": APP_VERSION,
          ...(access ? { Authorization: `Bearer ${access}` } : {}),
        },
        body: JSON.stringify({ refresh }),
        signal: controller.signal,
      });
    } catch {
      /* offline: the tokens are already gone from this browser */
    } finally {
      clearTimeout(timer);
    }
  },

  // Get short-lived WebSocket ticket
  getWsTicket: async () => {
    const res = await apiFetch("/auth/ws-ticket/", { method: "POST" });
    return res.json();
  },
};

// ============================================================
// USER
// ============================================================
export const userAPI = {
  // Get current logged-in user
  getMe: async () => {
    const res = await apiFetch("/users/me/");
    return res.json();
  },

  // Heartbeat + location update
  lastActive: async (lat, lon) => {
    const res = await apiFetch("/users/last-active/", {
      method: "POST",
      body: JSON.stringify({ lat, lon }),
    });
    return res.json();
  },

  // Delete account
  deleteAccount: async () => {
    const res = await apiFetch("/users/delete-account/", { method: "DELETE" });
    return res.status === 204;
  },
};

// ============================================================
// PROFILE
// ============================================================
export const profileAPI = {
  // Get my profile
  getMyProfile: async () => {
    const res = await apiFetch("/profile/me/");
    return res.json();
  },

  // Update my profile (partial update)
  updateMyProfile: async (fields) => {
    const res = await apiFetch("/profile/me/", {
      method: "PATCH",
      body: JSON.stringify(fields),
    });
    return res.json();
  },

  // Get any user's public profile
  getProfile: async (userId) => {
    const res = await apiFetch(`/profile/${userId}/`);
    return res.json();
  },

  checkUsernameAvailable: async (username) => {
    const res = await apiFetch(
      `/profile/username-available/?username=${encodeURIComponent(username)}`
    );
    return res.json();
  },
};

// ============================================================
// SUBSCRIPTION
// ============================================================
export const subscriptionAPI = {
  getStatus: async () => {
    const res = await apiFetch("/subscription/me/");
    return res.json();
  },
  purchase: async (idempotencyKey) => {
    const res = await apiFetch("/subscription/purchase/", {
      method: "POST",
      body: JSON.stringify({ idempotency_key: idempotencyKey }),
    });
    return res.json();
  },
};

// ============================================================
// DISCOVERY THEME
// ============================================================
export const themeAPI = {
  getOptions: async () => {
    const res = await apiFetch("/theme/options/");
    return res.json();
  },
  getMyTheme: async () => {
    const res = await apiFetch("/theme/me/");
    return res.json();
  },
  updateMyTheme: async (payload) => {
    const res = await apiFetch("/theme/me/", {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    return res.json();
  },
};

// ============================================================
// PROFILE IMAGES
// ============================================================
export const imageAPI = {
  // Upload profile image (multipart)
  upload: async (file) => {
    const form = new FormData();
    form.append("image", file);
    const validToken = await getValidAccessToken();
    const res = await fetch(`${BASE_URL}/images/upload/`, {
      method: "POST",
      headers: validToken ? { Authorization: `Bearer ${validToken}` } : {}, // no Content-Type — browser sets it with boundary
      body: form,
    });
    return res.json();
  },

  // Reorder images
  reorder: async (imagesArray) => {
    // imagesArray: [{ id: 12, order: 1 }, { id: 13, order: 2 }]
    const res = await apiFetch("/images/reorder/", {
      method: "PATCH",
      body: JSON.stringify({ images: imagesArray }),
    });
    return res.json();
  },

  // Delete image
  delete: async (imageId) => {
    const res = await apiFetch(`/images/${imageId}/`, { method: "DELETE" });
    return res.status === 204;
  },
};

// ============================================================
// FEED (Discovery)
// ============================================================
export const feedAPI = {
  /** Discover feed — FastAPI only (GET /api/v2/feed). */
  getFeed: async (count = 20, cursor = 0, filters = {}) => {
    const params = new URLSearchParams({ count: String(count), cursor: String(cursor) });
    if (filters.min_age != null) params.set("min_age", String(filters.min_age));
    if (filters.max_age != null) params.set("max_age", String(filters.max_age));
    if (filters.intent) params.set("intent", filters.intent);

    const city = (filters.city || "").trim();
    const state = (filters.state || "").trim();
    const country = (filters.country || "").trim();
    const usesRegion =
      filters.location_mode === "region" ||
      ((city || state || country) && filters.location_mode !== "distance");

    if (usesRegion && (city || state || country)) {
      params.set("location_mode", "region");
      if (city) params.set("city", city);
      if (state) params.set("state", state);
      if (country) params.set("country", country);
      const clat = filters.city_lat ?? filters.lat;
      const clon = filters.city_lon ?? filters.lon ?? filters.lng;
      if (clat != null && String(clat).length) params.set("city_lat", String(clat));
      if (clon != null && String(clon).length) params.set("city_lon", String(clon));
    } else {
      params.set("location_mode", "distance");
      if (filters.distance != null && filters.distance !== "") {
        params.set("distance", String(filters.distance));
      }
    }
    if (filters.currently_online) params.set("currently_online", "true");
    if (filters.include_liked) params.set("include_liked", "true");
    (filters.gender || []).forEach((g) => params.append("gender", String(g)));
    const res = await apiFetch(`${API_V2_URL}/feed?${params.toString()}`);
    return res.json();
  },
};

// ============================================================
// INTERACTIONS (Swipe)
// ============================================================
export const interactionAPI = {
  // Like (swipe right)
  like: async (targetUserId) => {
    const res = await apiFetch("/interaction/send/", {
      method: "POST",
      body: JSON.stringify({ target_user_id: targetUserId }),
    });
    return res.json();
  },

  // Pass (swipe left)
  pass: async (targetUserId) => {
    const res = await apiFetch("/interaction/pass/", {
      method: "POST",
      body: JSON.stringify({ target_user_id: targetUserId }),
    });
    return res.json();
  },

  // Get count of people who liked me
  getReceivedLikes: async () => {
    const res = await apiFetch("/interaction/received/");
    return res.json();
    // returns { count: 3, users: [] }
  },

  // Direct Conversation Request (Females only)
  startConversation: async (targetUserId, message) => {
    const res = await apiFetch("/interaction/start_conversation/", {
      method: "POST",
      body: JSON.stringify({ target_user_id: targetUserId, message }),
    });
    return res.json();
  },

  // Accept Conversation Request
  acceptRequest: async (senderId) => {
    const res = await apiFetch("/interaction/accept_request/", {
      method: "POST",
      body: JSON.stringify({ sender_id: senderId }),
    });
    return res.json();
  },
};

// ============================================================
// MATCHES
// ============================================================
export const matchAPI = {
  // Get all matches
  getMatches: async () => {
    const res = await apiFetch("/matches/");
    return res.json();
  },

  // Get single match
  getMatch: async (matchId) => {
    const res = await apiFetch(`/matches/${matchId}/`);
    return res.json();
  },
};

// ============================================================
// CONVERSATIONS & MESSAGES (Chat REST)
// ============================================================
export const chatAPI = {
  // Get all conversations
  getConversations: async () => {
    const res = await apiFetch("/conversations/");
    return res.json();
  },

  // Get single conversation
  getConversation: async (id) => {
    const res = await apiFetch(`/conversations/${id}/`);
    return res.json();
  },

  // Get messages in a conversation (newest first)
  getMessages: async (conversationId) => {
    const res = await apiFetch(`/messages/?conversation_id=${conversationId}`);
    return res.json();
  },

  // Send a message (REST — primary path for web client reliability)
  sendMessage: async (conversationId, text) => {
    const res = await apiFetch("/messages/", {
      method: "POST",
      body: JSON.stringify({
        conversation: conversationId,
        content: { text: String(text || "") },
        message_type: "text",
      }),
    });
    // apiFetch throws on !ok; parse body
    const data = await res.json();
    if (!data || (!data.id && data.error)) {
      const err = new Error(
        data?.error || data?.detail || "Send message failed",
      );
      err.data = data;
      throw err;
    }
    return data;
  },

  // Mark message as seen
  markSeen: async (messageId) => {
    const res = await apiFetch(`/messages/${messageId}/seen/`, {
      method: "POST",
    });
    return res.json();
  },

  // Upload chat media — throws with full server body on failure
  uploadMedia: async (conversationId, file, type = "image") => {
    const form = new FormData();
    form.append("media", file);
    form.append("message_type", type);
    const validToken = await getValidAccessToken();
    const res = await fetch(
      `${BASE_URL}/conversations/${conversationId}/upload_media/`,
      {
        method: "POST",
        headers: validToken ? { Authorization: `Bearer ${validToken}` } : {},
        body: form,
      },
    );
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = { error: `Non-JSON response (HTTP ${res.status})` };
    }
    if (!res.ok) {
      const msg =
        data?.detail ||
        data?.error ||
        data?.message ||
        (typeof data === "object" ? JSON.stringify(data) : String(data)) ||
        `Upload failed (HTTP ${res.status})`;
      const err = new Error(`${msg} [HTTP ${res.status}]`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  },

  // Local-first drafts (always works; server sync is best-effort)
  _draftKey: (conversationId) => `chat_draft_${conversationId}`,

  getLocalDraft: (conversationId) => {
    try {
      return localStorage.getItem(chatAPI._draftKey(conversationId)) || "";
    } catch {
      return "";
    }
  },

  setLocalDraft: (conversationId, content) => {
    try {
      const key = chatAPI._draftKey(conversationId);
      if (!content) localStorage.removeItem(key);
      else localStorage.setItem(key, content);
    } catch {
      /* ignore quota */
    }
  },

  // Get draft: localStorage first, optional silent server merge
  getDraft: async (conversationId) => {
    const local = chatAPI.getLocalDraft(conversationId);
    // Best-effort server load without throwing red UX; network may still 403
    // until backend deploy — we never block the UI on it.
    try {
      const res = await apiFetch(`/conversations/${conversationId}/draft/`);
      const data = await res.json();
      const remote = (data && data.content) || "";
      if (remote && !local) {
        chatAPI.setLocalDraft(conversationId, remote);
        return { content: remote };
      }
      if (local && remote !== local) {
        // Prefer local typing in progress
        return { content: local };
      }
      return { content: local || remote || "" };
    } catch {
      return { content: local || "" };
    }
  },

  // Save draft: always local; fire-and-forget server
  saveDraft: async (conversationId, content) => {
    chatAPI.setLocalDraft(conversationId, content || "");
    try {
      const res = await apiFetch(`/conversations/${conversationId}/draft/`, {
        method: "POST",
        body: JSON.stringify({ content: content || "" }),
      });
      return res.json();
    } catch {
      return { content: content || "" };
    }
  },

  // React to message (Add/Toggle)
  reactMessage: async (messageId, emoji) => {
    const res = await apiFetch(`/messages/${messageId}/react/`, {
      method: "POST",
      body: JSON.stringify({ emoji }),
    });
    return res.json();
  },

  // Report message
  reportMessage: async (messageId, reason, description) => {
    const res = await apiFetch(`/messages/${messageId}/report/`, {
      method: "POST",
      body: JSON.stringify({ reason, description }),
    });
    return res.json();
  },

  deleteConversation: async (id) => {
    const res = await apiFetch(`/conversations/${id}/`, {
      method: "DELETE",
    });
    return res.json();
  },

  leaveConversation: async (id) => {
    const res = await apiFetch(`/conversations/${id}/leave/`, {
      method: "POST",
    });
    return res.json();
  },
};

// ============================================================
// MOOD
// ============================================================
export const moodAPI = {
  // Get my moods
  getMyMoods: async () => {
    const res = await apiFetch("/mood/");
    return res.json();
  },

  // Set moods (up to 3 IDs)
  setMoods: async (moodIds) => {
    const res = await apiFetch("/mood/", {
      method: "POST",
      body: JSON.stringify({ mood_ids: moodIds }),
    });
    return res.json();
  },

  // Get mood options (for dropdown)
  getMoodOptions: async () => {
    const res = await apiFetch("/mood_options/");
    return res.json();
  },
};

// ============================================================
// MASTER OPTIONS (session-cached — avoids burst throttle / 429)
// ============================================================
export const optionsAPI = {
  getIntents: () => fetchOptionsCached("/intents/", "opt_cache_intents"),
  getTurnOns: () => fetchOptionsCached("/turn_ons/", "opt_cache_turn_ons"),
  getLanguages: () => fetchOptionsCached("/languages/", "opt_cache_languages"),
  getMoodOpts: () => fetchOptionsCached("/mood_options/", "opt_cache_moods"),
  getGenders: () => fetchOptionsCached("/genders/", "opt_cache_genders"),
  getSexualities: () =>
    fetchOptionsCached("/sexualities/", "opt_cache_sexualities"),
};

// ============================================================
// SOCIAL (Confessions)
// ============================================================
export const socialAPI = {
  getMoodTags: async () => {
    const res = await apiFetch("/social/moods/");
    return res.json();
  },

  // Post a confession
  post: async ({ text, mood_tag, language = "en", latitude, longitude }) => {
    const res = await apiFetch("/social/", {
      method: "POST",
      body: JSON.stringify({ text, mood_tag, language, latitude, longitude }),
    });
    return res.json();
  },

  // Nearby feed
  getFeed: async (lat, lon) => {
    const res = await apiFetch(`/social/feed/?lat=${lat}&lon=${lon}`);
    return res.json();
  },

  relate: async (id) => {
    const r = await apiFetch(`/social/${id}/relate/`, { method: "POST" });
    return r.json();
  },
  repost: async (id, thought) => {
    const r = await apiFetch(`/social/${id}/repost/`, {
      method: "POST",
      body: JSON.stringify({ type: "REPOST", repost_thought: thought }),
    });
    return r.json();
  },
  report: async (id, reason = "SPAM", description = "") => {
    const r = await apiFetch(`/social/${id}/report/`, {
      method: "POST",
      body: JSON.stringify({ reason, description }),
    });
    return r.json();
  },

  getWhispers: async (id) => {
    const r = await apiFetch(`/social/${id}/whispers/`);
    return r.json();
  },
  addWhisper: async (id, text, is_anonymous = true) => {
    const r = await apiFetch(`/social/${id}/whispers/`, {
      method: "POST",
      body: JSON.stringify({ text, is_anonymous }),
    });
    return r.json();
  },

  chatRequest: async (id, message) => {
    const r = await apiFetch(`/social/${id}/chat-request/`, {
      method: "POST",
      body: JSON.stringify({ message }),
    });
    return r.json();
  },
};

// ============================================================
// VERIFICATION
// ============================================================
export const verificationAPI = {
  getChallenge: async () => {
    const res = await apiFetch("/verification/challenge/", { method: "POST" });
    return res.json();
  },

  upload: async (poseType, file) => {
    const form = new FormData();
    form.append("pose_type", poseType);
    form.append("image", file);
    const validToken = await getValidAccessToken();
    const res = await fetch(`${BASE_URL}/verification/upload/`, {
      method: "POST",
      headers: validToken ? { Authorization: `Bearer ${validToken}` } : {},
      body: form,
    });
    return res.json();
  },

  getStatus: async () => {
    const res = await apiFetch("/verification/status/");
    return res.json();
  },

  // Complete FaceIO Verification
  completeFaceIO: async (facialId) => {
    const res = await apiFetch("/verification/faceio-complete/", {
      method: "POST",
      body: JSON.stringify({ facial_id: facialId }),
    });
    return res.json();
  },

  /** Dev/staging mock liveness bypass (no skip on onboarding — must complete). */
  mockComplete: async () => {
    const res = await apiFetch("/verification/mock-complete/", {
      method: "POST",
    });
    return res.json();
  },

  /** Real AWS mode: create Face Liveness session (backend only). */
  startSession: async () => {
    const res = await apiFetch("/verification/start/", { method: "POST" });
    return res.json();
  },

  /** Real AWS mode: after client liveness UI finishes. */
  completeSession: async (sessionId) => {
    const res = await apiFetch("/verification/complete/", {
      method: "POST",
      body: JSON.stringify({ session_id: sessionId }),
    });
    return res.json();
  },
};

// ============================================================
// CALLS (WebRTC calling)
// ============================================================
export const callAPI = {
  getIceServers: async (forceTurn = false, stunOnly = false) => {
    const res = await apiFetch(`/call/ice-servers/?force_turn=${forceTurn}&stun_only=${stunOnly}`);
    return res.json();
  },
  submitNetworkProfile: async (profile) => {
    const res = await apiFetch("/call/network-profile/", {
      method: "POST",
      body: JSON.stringify(profile),
    });
    return res.json();
  },
  getConnectionPrediction: async (calleeId) => {
    const res = await apiFetch(`/call/connection-prediction/?callee_id=${calleeId}`);
    return res.json();
  },
  getAdaptiveIceConfig: async (calleeId) => {
    const res = await apiFetch(`/call/adaptive-ice-config/?callee_id=${calleeId}`);
    return res.json();
  },
  getIceAnalytics: async (days = 7) => {
    const res = await apiFetch(`/call/ice-analytics/?days=${days}`);
    return res.json();
  },
  getP2PStats: async () => {
    const res = await apiFetch("/call/p2p-stats/");
    return res.json();
  },
  submitIceState: async (stateData) => {
    const res = await apiFetch("/call/ice-state/", {
      method: "POST",
      body: JSON.stringify(stateData),
    });
    return res.json();
  },
  submitMetrics: async (metricsData) => {
    const res = await apiFetch("/call/metrics/", {
      method: "POST",
      body: JSON.stringify(metricsData),
    });
    return res.json();
  },
  getQuota: async () => {
    const res = await apiFetch("/call/quota/");
    return res.json();
  },
  addMinutes: async (minutes) => {
    const res = await apiFetch("/call/add-minutes/", {
      method: "POST",
      body: JSON.stringify({ minutes }),
    });
    return res.json();
  },
};


// ============================================================
// GEOLOCATION
// ============================================================
export const geoAPI = {
  reverseGeocode: async (lat, lng) => {
    const res = await apiFetch(`/geo/reverse/?lat=${lat}&lng=${lng}`);
    return res.json();
  },
  /** City suggestions: GET /geo/autocomplete/?q= (alias /geo/cities/) */
  autocompleteCity: async (query, limit = 12) => {
    const q = (query || "").trim();
    if (q.length < 2) return [];
    const res = await apiFetch(
      `/geo/autocomplete/?q=${encodeURIComponent(q)}&limit=${limit}`,
    );
    return res.json();
  },
  suggestCities: async (query, limit = 12) => {
    const q = (query || "").trim();
    if (q.length < 2) return [];
    const res = await apiFetch(
      `/geo/cities/?q=${encodeURIComponent(q)}&limit=${limit}`,
    );
    return res.json();
  },
};

// ============================================================
// MODERATION (Reporting)
// ============================================================
export const moderationAPI = {
  submitReport: async ({ reportedUserId, reason, description, targetType, targetId, messageId, postId, confessionId }) => {
    const body = { reported_user_id: reportedUserId, reason, description };
    if (targetType) body.target_type = targetType;
    if (targetId) body.target_id = targetId;
    if (messageId) body.message_id = messageId;
    if (postId) body.post_id = postId;
    if (confessionId) body.confession_id = confessionId;

    const res = await apiFetch("/moderation/moderation/report/", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return res.json();
  },
};

// ============================================================
// CONFESSION REQUESTS
// ============================================================
export const confessionRequestAPI = {
  listRequests: async () => {
    const res = await apiFetch("/confession-requests/");
    return res.json();
  },
  acceptRequest: async (id) => {
    const res = await apiFetch(`/confession-requests/${id}/accept/`, {
      method: "POST",
    });
    return res.json();
  },
  rejectRequest: async (id) => {
    const res = await apiFetch(`/confession-requests/${id}/reject/`, {
      method: "POST",
    });
    return res.json();
  },
};

// ============================================================
// WEBSOCKET helpers
// ============================================================
export const wsURL = {
  chat: (conversationId, ticket) =>
    `${WS_BASE}/chat/${conversationId}/?ticket=${ticket}`,
  call: (ticket) => `${WS_BASE}/call/?ticket=${ticket}`,
  // DISABLED / NOT SHIPPED — Blind Date WS (store moderation). Do not use in product UI.
  blindDate: (ticket) => `${WS_BASE}/blind-date/?ticket=${ticket}`,
  notifications: (ticket) => `${WS_BASE}/notifications/?ticket=${ticket}`,
};
