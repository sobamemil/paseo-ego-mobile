import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";

interface PlatformHolder {
  __EGO_TEST_PLATFORM_OS__?: string;
}

const platformHolder = globalThis as PlatformHolder;
const platformStubSource = [
  "export const Platform = {",
  "  get OS() { return globalThis.__EGO_TEST_PLATFORM_OS__; },",
  "};",
].join("\n");
const platformStubDir = mkdtempSync(join(tmpdir(), "ego-client-web-"));
const platformStubPath = join(platformStubDir, "react-native-stub.mjs");
writeFileSync(platformStubPath, platformStubSource);
after(() => rmSync(platformStubDir, { recursive: true, force: true }));

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return {
        url: pathToFileURL(platformStubPath).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const webModulePromise = import("../client/web");

async function loadWebHelpers() {
  const webModule = await webModulePromise;
  return {
    detectClientRuntime: webModule.detectClientRuntime,
    isWebDocumentFocused: webModule.isWebDocumentFocused,
  };
}

function setPlatform(os: string): void {
  platformHolder.__EGO_TEST_PLATFORM_OS__ = os;
}

function setGlobal(key: string, value: unknown): () => void {
  const target = globalThis as Record<string, unknown>;
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (value === undefined) {
    Reflect.deleteProperty(target, key);
  } else {
    Object.defineProperty(target, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  return () => {
    if (descriptor) {
      Object.defineProperty(target, key, descriptor);
    } else {
      Reflect.deleteProperty(target, key);
    }
  };
}

async function withGlobals<T>(
  values: Record<string, unknown>,
  run: () => T | Promise<T>,
): Promise<T> {
  const restores = Object.entries(values).map(([key, value]) => setGlobal(key, value));
  try {
    return await run();
  } finally {
    for (const restore of restores.reverse()) {
      restore();
    }
  }
}

test("native mobile platforms map to native_mobile regardless of web globals", async () => {
  const { detectClientRuntime, isWebDocumentFocused } = await loadWebHelpers();
  for (const platform of ["ios", "android"]) {
    setPlatform(platform);
    await withGlobals({
      paseoDesktop: {},
      navigator: { userAgent: "Android Mobile" },
    }, () => {
      assert.equal(detectClientRuntime(), "native_mobile", platform);
      assert.equal(isWebDocumentFocused(), false, platform);
    });
  }
});

test("web with the desktop bridge detected as a non-null object maps to desktop_electron", async () => {
  const { detectClientRuntime } = await loadWebHelpers();
  setPlatform("web");
  await withGlobals({
    paseoDesktop: { version: "1.0.0" },
    navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile" },
    matchMedia: () => ({ matches: true }),
  }, () => {
    assert.equal(detectClientRuntime(), "desktop_electron");
  });

  for (const bridge of [null, "bridge", 42, true]) {
    await withGlobals({
      paseoDesktop: bridge,
      navigator: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" },
      matchMedia: () => ({ matches: false }),
    }, () => {
      assert.equal(detectClientRuntime(), "desktop_web", String(bridge));
    });
  }
});

test("mobile web detection covers userAgentData, mobile user agents, iPadOS touch, and coarse pointers", async () => {
  const { detectClientRuntime } = await loadWebHelpers();
  setPlatform("web");
  const cases: Array<{ name: string; globals: Record<string, unknown>; expected: "mobile_web" | "desktop_web" }> = [
    {
      name: "userAgentData.mobile true",
      globals: {
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", userAgentData: { mobile: true } },
        matchMedia: () => ({ matches: false }),
      },
      expected: "mobile_web",
    },
    {
      name: "userAgentData.mobile false",
      globals: {
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", userAgentData: { mobile: false } },
        matchMedia: () => ({ matches: false }),
      },
      expected: "desktop_web",
    },
    {
      name: "Android user agent",
      globals: { navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit Mobile" } },
      expected: "mobile_web",
    },
    {
      name: "iPhone user agent",
      globals: { navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" } },
      expected: "mobile_web",
    },
    {
      name: "iPad user agent",
      globals: { navigator: { userAgent: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)" } },
      expected: "mobile_web",
    },
    {
      name: "iPadOS desktop user agent with multitouch",
      globals: {
        navigator: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
          maxTouchPoints: 5,
        },
      },
      expected: "mobile_web",
    },
    {
      name: "Macintosh with single touch point stays desktop",
      globals: {
        navigator: {
          userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
          maxTouchPoints: 1,
        },
        matchMedia: () => ({ matches: false }),
      },
      expected: "desktop_web",
    },
    {
      name: "coarse pointer only",
      globals: {
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        matchMedia: (query: string) => ({ matches: query === "(pointer: coarse)" }),
      },
      expected: "mobile_web",
    },
    {
      name: "coarse and fine pointers both match",
      globals: {
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        matchMedia: () => ({ matches: true }),
      },
      expected: "desktop_web",
    },
    {
      name: "no navigator or matchMedia",
      globals: { navigator: undefined, matchMedia: undefined },
      expected: "desktop_web",
    },
    {
      name: "matchMedia throws",
      globals: {
        navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
        matchMedia: () => {
          throw new Error("blocked");
        },
      },
      expected: "desktop_web",
    },
  ];

  for (const entry of cases) {
    await withGlobals(entry.globals, () => {
      assert.equal(detectClientRuntime(), entry.expected, entry.name);
    });
  }
});

test("isWebDocumentFocused requires web, visibility visible, and document focus", async () => {
  const { isWebDocumentFocused } = await loadWebHelpers();
  setPlatform("web");
  await withGlobals({
    document: { visibilityState: "visible", hasFocus: () => true },
  }, () => {
    assert.equal(isWebDocumentFocused(), true);
  });

  await withGlobals({
    document: { visibilityState: "hidden", hasFocus: () => true },
  }, () => {
    assert.equal(isWebDocumentFocused(), false);
  });

  await withGlobals({
    document: { visibilityState: "visible", hasFocus: () => false },
  }, () => {
    assert.equal(isWebDocumentFocused(), false);
  });

  await withGlobals({
    document: { visibilityState: "visible" },
  }, () => {
    assert.equal(isWebDocumentFocused(), false);
  });

  await withGlobals({
    document: undefined,
  }, () => {
    assert.equal(isWebDocumentFocused(), false);
  });

  setPlatform("ios");
  await withGlobals({
    document: { visibilityState: "visible", hasFocus: () => true },
  }, () => {
    assert.equal(isWebDocumentFocused(), false);
  });
});
