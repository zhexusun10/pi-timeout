import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_BASH_TIMEOUT_SECONDS,
  formatTimeoutDetailed,
  MAX_BASH_TIMEOUT_SECONDS,
  parseTimeoutInput,
  readTimeoutSettings,
  writeTimeoutSettings,
} from "../lib/config.ts";

describe("config parsing and formatting", () => {
  it("defaults to 120 seconds", () => {
    assert.equal(DEFAULT_BASH_TIMEOUT_SECONDS, 120);
  });

  it("parses seconds, minutes, hours, decimals, reset/default, and off/none", () => {
    assert.deepEqual(parseTimeoutInput("180"), { ok: true, timeoutSeconds: 180 });
    assert.deepEqual(parseTimeoutInput("90s"), { ok: true, timeoutSeconds: 90 });
    assert.deepEqual(parseTimeoutInput("0.5s"), { ok: true, timeoutSeconds: 0.5 });
    assert.deepEqual(parseTimeoutInput("3m"), { ok: true, timeoutSeconds: 180 });
    assert.deepEqual(parseTimeoutInput("1.5 minutes"), { ok: true, timeoutSeconds: 90 });
    assert.deepEqual(parseTimeoutInput("1h"), { ok: true, timeoutSeconds: 3600 });
    assert.deepEqual(parseTimeoutInput("default"), { ok: true, timeoutSeconds: 120 });
    assert.deepEqual(parseTimeoutInput("RESET"), { ok: true, timeoutSeconds: 120 });
    assert.deepEqual(parseTimeoutInput("off"), { ok: true, timeoutSeconds: null });
    assert.deepEqual(parseTimeoutInput("none"), { ok: true, timeoutSeconds: null });
    assert.deepEqual(parseTimeoutInput("disabled"), { ok: true, timeoutSeconds: null });
  });

  it("rejects empty, zero, negative, sub-millisecond, overflowing, and malformed values", () => {
    for (const invalid of ["", "   ", "0", "0s", "-10", "-1m", "0.0001", "abc", "10d", `${MAX_BASH_TIMEOUT_SECONDS + 1}`]) {
      const result = parseTimeoutInput(invalid);
      assert.equal(result.ok, false, `Expected "${invalid}" to fail validation`);
    }
  });

  it("formats timeout values for display", () => {
    assert.equal(formatTimeoutDetailed(null), "off (no default)");
    assert.equal(formatTimeoutDetailed(30), "30s");
    assert.equal(formatTimeoutDetailed(45.5), "45.5s");
    assert.equal(formatTimeoutDetailed(180), "180s (3m)");
    assert.equal(formatTimeoutDetailed(3600), "3600s (1h)");
  });
});

describe("settings persistence", () => {
  it("falls back to 120s when file is missing or invalid, and persists updates atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-timeout-config-"));
    try {
      const file = join(dir, "pi-timeout.json");

      const defaults = { version: 1, defaultTimeoutSeconds: 120, backgroundEnabled: true } as const;
      assert.deepEqual(readTimeoutSettings(file), defaults);

      // Older version 1 configs keep their timeout and get background support by default.
      writeFileSync(file, JSON.stringify({ version: 1, defaultTimeoutSeconds: 180 }), "utf8");
      assert.deepEqual(readTimeoutSettings(file), { ...defaults, defaultTimeoutSeconds: 180 });

      const disabled = { ...defaults, defaultTimeoutSeconds: null, backgroundEnabled: false };
      assert.equal(writeTimeoutSettings(disabled, file), true);
      assert.deepEqual(readTimeoutSettings(file), disabled);

      assert.equal(writeTimeoutSettings({ ...defaults, defaultTimeoutSeconds: 0 }, file), false);
      assert.deepEqual(readTimeoutSettings(file), disabled);

      writeFileSync(file, "{not valid json", "utf8");
      assert.deepEqual(readTimeoutSettings(file), defaults);

      writeFileSync(file, JSON.stringify({ version: 2, defaultTimeoutSeconds: 60 }), "utf8");
      assert.deepEqual(readTimeoutSettings(file), defaults);

      writeFileSync(file, JSON.stringify({ version: 1, defaultTimeoutSeconds: -5 }), "utf8");
      assert.deepEqual(readTimeoutSettings(file), defaults);

      writeFileSync(file, JSON.stringify({ version: 1, backgroundEnabled: false }), "utf8");
      assert.deepEqual(readTimeoutSettings(file), { ...defaults, backgroundEnabled: false });

      writeFileSync(file, JSON.stringify({ version: 1, defaultTimeoutSeconds: 60, backgroundEnabled: "false" }), "utf8");
      assert.deepEqual(readTimeoutSettings(file), { ...defaults, defaultTimeoutSeconds: 60 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
