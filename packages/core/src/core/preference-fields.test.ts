import { describe, it, expect } from "vitest";
import {
  applyPreferenceField,
  assertFieldConfigsCover,
  FIELD_CONFIGS,
  PREFERENCE_KEYS,
} from "./preference-fields.js";
import { ScoutPreferencesSchema } from "./schemas.js";
import { ValidationError } from "./errors.js";

const defaults = ScoutPreferencesSchema.parse({});

describe("preference-fields", () => {
  describe("assertFieldConfigsCover", () => {
    it("FIELD_CONFIGS covers every schema preference key", () => {
      expect(() => assertFieldConfigsCover()).not.toThrow();
    });

    it("every preference key (incl. SLM triage) has a field config", () => {
      for (const key of PREFERENCE_KEYS) {
        expect(FIELD_CONFIGS[key]).toBeDefined();
      }
      // The keys that previously drifted out of the CLI map (#153).
      expect(FIELD_CONFIGS.slmTriageModel).toEqual({ type: "string" });
      expect(FIELD_CONFIGS.slmTriageHost).toEqual({ type: "string" });
    });
  });

  describe("applyPreferenceField", () => {
    it("parses the SLM triage keys the CLI map used to reject", () => {
      const updated = applyPreferenceField(
        defaults,
        "slmTriageModel",
        "gemma4:e4b",
      );
      expect(updated.slmTriageModel).toBe("gemma4:e4b");
    });

    it("applies +append / -remove array syntax (parity for MCP)", () => {
      const appended = applyPreferenceField(
        { ...defaults, excludeRepos: ["a/b"] },
        "excludeRepos",
        "+c/d",
      );
      expect(appended.excludeRepos).toEqual(["a/b", "c/d"]);

      const removed = applyPreferenceField(
        { ...defaults, excludeRepos: ["a/b", "c/d"] },
        "excludeRepos",
        "-a/b",
      );
      expect(removed.excludeRepos).toEqual(["c/d"]);
    });

    it("compares array entries case-insensitively while keeping stored spelling", () => {
      const removed = applyPreferenceField(
        { ...defaults, excludeRepos: ["Foo/Bar"] },
        "excludeRepos",
        "-foo/bar",
      );
      expect(removed.excludeRepos).toEqual([]);

      const unchanged = applyPreferenceField(
        { ...defaults, excludeRepos: ["Foo/Bar"] },
        "excludeRepos",
        "+foo/bar",
      );
      expect(unchanged.excludeRepos).toEqual(["Foo/Bar"]);

      const added = applyPreferenceField(
        { ...defaults, excludeRepos: ["Foo/Bar"] },
        "excludeRepos",
        "+Baz/Qux,foo/bar",
      );
      expect(added.excludeRepos).toEqual(["Foo/Bar", "Baz/Qux"]);
    });

    describe.each([
      "excludeRepos",
      "avoidRepos",
      "preferRepos",
      "aiPolicyBlocklist",
    ] as const)("%s entries must be owner/repo (#473)", (key) => {
      it("accepts owner/repo entries", () => {
        const updated = applyPreferenceField(
          defaults,
          key,
          "facebook/react, some-org/repo_1.js",
        );
        expect(updated[key]).toEqual(["facebook/react", "some-org/repo_1.js"]);
      });

      it.each(["react", "not a repo", "facebook/", "/react", "a/b/c"])(
        "rejects %j and names it",
        (entry) => {
          expect(() => applyPreferenceField(defaults, key, entry)).toThrow(
            ValidationError,
          );
          expect(() =>
            applyPreferenceField(defaults, key, `facebook/react,${entry}`),
          ).toThrow(
            `Invalid value(s) for "${key}": "${entry}". Expected format: owner/repo`,
          );
        },
      );

      it("rejects a bad entry added with +", () => {
        expect(() =>
          applyPreferenceField({ ...defaults, [key]: ["a/b"] }, key, "+react"),
        ).toThrow(`Invalid value(s) for "${key}": "react"`);
      });

      it("still removes a bad entry saved earlier, and adds next to one", () => {
        const saved = { ...defaults, [key]: ["react", "a/b"] };
        expect(applyPreferenceField(saved, key, "-react")[key]).toEqual([
          "a/b",
        ]);
        expect(applyPreferenceField(saved, key, "+c/d")[key]).toEqual([
          "react",
          "a/b",
          "c/d",
        ]);
      });
    });

    it("keeps the scope empty-array-means-all special case", () => {
      const cleared = applyPreferenceField(
        { ...defaults, scope: ["beginner"] },
        "scope",
        "-beginner",
      );
      expect(cleared.scope).toBeUndefined();
    });

    it("validates enum-array members", () => {
      expect(() => applyPreferenceField(defaults, "scope", "expert")).toThrow(
        "Invalid value",
      );
    });

    it("accepts complexIssues warm and rejects an unknown mode", () => {
      expect(FIELD_CONFIGS.complexIssues).toEqual({
        type: "enum",
        validValues: ["off", "warm"],
      });
      expect(
        applyPreferenceField(defaults, "complexIssues", "warm").complexIssues,
      ).toBe("warm");
      expect(() =>
        applyPreferenceField(defaults, "complexIssues", "anchor"),
      ).toThrow(
        'Invalid value for "complexIssues": "anchor". Valid: off, warm',
      );
    });

    it("rejects an unknown key with the sorted key list", () => {
      expect(() => applyPreferenceField(defaults, "nope", "x")).toThrow(
        "Unknown config key",
      );
    });

    it("does not mutate the input preferences object", () => {
      const input = ScoutPreferencesSchema.parse({ minStars: 50 });
      applyPreferenceField(input, "minStars", "999");
      expect(input.minStars).toBe(50);
    });

    it.each(["__proto__", "constructor", "toString"])(
      "rejects the inherited property %s as a key (#453)",
      (key) => {
        expect(() => applyPreferenceField(defaults, key, "foo")).toThrow(
          "Unknown config key",
        );
      },
    );

    describe("strict number parsing (issue #421)", () => {
      it("rejects a trailing non-digit in an integer field (50O)", () => {
        expect(() => applyPreferenceField(defaults, "minStars", "50O")).toThrow(
          'Invalid number for "minStars"',
        );
      });

      it("rejects scientific notation in an integer field (1e3)", () => {
        expect(() => applyPreferenceField(defaults, "minStars", "1e3")).toThrow(
          'Invalid number for "minStars"',
        );
      });

      it("rejects a negative minStars", () => {
        expect(() =>
          applyPreferenceField(defaults, "minStars", "-1"),
        ).toThrow();
      });

      it("rejects a comma-decimal in a float field (0,5)", () => {
        expect(() =>
          applyPreferenceField(defaults, "diversityRatio", "0,5"),
        ).toThrow('Invalid number for "diversityRatio"');
      });

      it("rejects a trailing non-digit in a float field (0.5x)", () => {
        expect(() =>
          applyPreferenceField(defaults, "diversityRatio", "0.5x"),
        ).toThrow('Invalid number for "diversityRatio"');
      });

      it("accepts a valid integer", () => {
        expect(applyPreferenceField(defaults, "minStars", "100").minStars).toBe(
          100,
        );
      });

      it("accepts a valid float", () => {
        expect(
          applyPreferenceField(defaults, "diversityRatio", "0.75")
            .diversityRatio,
        ).toBe(0.75);
      });

      it("throws ValidationError without raw JSON for out-of-range numbers (#463)", () => {
        for (const [key, val] of [
          ["diversityRatio", "5"],
          ["featuresAnchorThreshold", "0"],
        ] as const) {
          let caught: unknown;
          try {
            applyPreferenceField(defaults, key, val);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(ValidationError);
          const msg = (caught as Error).message;
          expect(msg).toContain(key);
          expect(msg).not.toContain("{");
        }
      });
    });
  });
});
