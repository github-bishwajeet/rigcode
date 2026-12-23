/** Branches of the private rig-cloud repo, shared by the computer and its cloud computer. */
export const snapshotBranch = (key: string) => `snapshot/${key}`;
export const exportBranch = (key: string) => `cloud/${key}`;
export const codeBranch = (key: string) => `code/${key}`;
/** The computer's project list and description. */
export const INDEX_BRANCH = "index";
/** Encrypted sign-ins: the computer's, and the ones the cloud refreshed. */
export const SIGNINS_FROM_COMPUTER = "signins/computer";
export const SIGNINS_FROM_CLOUD = "signins/cloud";
