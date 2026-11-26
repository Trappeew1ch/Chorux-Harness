export const PROJECT_RECIPES = [
  {
    id: "migration", version: 1, owner: "Chorux", evidence: "project_check",
    title: "Migration rehearsal",
    instructions: "Identify the source and target versions, data or API compatibility, rollout order, and rollback. Rehearse on a local fixture using the existing migration check or test. Do not run a production migration. Record the exact check and what it demonstrates.",
  },
  {
    id: "release", version: 1, owner: "Chorux", evidence: "project_check",
    title: "Release readiness",
    instructions: "Inspect the candidate version, change scope, protected branch requirements and rollback. Run the smallest existing build, type check, or release validation that applies. Record any signing, approval, or environment evidence still required. Do not tag, publish, or deploy.",
  },
  {
    id: "review", version: 1, owner: "Chorux", evidence: "independent_review",
    title: "Independent change review",
    instructions: "Use Workflow with name review on the current Git changes. Report concrete file and line findings from the captured review. Keep open findings visible. Do not approve or merge.",
  },
  {
    id: "qa", version: 1, owner: "Chorux", evidence: "project_check",
    title: "Project QA",
    instructions: "Translate the requested behavior into a reproducible acceptance check. Run the smallest relevant existing check. For local visual behavior, add a Browser smoke recording with an observable selector. Report actual failures and verification gaps.",
  },
] as const;

export type ProjectRecipe = typeof PROJECT_RECIPES[number];
export type ProjectRecipeRef = Pick<ProjectRecipe, "id" | "version" | "owner">;
