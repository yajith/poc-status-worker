export interface ComponentConfig {
  name: string;
  paths: string[];
}

export interface Config {
  requiredCategories: string[];
  components: ComponentConfig[];
  // capabilities[component][category] = [subjob1, subjob2, ...]
  capabilities: Record<string, Record<string, string[]>>;
}

export interface CallbackPayload {
  component: string;
  category: string;
  subjob: string;
  status: "success" | "failure";
  sha: string;
}

export function getConfig(): Config {
  return {
    requiredCategories: [
      "portainer/lint",
      "portainer/unit-tests",
      "portainer/build",
      "portainer/integration-tests",
      "portainer/system-tests/platform",
      "portainer/system-tests/edge",
    ],

    components: [
      {
        name: "ce",
        paths: [
          "src/ce/**",
          "src/shared-api/**",
          "src/shared-pkg/**",
          "system-tests/**",
          ".github/workflows/portainer-ce.yml",
        ],
      },
      {
        name: "ee",
        paths: [
          "src/ee/**",
          "src/ce/**",
          "src/shared-api/**",
          "src/shared-pkg/**",
          "system-tests/**",
          ".github/workflows/portainer-ee.yml",
        ],
      },
      {
        name: "agent",
        paths: [
          "src/agent/**",
          "src/shared-pkg/**",
          "src/shared-api/**",
          ".github/workflows/agent.yml",
        ],
      },
      {
        name: "hollow-agent",
        paths: [
          "src/hollow-agent/**",
          "src/agent/**",
          "src/shared-pkg/**",
          "src/shared-api/**",
          ".github/workflows/hollow-agent.yml",
        ],
      },
      {
        name: "updater",
        paths: [
          "src/updater/**",
          ".github/workflows/portainer-updater.yml",
        ],
      },
      {
        name: "kubectl",
        paths: [
          "src/kubectl/**",
          ".github/workflows/kubectl-shell.yml",
        ],
      },
      {
        name: "system-tests",
        paths: [
          "system-tests/**",
          ".github/workflows/system-tests.yml",
        ],
      },
    ],

    capabilities: {
      "ce": {
        "portainer/lint":                  ["client-linters", "server-linters"],
        "portainer/unit-tests":            ["client-tests", "server-tests"],
        "portainer/build":                 ["build-manifests"],
        "portainer/system-tests/platform": ["system-tests"],
        "portainer/system-tests/edge":     ["system-tests"],
        // no portainer/integration-tests → auto-skipped on ce-only PRs
      },
      "ee": {
        "portainer/lint":                  ["client-linters", "server-linters"],
        "portainer/unit-tests":            ["client-tests", "server-tests"],
        "portainer/integration-tests":     ["run-integration-tests"],
        "portainer/build":                 ["build-manifests"],
        "portainer/system-tests/platform": ["system-tests"],
        "portainer/system-tests/edge":     ["system-tests"],
      },
      "agent": {
        "portainer/lint":       ["run-linters"],
        "portainer/unit-tests": ["run-agent-tests"],
        "portainer/build":      ["build-manifests"],
        // no integration-tests, system-tests → auto-skipped
      },
      "hollow-agent": {
        "portainer/lint":  ["run-linters"],
        "portainer/build": ["build-manifests"],
        // no unit-tests, integration-tests, system-tests → auto-skipped
      },
      "updater": {
        "portainer/lint":       ["run-linters"],
        "portainer/unit-tests": ["run-tests"],
        "portainer/build":      ["build-manifests"],
        // no integration-tests, system-tests → auto-skipped
      },
      "kubectl": {
        "portainer/build": ["build-manifests"],
        // no lint, unit-tests, integration-tests, system-tests → auto-skipped
      },
      "system-tests": {
        "portainer/system-tests/platform": ["run-platform-tests"],
        "portainer/system-tests/edge":     ["run-edge-tests"],
        // no lint, unit-tests, build, integration-tests → auto-skipped
      },
    },
  };
}
