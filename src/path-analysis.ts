import type { Config } from "./config.js";

/**
 * Match a file path against a glob pattern.
 * Supports ** (any path segments), * (any non-separator chars), and ? (single char).
 * No npm dependencies — uses native RegExp.
 */
export function matchesGlob(pattern: string, filePath: string): boolean {
  // Escape special regex chars except our glob wildcards
  const regexStr = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape regex specials
    .replace(/\\\*\\\*/g, "__DS__") // protect ** temporarily
    .replace(/\*/g, "[^/]*") // * → match within segment
    .replace(/__DS__\//g, "(?:[^/]+/)*") // **/ → zero or more path segments
    .replace(/__DS__/g, ".*"); // trailing ** → anything

  return new RegExp(`^${regexStr}$`).test(filePath);
}

/**
 * Return the list of component names affected by the given set of changed files.
 */
export function determineAffectedComponents(
  changedFiles: string[],
  config: Config
): string[] {
  return config.components
    .filter((component) =>
      changedFiles.some((file) =>
        component.paths.some((pattern) => matchesGlob(pattern, file))
      )
    )
    .map((c) => c.name);
}

/**
 * For a given category and list of affected components, return the map of
 * component → subjobs[] that the Worker should expect callbacks for.
 *
 * Components with no capability entry for this category are silently excluded.
 * An empty returned Map means no component can handle this category → auto-skip.
 */
export function computeExpected(
  affectedComponents: string[],
  category: string,
  config: Config
): Map<string, string[]> {
  const expected = new Map<string, string[]>();

  for (const component of affectedComponents) {
    const subjobs = config.capabilities[component]?.[category];
    if (subjobs !== undefined && subjobs.length > 0) {
      expected.set(component, subjobs);
    }
  }

  return expected;
}
