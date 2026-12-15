import type { Awareness } from "y-protocols/awareness";

export const AWARENESS_FALLBACK_COLORS = [
  "#38bdf8",
  "#34d399",
  "#fbbf24",
  "#f472b6",
  "#a78bfa",
  "#fb7185",
  "#2dd4bf",
] as const;

const STRICT_HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const MAX_DISPLAY_NAME_LENGTH = 64;

/**
 * Validates that a collaborator color is strictly a `#rrggbb` or `#rrggbbaa` hex
 * literal (preventing raw CSS declaration injection into CodeMirror `style` attributes).
 */
export function sanitizeAwarenessColor(value: unknown, fallback = "#38bdf8"): string {
  if (typeof value === "string" && STRICT_HEX_COLOR_REGEX.test(value)) {
    return value;
  }
  return STRICT_HEX_COLOR_REGEX.test(fallback) ? fallback : "#38bdf8";
}

/**
 * Normalizes a collaborator display name to a non-empty bounded string,
 * rejecting numbers, objects, or blank strings.
 */
export function sanitizeAwarenessName(value: unknown, fallback = "Collaborator"): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH);
    }
  }
  return fallback;
}

/**
 * Sanitizes all remote peer `state.user` objects in-place on an Awareness instance
 * before consumers (HeaderBar, CodeMirror yCollab) read them.
 */
export function sanitizeAwarenessStates(awareness: Awareness): void {
  const states = awareness.getStates();
  const localId = awareness.clientID;

  states.forEach((state, clientId) => {
    if (clientId === localId || !state || typeof state !== "object") {
      return;
    }
    const rawUser = (state as Record<string, unknown>).user;
    if (rawUser === undefined || rawUser === null) {
      return;
    }

    const fallbackColor =
      AWARENESS_FALLBACK_COLORS[Math.abs(clientId) % AWARENESS_FALLBACK_COLORS.length];

    if (typeof rawUser !== "object" || Array.isArray(rawUser)) {
      (state as Record<string, unknown>).user = {
        name: "Collaborator",
        color: fallbackColor,
        colorLight: `${fallbackColor}33`,
      };
      return;
    }

    const userRecord = rawUser as Record<string, unknown>;
    const safeColor = sanitizeAwarenessColor(userRecord.color, fallbackColor);
    const baseSixHex = safeColor.slice(0, 7);
    const safeColorLight = sanitizeAwarenessColor(
      userRecord.colorLight,
      `${baseSixHex}33`,
    );
    const safeName = sanitizeAwarenessName(userRecord.name, "Collaborator");

    (state as Record<string, unknown>).user = {
      ...userRecord,
      name: safeName,
      color: safeColor,
      colorLight: safeColorLight,
    };
  });
}

/**
 * Wraps an `Awareness` instance so every `getStates()` read used by `yCollab`
 * automatically receives sanitized `user.name`, `user.color`, and `user.colorLight`.
 */
export function createSanitizedAwarenessProxy(awareness: Awareness): Awareness {
  sanitizeAwarenessStates(awareness);
  return new Proxy(awareness, {
    get(target, prop, receiver) {
      if (prop === "getStates") {
        return () => {
          sanitizeAwarenessStates(target);
          return target.getStates();
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
