import { type EventSubscription, requireOptionalNativeModule } from "expo";

type RigPlayUpdate = {
  /** Asks Google Play for a newer version and starts Play's update flow when there is one. */
  check(): void;
  /** Restarts Rig on a downloaded update. */
  complete(): void;
  addListener(event: "onDownloaded", listener: () => void): EventSubscription;
};

/** Google Play in-app updates (Android only; null elsewhere). */
export const RigPlayUpdate = requireOptionalNativeModule<RigPlayUpdate>("RigPlayUpdate");
