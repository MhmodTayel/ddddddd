export type RoomTab = "general" | "schedule" | "flow" | "protection" | "display" | "advanced";

export const ROOM_TABS: RoomTab[] = [
  "general",
  "schedule",
  "flow",
  "protection",
  "display",
  "advanced",
];

/** Which tab owns a validation path (for the error dot on the tab). */
export function tabForPath(path: string): RoomTab {
  const root = path.split(/[.[]/)[0] ?? "";
  switch (root) {
    case "id":
    case "displayName":
    case "venue":
    case "mode":
    case "enabled":
      return "general";
    case "schedule":
      return "schedule";
    case "bucket":
    case "outflowPerMin":
    case "tickMs":
    case "bucketBurstSec":
    case "queueNumberValiditySec":
    case "maxRedirects":
    case "itemTtlSec":
    case "session":
    case "admissionTtlSec":
      return "flow";
    case "identityPolicy":
    case "pow":
    case "captcha":
    case "singleUseAdmission":
    case "failPolicy":
      return "protection";
    case "layoutId":
    case "allowedLayoutIds":
    case "defaultLocale":
    case "showUsersAhead":
    case "usersAheadCap":
    case "pollAfterSec":
    case "message":
      return "display";
    default:
      return "advanced";
  }
}
