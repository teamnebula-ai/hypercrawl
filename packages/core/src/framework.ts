export type Framework =
  | "nextjs"
  | "nuxt"
  | "remix"
  | "sveltekit"
  | "gatsby"
  | "apollo"
  | "react"
  | "vue"
  | "angular"
  | "unknown";

export interface DataHint {
  kind: "hydration" | "api" | "graphql";
  marker: string;
}

export interface FrameworkDetection {
  frameworks: Framework[];
  signals: string[];
  dataHints: DataHint[];
}

interface Rule {
  framework: Framework;
  // raw substrings to scan for in the HTML; any match flags the framework
  signals: string[];
  hints: DataHint[];
}

// Order matters only for readability — frameworks are deduped and emitted in
// match order. Each signal is a literal substring; cheap indexOf scan keeps this
// pure and deterministic with no parsing surprises.
const RULES: Rule[] = [
  {
    framework: "nextjs",
    signals: ["__NEXT_DATA__", "/_next/static", "/_next/data/", "self.__next_f"],
    hints: [
      { kind: "hydration", marker: "__NEXT_DATA__" },
      { kind: "api", marker: "/_next/data/" },
    ],
  },
  {
    framework: "nuxt",
    signals: ["window.__NUXT__", "/_nuxt/"],
    hints: [{ kind: "hydration", marker: "__NUXT__" }],
  },
  {
    framework: "remix",
    signals: ["window.__remixContext", "__remixManifest"],
    hints: [{ kind: "hydration", marker: "__remixContext" }],
  },
  {
    framework: "sveltekit",
    signals: ["__sveltekit", "data-sveltekit"],
    hints: [{ kind: "hydration", marker: "__sveltekit" }],
  },
  {
    framework: "gatsby",
    signals: ["window.___gatsby", "/page-data/"],
    hints: [{ kind: "api", marker: "/page-data/" }],
  },
  {
    framework: "apollo",
    signals: ["window.__APOLLO_STATE__", "/graphql", "application/graphql"],
    hints: [
      { kind: "hydration", marker: "__APOLLO_STATE__" },
      { kind: "graphql", marker: "graphql" },
    ],
  },
  {
    framework: "react",
    signals: ["data-reactroot", "react-dom"],
    hints: [],
  },
  {
    framework: "vue",
    signals: ["data-v-app", "__vue__"],
    hints: [],
  },
  {
    framework: "angular",
    signals: ["ng-version"],
    hints: [],
  },
];

export function detectFramework(html: string): FrameworkDetection {
  const frameworks: Framework[] = [];
  const signals: string[] = [];
  const dataHints: DataHint[] = [];
  const seenHints = new Set<string>();

  for (const rule of RULES) {
    const matched = rule.signals.filter((s) => html.includes(s));
    if (matched.length === 0) continue;
    frameworks.push(rule.framework);
    for (const s of matched) signals.push(s);
    for (const hint of rule.hints) {
      const key = `${hint.kind}:${hint.marker}`;
      if (seenHints.has(key)) continue;
      seenHints.add(key);
      dataHints.push(hint);
    }
  }

  if (frameworks.length === 0) {
    return { frameworks: ["unknown"], signals: [], dataHints: [] };
  }
  return { frameworks, signals, dataHints };
}
