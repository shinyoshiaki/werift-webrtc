import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * No monkey-patching in `packages/*\/src` (root AGENTS.md, Don't): code does
 * not redefine or replace properties / methods of an object it did not create
 * (another module's instance, prototype or exported object); the owner offers
 * an injection point instead. This test finds the usual means; the only
 * allowed ones are in {@link ALLOWED} (DOM event semantics and the polyfill's
 * globals), each with a comment at its declaration.
 */
const PACKAGES = join(__dirname, "../..");

const ALLOWED: Record<string, string> = {
  "webrtc/src/dataChannel.ts: defineProperty(event":
    "DOM Event: target / currentTarget of an event the channel dispatches itself",
  "webrtc/src/helper.ts: defineProperty(event":
    "DOM Event: `type` of an event-like object passed to a handler",
  "webrtc/src/media/domEventTarget.ts: defineProperty(event":
    "DOM Event: a passive listener cannot preventDefault()",
  "webrtc/src/media/domEventTarget.ts: delete(event":
    "DOM Event: restores preventDefault() after a passive listener",
  "webrtc/src/polyfill/browserIdentity.ts: defineProperty(navigatorObject":
    "polyfill: the global navigator's userAgent",
  "webrtc/src/polyfill/windowEvents.ts: defineProperty(this.window":
    "polyfill: addEventListener / removeEventListener / dispatchEvent on the global window (and their restore)",
  "webrtc/src/polyfill/windowEvents.ts: delete(this.window":
    "polyfill: uninstall removes the window event methods it added",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")
      ? [path]
      : [];
  });
}

function packageSources() {
  return readdirSync(PACKAGES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const src = join(PACKAGES, entry.name, "src");
      try {
        return sourceFiles(src);
      } catch {
        return [];
      }
    });
}

/**
 * Names bound to an object this file creates and owns: a literal, a function,
 * `Object.create(…)`, or `new X` of a class `X` declared in this file. An
 * instance of another module's class is not owned.
 */
function ownObjects(text: string) {
  const classes = new Set(
    [...text.matchAll(/\bclass\s+(\w+)/g)].map((match) => match[1]),
  );
  const own = new Set<string>();
  for (const [, name, created] of text.matchAll(
    /\b(?:const|let)\s+(\w+)(?:\s*:[^=]+)?\s*=\s*(new\s+[\w.]+|\{|\(|function\b|Object\.create\()/g,
  )) {
    const constructed = /^new\s+([\w.]+)/.exec(created)?.[1];
    if (constructed === undefined || classes.has(constructed)) own.add(name);
  }
  return own;
}

const TARGETED =
  /Object\.(defineProperty|defineProperties|setPrototypeOf)\(\s*([\w.]+)/g;
const ASSIGN_ONTO_CLASS =
  /Object\.assign\(\s*((?!Object\.)(?:[A-Z]\w*|[\w.]+\.prototype)\b[\w.]*)/g;
/** `delete (obj as …).prop`: removing a property of a foreign object. */
const CAST_DELETE = /\bdelete\s*\(\s*([\w.]+)\s+as\b/g;
const PROTOTYPE_ASSIGNMENT = /\b([\w.]+\.prototype\.\w+)\s*=[^=]/g;
/** A wrapper: `const original = obj.method;` (or `.bind(…)`), later called, and `obj.method = …`. */
const SAVED_METHOD =
  /\b(?:const|let)\s+(\w+)\s*=\s*([a-z]\w*(?:\.\w+)*)\.(\w+)(?:\.bind\([^)]*\))?\s*;/g;

function isWrapper(
  text: string,
  saved: string,
  object: string,
  method: string,
) {
  const called = new RegExp(
    `(?<![\\w.]|(?:get|set|function|async)\\s+)${saved}(?:\\.call)?\\(`,
  ).test(text);
  const reassigned = new RegExp(
    `\\b${object.replace(/\./g, "\\.")}\\.${method}\\s*=[^=]`,
  ).test(text);
  return called && reassigned;
}

function findMonkeyPatches() {
  const found = new Set<string>();
  for (const file of packageSources()) {
    const text = readFileSync(file, "utf8");
    const name = relative(PACKAGES, file);
    const own = ownObjects(text);
    for (const [, method, target] of text.matchAll(TARGETED)) {
      if (target === "this" || own.has(target)) continue;
      found.add(`${name}: ${method}(${target}`);
    }
    for (const [, target] of text.matchAll(ASSIGN_ONTO_CLASS)) {
      found.add(`${name}: assign(${target}`);
    }
    for (const [, target] of text.matchAll(CAST_DELETE)) {
      if (target === "this" || own.has(target)) continue;
      found.add(`${name}: delete(${target}`);
    }
    for (const [, target] of text.matchAll(PROTOTYPE_ASSIGNMENT)) {
      found.add(`${name}: ${target} =`);
    }
    for (const [, saved, object, method] of text.matchAll(SAVED_METHOD)) {
      if (object === "this") continue;
      if (isWrapper(text, saved, object, method)) {
        found.add(`${name}: ${object}.${method} =`);
      }
    }
  }
  return [...found].sort();
}

describe("monkey-patching", () => {
  test("packages/*/src に許可リスト外のモンキーパッチがない", () => {
    // Act: 全パッケージの src からモンキーパッチの手段を探す
    const found = findMonkeyPatches();

    // Assert: 見つかったものはすべて許可リスト（DOM の Event の意味論と polyfill のグローバル）にある
    expect(found.filter((entry) => !(entry in ALLOWED))).toEqual([]);
  });

  test("許可リストの項目はすべて実在する", () => {
    // Act: 全パッケージの src からモンキーパッチの手段を探す
    const found = new Set(findMonkeyPatches());

    // Assert: もう存在しない許可は残さない
    expect(Object.keys(ALLOWED).filter((entry) => !found.has(entry))).toEqual(
      [],
    );
  });

  test("検出器は代表的な手段を見つける", () => {
    // Arrange: 違反の書き方を並べた仮のソース
    const samples = [
      'Object.defineProperty(engine, "recordSeqEpoch0", { get });',
      "Object.defineProperties(request, {});",
      "Object.setPrototypeOf(remote, Other.prototype);",
      "Object.assign(Message.prototype, { bytes: 1 });",
      "Socket.prototype.send = () => {};",
      "delete (request as { bytes?: Buffer }).bytes;",
      "const originalStop = track.stop;\ntrack.stop = () => {\n  originalStop();\n};",
    ];

    // Act / Assert: 各書き方が少なくとも 1 つのパターンに当たる
    for (const sample of samples) {
      const hit =
        [...sample.matchAll(TARGETED)].length +
        [...sample.matchAll(ASSIGN_ONTO_CLASS)].length +
        [...sample.matchAll(PROTOTYPE_ASSIGNMENT)].length +
        [...sample.matchAll(CAST_DELETE)].length +
        [...sample.matchAll(SAVED_METHOD)].filter(([, saved, object, method]) =>
          isWrapper(sample, saved, object, method),
        ).length;
      expect(hit, sample).toBeGreaterThan(0);
    }
  });
});
