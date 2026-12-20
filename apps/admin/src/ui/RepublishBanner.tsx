import type { RepublishResult } from "@flowgate/protocol";
import { Alert, Button } from "@heroui/react";
import { useEffect, useState } from "react";
import { useAdmin } from "../hooks/admin.tsx";
import { t } from "../i18n/index.ts";
import { navigate } from "../lib/router.ts";

/**
 * Persistent warning after a rule or integration change that could not be pushed to some rooms
 * (review #86): the change is saved and retried in the background, so say which rooms still run
 * the old rules. Stays until dismissed; a newer result replaces it.
 */
export function RepublishBanner() {
  const { client } = useAdmin();
  const [res, setRes] = useState<RepublishResult | null>(null);
  useEffect(() => client.onRepublish(setRes), [client]);
  if (!res || res.failedRoomIds.length === 0) return null;
  return (
    <Alert status="warning" className="mb-4" role="alert">
      <Alert.Indicator />
      <Alert.Content>
        <Alert.Title>{t.republish.title}</Alert.Title>
        <p className="text-sm">
          {t.republish.body(res.failedRoomIds.map((id) => `“${id}”`).join(", "))}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {res.failedRoomIds.slice(0, 4).map((id) => (
            <Button key={id} size="sm" variant="outline" onPress={() => navigate("rooms", id)}>
              {t.republish.open}: {id}
            </Button>
          ))}
          <Button size="sm" variant="ghost" onPress={() => setRes(null)}>
            {t.republish.dismiss}
          </Button>
        </div>
      </Alert.Content>
    </Alert>
  );
}
