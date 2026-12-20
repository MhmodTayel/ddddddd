import type { AssetKind, AssetRef } from "@flowgate/protocol";
import { Alert, Button, ProgressBar } from "@heroui/react";
import { useEffect, useRef, useState } from "react";
import { DropZone, FileTrigger, Text } from "react-aria-components";
import { AdminApiError } from "../client/problem.ts";
import { useAdmin } from "../hooks/admin.tsx";
import { t } from "../i18n/index.ts";
import { checkImageFile, IMAGE_TYPES, sizeLimit, type UploadProblem } from "../lib/upload.ts";
import { IconUpload } from "../ui/icons.tsx";

type Problem = { message: string; file: File | null };

/** User-facing message for an upload error (413 / 415 / network / cancelled / other). */
function problemMessage(e: unknown): string {
  const P = t.layoutEditor.uploadProblems;
  if (e instanceof DOMException && e.name === "AbortError") return P.cancelled;
  if (e instanceof AdminApiError) {
    if (e.status === 413) return P.tooLarge;
    if (e.status === 415) return P.unsupported;
    if (e.status === 0) return P.network;
    return e.message || P.generic;
  }
  return P.generic;
}

function precheckMessage(p: UploadProblem, kind: AssetKind): string {
  const P = t.layoutEditor.uploadProblems;
  return p === "size" ? P.size(Math.round(sizeLimit(kind) / 1024)) : P[p];
}

/**
 * Drop zone + file picker that uploads through `POST /assets`. Shows a determinate progress bar
 * (cancellable), checks type/size before sending, and keeps a failed file so "Try again" resends it.
 */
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
  const L = t.layoutEditor;
  const [upload, setUpload] = useState<{ name: string; pct: number } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const abort = useRef<AbortController | null>(null);
  const allowed = can("assets.write");
  const busy = upload !== null;

  // Leaving the screen mid-upload must not call `onChange` on an unmounted editor.
  useEffect(() => () => abort.current?.abort(), []);

  const send = async (file: File) => {
    setProblem(null);
    const pre = checkImageFile(file, kind);
    if (pre) return setProblem({ message: precheckMessage(pre, kind), file: null });
    const ctl = new AbortController();
    abort.current = ctl;
    setUpload({ name: file.name, pct: 0 });
    try {
      const res = await client.uploadAsset(file, kind, {
        signal: ctl.signal,
        onProgress: (f) => setUpload({ name: file.name, pct: Math.round(f * 100) }),
      });
      if (!ctl.signal.aborted) onChange(res.asset);
    } catch (e) {
      const cancelled = e instanceof DOMException && e.name === "AbortError";
      if (!cancelled || !ctl.signal.aborted) {
        setProblem({ message: problemMessage(e), file: cancelled ? null : file });
      }
    } finally {
      setUpload(null);
      abort.current = null;
    }
  };

  const pick = (list: FileList | null) => {
    const f = list?.[0];
    if (f) void send(f);
  };

  const picker = (variant: "ghost" | "outline", text: string) => (
    <FileTrigger acceptedFileTypes={[...IMAGE_TYPES]} onSelect={pick}>
      <Button size="sm" variant={variant} isDisabled={!allowed || busy}>
        {text}
      </Button>
    </FileTrigger>
  );

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium">{label}</span>
      <DropZone
        isDisabled={!allowed || busy}
        aria-label={label}
        className="flex min-h-20 items-center gap-3 rounded-xl border border-dashed border-border bg-surface px-3 py-2 text-sm data-[drop-target]:border-accent data-[drop-target]:bg-accent/10"
        onDrop={async (e) => {
          const file = await e.items.find((i) => i.kind === "file")?.getFile();
          if (file) void send(file);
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
        {upload ? (
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <ProgressBar
              aria-label={L.uploadingPct(upload.name, upload.pct)}
              value={upload.pct}
              size="sm"
            >
              <ProgressBar.Track>
                <ProgressBar.Fill />
              </ProgressBar.Track>
            </ProgressBar>
            <span className="truncate text-xs text-muted" aria-live="polite">
              <bdi>{L.uploadingPct(upload.name, upload.pct)}</bdi>
            </span>
          </div>
        ) : (
          <Text slot="label" className="flex-1 text-muted">
            {value
              ? `${value.width}×${value.height} · ${value.mime.replace("image/", "")}`
              : L.dropHere}{" "}
            {!value ? picker("ghost", L.browse) : null}
          </Text>
        )}
        {upload ? (
          <Button size="sm" variant="ghost" onPress={() => abort.current?.abort()}>
            {L.uploadCancel}
          </Button>
        ) : value ? (
          <div className="flex gap-1">
            {picker("outline", L.uploadReplace)}
            <Button
              size="sm"
              variant="ghost"
              isDisabled={!allowed}
              onPress={() => onChange(undefined)}
            >
              {L.remove}
            </Button>
          </div>
        ) : null}
      </DropZone>
      {problem ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Title>{L.uploadFailed}</Alert.Title>
            <p className="text-sm">{problem.message}</p>
            <div className="mt-2 flex gap-2">
              {problem.file ? (
                <Button
                  size="sm"
                  variant="outline"
                  onPress={() => problem.file && void send(problem.file)}
                >
                  {L.uploadRetry}
                </Button>
              ) : null}
              <Button size="sm" variant="ghost" onPress={() => setProblem(null)}>
                {L.uploadDismiss}
              </Button>
            </div>
          </Alert.Content>
        </Alert>
      ) : null}
    </div>
  );
}
