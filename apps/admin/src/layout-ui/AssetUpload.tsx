import type { AssetKind, AssetRef } from "@flowgate/protocol";
import { Button } from "@heroui/react";
import { useState } from "react";
import { DropZone, FileTrigger, Text } from "react-aria-components";
import { useAdmin, useNotify } from "../hooks/admin.tsx";
import { t } from "../i18n/index.ts";
import { IconUpload } from "../ui/icons.tsx";

/** Drop zone + file picker that uploads through `POST /assets` and reports the `AssetRef`. */
export function AssetUpload({
  label,
  kind,
  value,
  onChange,
}: {
  label: string;
  kind: AssetKind;
  value: AssetRef | undefined;
  onChange: (a: AssetRef | undefined) => void;
}) {
  const { client, can } = useAdmin();
  const notify = useNotify();
  const [busy, setBusy] = useState(false);
  const allowed = can("assets.write");

  const upload = async (files: File[]) => {
    const file = files[0];
    if (!file) return;
    setBusy(true);
    try {
      const res = await client.uploadAsset(file, kind);
      onChange(res.asset);
    } catch (e) {
      notify.error(e, t.layoutEditor.uploadFailed);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium">{label}</span>
      <DropZone
        isDisabled={!allowed || busy}
        aria-label={label}
        className="flex min-h-20 items-center gap-3 rounded-xl border border-dashed border-border bg-surface px-3 py-2 text-sm data-[drop-target]:border-accent data-[drop-target]:bg-accent/10"
        onDrop={async (e) => {
          const files = await Promise.all(
            e.items.flatMap((i) => (i.kind === "file" ? [i.getFile()] : [])),
          );
          void upload(files);
        }}
      >
        {value ? (
          <img
            src={value.url}
            alt=""
            className="size-14 shrink-0 rounded-lg border border-border bg-default object-contain"
          />
        ) : (
          <span className="grid size-14 shrink-0 place-items-center rounded-lg bg-default text-muted">
            <IconUpload />
          </span>
        )}
        <Text slot="label" className="flex-1 text-muted">
          {busy
            ? t.layoutEditor.uploading
            : value
              ? `${value.width}×${value.height} · ${value.mime.replace("image/", "")}`
              : t.layoutEditor.dropHere}{" "}
          {!value && !busy ? (
            <FileTrigger
              acceptedFileTypes={[
                "image/png",
                "image/jpeg",
                "image/webp",
                "image/avif",
                "image/svg+xml",
              ]}
              onSelect={(list) => void upload(list ? [...list] : [])}
            >
              <Button size="sm" variant="ghost" isDisabled={!allowed}>
                {t.layoutEditor.browse}
              </Button>
            </FileTrigger>
          ) : null}
        </Text>
        {value ? (
          <div className="flex gap-1">
            <FileTrigger
              acceptedFileTypes={[
                "image/png",
                "image/jpeg",
                "image/webp",
                "image/avif",
                "image/svg+xml",
              ]}
              onSelect={(list) => void upload(list ? [...list] : [])}
            >
              <Button size="sm" variant="outline" isDisabled={!allowed}>
                {t.layoutEditor.browse}
              </Button>
            </FileTrigger>
            <Button size="sm" variant="ghost" onPress={() => onChange(undefined)}>
              {t.layoutEditor.remove}
            </Button>
          </div>
        ) : null}
      </DropZone>
    </div>
  );
}
