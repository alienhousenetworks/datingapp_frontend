import { act, renderHook } from "@testing-library/react";
import useAuth from "./useAuth";
import { getDeviceId } from "../api";

beforeAll(() => {
  if (!global.crypto?.getRandomValues) {
    Object.defineProperty(global, "crypto", {
      value: require("crypto").webcrypto,
      configurable: true,
    });
  }
});

beforeEach(() => {
  localStorage.clear();
  global.fetch = jest.fn(() => Promise.reject(new TypeError("offline")));
});

test("without internet nobody gets in", async () => {
  const onLogin = jest.fn();
  const { result } = renderHook(() => useAuth());
  await act(() => result.current.requestOTP());
  expect(result.current.step).toBe("email");
  expect(result.current.error).toMatch(/could not reach the server/i);
  await act(() => result.current.verifyOTP(onLogin));
  expect(onLogin).not.toHaveBeenCalled();
  expect(result.current.user).toBeNull();
});

test("logout works without internet", async () => {
  localStorage.setItem("access_token", "a");
  localStorage.setItem("refresh_token", "r");
  const { result } = renderHook(() => useAuth());
  await act(() => result.current.logout());
  expect(localStorage.getItem("access_token")).toBeNull();
  expect(localStorage.getItem("refresh_token")).toBeNull();
});

test("each browser keeps its own device id", () => {
  const id = getDeviceId();
  expect(id).toMatch(/^web-[0-9a-f]{32}$/);
  expect(getDeviceId()).toBe(id);
});
