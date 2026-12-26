import { defineMergerAgent } from "@dispatch/roles/coding-team";

// A merge commit keeps the test changes and the task as separate commits.
export default defineMergerAgent({ repositories: ["dispatchlabs-ai/dispatch"], method: "merge" });
