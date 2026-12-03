import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  deleteImage,
  requestYoutubeTranscript,
  uploadAudio,
  uploadImage,
} from "../api/uploads";
import { errorMessage } from "../api/http";
import * as audioCopies from "../media/audioCopies";
import { prepareSpeech } from "../media/speech";
import {
  classifyFile,
  formatBytes,
  MAX_AUDIO_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type FileKind,
} from "../media/fileKind";
import {
  youtubePlaceholderName,
  youtubeVideoId,
} from "@parley/contract/youtube";
import { useDeleteJobMutation } from "../hooks/queries/useJobQueries";
import { useServer } from "../hooks/server/useServer";
import { useToast } from "../hooks/toast/useToast";
import { SourcesContext, type ExistingSource } from "./context";
import { stageSource, type StagedSource } from "./types";
import { useTranscriptWatcher } from "./useTranscriptWatcher";

type Drafts = Record<string, StagedSource[]>;

function releasePreview(source: StagedSource) {
  if (source.previewUrl?.startsWith("blob:")) {
    URL.revokeObjectURL(source.previewUrl);
  }
}

/**
 * Holds what each draft message is carrying. Sources upload the moment they are
 * added — well before send — so the drafts outlive route changes and are keyed
 * by conversation id ("new" until the conversation exists).
 */
export function SourcesProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const server = useServer();
  const { mutate: deleteJob } = useDeleteJobMutation();
  const [drafts, setDrafts] = useState<Drafts>({});
  // On by default: a video's captions are free and immediate, where
  // transcribing its audio is billed.
  const [captionsChosen, setUseCaptionsIfAvailable] = useState(true);
  const captionsRequired = !server.youtubeAudio;
  const useCaptionsIfAvailable = captionsRequired || captionsChosen;

  // Mirrors read by the async upload runs and by callbacks that must not change
  // identity every time a draft does. Synced after commit, which is always
  // before the next event handler or resumed upload can read them.
  const draftsRef = useRef<Drafts>(drafts);
  const captionsRef = useRef(useCaptionsIfAvailable);
  useEffect(() => {
    draftsRef.current = drafts;
    captionsRef.current = useCaptionsIfAvailable;
  }, [drafts, useCaptionsIfAvailable]);

  // What cancels each upload or fetch still on its way to becoming a job.
  const cancels = useRef(new Map<string, AbortController>());
  const startRun = useCallback((localId: string) => {
    const controller = new AbortController();
    cancels.current.set(localId, controller);
    return {
      signal: controller.signal,
      finish: () => {
        if (cancels.current.get(localId) === controller) {
          cancels.current.delete(localId);
        }
      },
    };
  }, []);

  const patchSource = useCallback(
    (draftKey: string, localId: string, patch: Partial<StagedSource>) => {
      setDrafts((current) => {
        const draft = current[draftKey];
        if (!draft) return current;
        const index = draft.findIndex((source) => source.localId === localId);
        // Removed mid-run, which has cancelled it: nothing left to update.
        if (index === -1) return current;
        const next = draft.slice();
        next[index] = { ...next[index], ...patch };
        return { ...current, [draftKey]: next };
      });
    },
    [],
  );

  const patchBySourceUploadId = useCallback(
    (sourceUploadId: string, patch: Partial<StagedSource>) => {
      setDrafts((current) => {
        let touched = false;
        const next: Drafts = {};
        for (const [key, draft] of Object.entries(current)) {
          next[key] = draft.map((source) => {
            if (source.sourceUploadId !== sourceUploadId) return source;
            touched = true;
            return { ...source, ...patch };
          });
        }
        return touched ? next : current;
      });
    },
    [],
  );

  /** patchSource bound to one staged source, for the length of its upload. */
  const patcherFor = useCallback(
    (draftKey: string, localId: string) => (fields: Partial<StagedSource>) =>
      patchSource(draftKey, localId, fields),
    [patchSource],
  );

  useTranscriptWatcher(drafts, patchBySourceUploadId);

  const appendSources = useCallback(
    (draftKey: string, added: StagedSource[]) => {
      setDrafts((current) => ({
        ...current,
        [draftKey]: [...(current[draftKey] ?? []), ...added],
      }));
    },
    [],
  );

  const runFileUpload = useCallback(
    async (draftKey: string, localId: string, file: File, kind: FileKind) => {
      const patch = patcherFor(draftKey, localId);
      const { signal, finish } = startRun(localId);

      try {
        if (kind === "image") {
          patch({ status: "uploading" });
          const uploaded = await uploadImage(server, file);
          // Swap the local object URL for the signed one and let the blob go;
          // the preview then survives being handed to the sent message.
          const withBlobPreview = draftsRef.current[draftKey]?.find(
            (source) => source.localId === localId,
          );
          patch({
            status: "ready",
            sourceUploadId: uploaded.imageUploadId,
            previewUrl: uploaded.url,
          });
          if (withBlobPreview) releasePreview(withBlobPreview);
          return;
        }

        patch({ status: "preparing" });
        const speech = await prepareSpeech(file, kind, signal);
        signal.throwIfAborted();

        if (speech.size > MAX_AUDIO_BYTES) {
          patch({
            status: "failed",
            error: `Too much audio to upload (${formatBytes(speech.size)}).`,
          });
          return;
        }

        patch({ status: "uploading" });
        const uploaded = await uploadAudio(
          server,
          { file: speech, source: kind },
          signal,
        );
        if (signal.aborted) {
          deleteJob({ audioUploadId: uploaded.audioUploadId, quiet: true });
          return;
        }
        patch({
          status: "transcribing",
          sourceUploadId: uploaded.audioUploadId,
        });
        // What plays the source once the server no longer keeps its audio.
        void audioCopies.save(uploaded.audioUploadId, speech).catch(() => {});
      } catch (error) {
        if (signal.aborted) return;
        patch({
          status: "failed",
          error: errorMessage(error, "Upload failed."),
        });
      } finally {
        finish();
      }
    },
    [deleteJob, patcherFor, server, startRun],
  );

  const runYoutubeFetch = useCallback(
    async (draftKey: string, localId: string, url: string) => {
      const patch = patcherFor(draftKey, localId);
      const { signal, finish } = startRun(localId);
      try {
        patch({ status: "uploading" });
        // Not given the signal: it creates the job, and only its answer says
        // which job to delete.
        const queued = await requestYoutubeTranscript(
          server,
          url,
          captionsRef.current,
        );
        if (signal.aborted) {
          deleteJob({ audioUploadId: queued.audioUploadId, quiet: true });
          return;
        }
        patch({
          status: "transcribing",
          sourceUploadId: queued.audioUploadId,
        });
      } catch (error) {
        patch({
          status: "failed",
          error: errorMessage(error, "Could not queue that video."),
        });
      } finally {
        finish();
      }
    },
    [deleteJob, patcherFor, server, startRun],
  );

  const addFiles = useCallback(
    (draftKey: string, files: File[]) => {
      const accepted: { source: StagedSource; file: File; kind: FileKind }[] =
        [];
      let imageSlots =
        MAX_IMAGES_PER_MESSAGE -
        (draftsRef.current[draftKey] ?? []).filter(
          (source) => source.kind === "image",
        ).length;

      const reject = (message: string) => {
        toast.show({ kind: "error", message });
        return false;
      };
      // Toasts what it turns away, and spends an image slot on what it keeps.
      const accepts = (file: File, kind: FileKind | null): kind is FileKind => {
        if (!kind)
          return reject(`${file.name} isn't an image, audio or video file.`);
        if (kind !== "image") return true;
        if (imageSlots <= 0)
          return reject(
            `A message carries up to ${MAX_IMAGES_PER_MESSAGE} images.`,
          );
        if (file.size > MAX_IMAGE_BYTES)
          return reject(
            `${file.name} is ${formatBytes(file.size)} — images stop at ${formatBytes(MAX_IMAGE_BYTES)}.`,
          );
        imageSlots -= 1;
        return true;
      };

      for (const file of files) {
        const kind = classifyFile(file);
        if (!accepts(file, kind)) continue;

        accepted.push({
          source: stageSource({
            kind,
            name: file.name,
            status: kind === "image" ? "uploading" : "preparing",
            file,
            previewUrl: kind === "image" ? URL.createObjectURL(file) : null,
          }),
          file,
          kind,
        });
      }

      if (accepted.length === 0) return;
      appendSources(
        draftKey,
        accepted.map((entry) => entry.source),
      );
      for (const entry of accepted) {
        void runFileUpload(
          draftKey,
          entry.source.localId,
          entry.file,
          entry.kind,
        );
      }
    },
    [appendSources, runFileUpload, toast],
  );

  const addYoutube = useCallback(
    (draftKey: string, url: string) => {
      const source = stageSource({
        kind: "youtube",
        name: youtubePlaceholderName(youtubeVideoId(url) ?? url),
        status: "uploading",
        youtubeUrl: url,
      });
      appendSources(draftKey, [source]);
      void runYoutubeFetch(draftKey, source.localId, url);
    },
    [appendSources, runYoutubeFetch],
  );

  const attachExisting = useCallback(
    (draftKey: string, job: ExistingSource) => {
      const alreadyStaged = (draftsRef.current[draftKey] ?? []).some(
        (source) => source.sourceUploadId === job.audioUploadId,
      );
      if (alreadyStaged) {
        toast.show({
          kind: "info",
          message: `${job.fileName} is already on this message.`,
        });
        return;
      }
      appendSources(draftKey, [
        stageSource({
          kind: job.source === "youtube" ? "youtube" : "audio",
          name: job.fileName,
          status: "ready",
          sourceUploadId: job.audioUploadId,
        }),
      ]);
      toast.show({
        kind: "success",
        message: `${job.fileName} added to the message.`,
      });
    },
    [appendSources, toast],
  );

  const removeSource = useCallback(
    (draftKey: string, localId: string) => {
      const removed = draftsRef.current[draftKey]?.find(
        (source) => source.localId === localId,
      );
      if (!removed) return;

      cancels.current.get(localId)?.abort();
      releasePreview(removed);
      // Only one still transcribing is cancelled: a finished source stays in
      // the library, which is also where one attached from there came from.
      if (removed.status === "transcribing" && removed.sourceUploadId) {
        deleteJob({ audioUploadId: removed.sourceUploadId, quiet: true });
      }
      if (
        removed.kind === "image" &&
        removed.status === "ready" &&
        removed.sourceUploadId
      ) {
        void deleteImage(server, removed.sourceUploadId).catch((error) => {
          toast.show({
            kind: "error",
            message: errorMessage(error, "Image cleanup failed."),
          });
        });
      }

      setDrafts((current) => {
        const draft = current[draftKey];
        if (!draft) return current;
        return {
          ...current,
          [draftKey]: draft.filter((source) => source.localId !== localId),
        };
      });
    },
    [deleteJob, server, toast],
  );

  /** Takes a source deleted from the library off any draft carrying it. */
  const dropDeletedSource = useCallback((audioUploadId: string) => {
    setDrafts((current) => {
      const next: Drafts = {};
      for (const [key, draft] of Object.entries(current)) {
        next[key] = draft.filter(
          (source) => source.sourceUploadId !== audioUploadId,
        );
      }
      return next;
    });
  }, []);

  const retrySource = useCallback(
    (draftKey: string, localId: string) => {
      const source = (draftsRef.current[draftKey] ?? []).find(
        (candidate) => candidate.localId === localId,
      );
      if (!source) return;

      patchSource(draftKey, localId, { error: null });
      if (source.youtubeUrl) {
        void runYoutubeFetch(draftKey, localId, source.youtubeUrl);
      } else if (source.file && source.kind !== "youtube") {
        void runFileUpload(draftKey, localId, source.file, source.kind);
      }
    },
    [patchSource, runFileUpload, runYoutubeFetch],
  );

  const takeDraft = useCallback((draftKey: string) => {
    const taken = draftsRef.current[draftKey] ?? [];
    if (taken.length === 0) return taken;
    setDrafts((current) => {
      if (!(draftKey in current)) return current;
      const next = { ...current };
      delete next[draftKey];
      return next;
    });
    return taken;
  }, []);

  const restoreDraft = useCallback(
    (draftKey: string, sources: StagedSource[]) => {
      if (sources.length === 0) return;
      setDrafts((current) => ({
        ...current,
        [draftKey]: [...sources, ...(current[draftKey] ?? [])],
      }));
    },
    [],
  );

  const value = useMemo(
    () => ({
      drafts,
      addFiles,
      addYoutube,
      attachExisting,
      removeSource,
      dropDeletedSource,
      retrySource,
      takeDraft,
      restoreDraft,
      useCaptionsIfAvailable,
      captionsRequired,
      setUseCaptionsIfAvailable,
    }),
    [
      drafts,
      addFiles,
      addYoutube,
      attachExisting,
      removeSource,
      dropDeletedSource,
      retrySource,
      takeDraft,
      restoreDraft,
      useCaptionsIfAvailable,
      captionsRequired,
    ],
  );

  return (
    <SourcesContext.Provider value={value}>{children}</SourcesContext.Provider>
  );
}
