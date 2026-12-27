// Server addresses, in one place.
//
// Set REACT_APP_API_BASE_URL (and, if they differ, REACT_APP_API_V1_URL,
// REACT_APP_API_V2_URL, REACT_APP_WS_URL) to choose the server. Without them a
// production build talks to the live server and `npm start` to the test server.

const env = {
  apiBase: process.env.REACT_APP_API_BASE_URL,
  apiV1: process.env.REACT_APP_API_V1_URL,
  apiV2: process.env.REACT_APP_API_V2_URL,
  ws: process.env.REACT_APP_WS_URL,
  version: process.env.REACT_APP_VERSION,
};

const trim = (url) => (url || "").trim().replace(/\/+$/, "");

const DEFAULT_BASE =
  process.env.NODE_ENV === "production"
    ? "https://api01.spycenow.com"
    : "https://testapi.spycenow.com";

export const API_BASE_URL =
  trim(env.apiBase) || trim(env.apiV1).replace(/\/api\/v1$/, "") || DEFAULT_BASE;
export const BASE_URL = trim(env.apiV1) || `${API_BASE_URL}/api/v1`;
export const API_V2_URL = trim(env.apiV2) || `${API_BASE_URL}/api/v2`;
export const WS_BASE = trim(env.ws) || `${API_BASE_URL.replace(/^http/, "ws")}/ws`;
export const APP_VERSION = env.version || "1.0.0";
